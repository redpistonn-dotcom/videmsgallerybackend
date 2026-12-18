// Copies a photo from a web address into the shop's own storage (same pipeline as uploads), so product pages never depend
// on someone else's server. Server-side fetching of admin-supplied URLs is an SSRF risk, so:
//   - only http/https on the default ports; no credentials in the URL
//   - every connection (including each redirect hop, max 3) resolves DNS through a lookup that refuses loopback, private,
//     link-local, CGNAT, multicast and other non-public addresses; the check runs at connect time, so DNS rebinding
//     between "check" and "connect" cannot slip through
//   - 15 s overall timeout, body capped at UPLOAD_MAX_MB, bytes are type-sniffed and re-encoded like any upload
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { config } from '../config.js'
import { AppError, badRequest } from '../lib/errors.js'
import { processAndStore } from './images.js'

const MAX_REDIRECTS = 3
const TIMEOUT_MS = 15_000

/** true for any address that is not a normal public unicast address */
export function isBlockedAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase()
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s)
    if (mapped) return isBlockedAddress(mapped[1])
    return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s) || s.startsWith('64:ff9b') || s.startsWith('2001:db8')
  }
  return true
}

function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err)
    const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: options.family || 4 }]
    const bad = list.find((a) => isBlockedAddress(a.address))
    if (!list.length || bad) return cb(Object.assign(new Error('blocked address'), { code: 'EBLOCKED' }))
    if (options.all) return cb(null, list)
    cb(null, list[0].address, list[0].family)
  })
}

const fail = (msg) => new AppError(422, 'IMAGE_DOWNLOAD_FAILED', `Couldn't copy the image: ${msg}`)
// refused for safety (not a network hiccup): such an address must never be stored as a photo either
const refuse = (msg) => Object.assign(fail(msg), { unsafe: true })

function checkUrl(raw) {
  let u
  try { u = new URL(raw) } catch { throw fail('the web address is not valid') }
  if (!/^https?:$/.test(u.protocol)) throw refuse('only http and https addresses work')
  if (u.username || u.password) throw refuse('addresses with a user name or password are not allowed')
  if (u.port && u.port !== (u.protocol === 'https:' ? '443' : '80')) throw refuse('only standard web ports are allowed')
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && isBlockedAddress(u.hostname.replace(/^\[|\]$/g, ''))) throw refuse('that address is not on the public internet')
  return u
}

function getOnce(u, signal) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.get(u, { lookup: safeLookup, signal, headers: { 'User-Agent': 'ShopImageImport/1.0', Accept: 'image/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) { res.resume(); return resolve({ redirect: new URL(res.headers.location, u).toString() }) }
      if (res.statusCode !== 200) { res.resume(); return reject(fail(`the other site answered ${res.statusCode}`)) }
      const max = config.uploadMaxBytes
      if (Number(res.headers['content-length']) > max) { res.destroy(); return reject(new AppError(413, 'IMAGE_TOO_LARGE', `Couldn't copy the image: it is larger than ${Math.round(max / 1048576)} MB`)) }
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > max) { res.destroy(); reject(new AppError(413, 'IMAGE_TOO_LARGE', `Couldn't copy the image: it is larger than ${Math.round(max / 1048576)} MB`)) } else chunks.push(c)
      })
      res.on('end', () => resolve({ body: Buffer.concat(chunks) }))
      res.on('error', () => reject(fail('the download was interrupted')))
    })
    req.on('error', (e) => reject(e instanceof AppError ? e : e.code === 'EBLOCKED' ? refuse('that address is not on the public internet') : fail(e.name === 'AbortError' ? 'the other site took too long' : 'the other site could not be reached')))
  })
}

/** Downloads `url` (following up to 3 safe redirects) and returns the bytes. */
async function defaultFetcher(url) {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let next = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await getOnce(checkUrl(next), signal)
    if (r.body) return r.body
    next = r.redirect
  }
  throw fail('too many redirects')
}

let fetcher = defaultFetcher
/** Tests swap the network fetcher; pass nothing to restore the real one. */
export function setRemoteImageFetcher(fn) { fetcher = fn || defaultFetcher }

export const urlCopyEnabled = () => config.imageUrlCopy

/** Fetch + pipeline + storage. Returns { url, width, height, variants, source }. Errors are AppErrors with a plain reason. */
export async function copyRemoteImage(url) {
  checkUrl(url)
  let buf
  try { buf = await fetcher(url) } catch (e) { throw e instanceof AppError ? e : fail('the other site could not be reached') }
  if (!buf?.length) throw badRequest("Couldn't copy the image: the file was empty", undefined, 'IMAGE_DOWNLOAD_FAILED')
  const img = await processAndStore(buf)
  return { ...img, source: url }
}
