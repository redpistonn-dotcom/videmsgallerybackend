// Image storage: Cloudinary when CLOUDINARY_* are set, else Supabase Storage when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
// are set, otherwise ./uploads (dev). Cloudinary calls are signed uploads / deletes straight to its REST API (no SDK).
// Content type is decided by sniffing the file's magic bytes, never by the client's header or file name.
// Object names are always generated here (uuid + suffix): nothing a client sends ever becomes part of a path.
import crypto from 'node:crypto'
import { mkdir, writeFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'
import { AppError, badRequest } from '../lib/errors.js'
import { logger } from '../lib/logger.js'

export const uploadDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../uploads')

const TYPES = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', ext: 'webp', test: (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
  { mime: 'image/gif', ext: 'gif', test: (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii')) },
]

export const sniffImage = (buf) => TYPES.find((t) => buf.length > 12 && t.test(buf)) || null
export const usingSupabase = () => !!(config.supabase.url && config.supabase.serviceKey)
export const usingCloudinary = () => !!(config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret)
export const storageDriver = () => (usingCloudinary() ? 'cloudinary' : usingSupabase() ? 'supabase' : 'local')

const NAME_RE = /^[0-9a-f-]{36}(?:-\d{2,5})?\.(?:jpg|png|webp|gif)$/
const supabasePublicPrefix = () => `${config.supabase.url}/storage/v1/object/public/${encodeURIComponent(config.supabase.bucket)}/`

const cloudApi = (action) => `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudinary.cloudName)}/image/${action}`
const cloudFolder = () => config.cloudinary.folder.replace(/^\/+|\/+$/g, '')
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Cloudinary signature: sha1 of the sorted "k=v" params (never file / api_key / resource_type) joined by "&", with the secret appended. */
const cloudSign = (params) => crypto.createHash('sha1')
  .update(Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&') + config.cloudinary.apiSecret)
  .digest('hex')

/** `<folder>/<uuid>[-<width>]` of a delivery URL this shop produced on its own cloud, else null. */
export function cloudinaryPublicId(url) {
  const re = new RegExp(`^https://res\\.cloudinary\\.com/${escapeRe(config.cloudinary.cloudName || '')}/image/upload/(?:v\\d+/)?(${escapeRe(cloudFolder())}/[0-9a-f-]{36}(?:-\\d{2,5})?)\\.(?:jpg|png|webp|gif)$`)
  return re.exec(String(url || ''))?.[1] || null
}

/** Stores one object under a server-generated name (`<uuid>[-<width>].<ext>`). Returns { url, key }. */
export async function putObject(buf, name, mime) {
  if (!NAME_RE.test(name)) throw new Error('invalid object name')
  if (usingCloudinary()) {
    const publicId = `${cloudFolder()}/${name.replace(/\.[a-z]+$/, '')}`
    const timestamp = String(Math.round(Date.now() / 1000))
    const form = new FormData()
    form.set('file', new Blob([buf], { type: mime }), name)
    form.set('api_key', config.cloudinary.apiKey)
    form.set('timestamp', timestamp)
    form.set('public_id', publicId)
    form.set('signature', cloudSign({ public_id: publicId, timestamp }))
    const res = await fetch(cloudApi('upload'), { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) })
    const out = res.ok ? await res.json().catch(() => null) : null
    if (!out?.secure_url) {
      logger.warn({ status: res.status }, 'cloudinary upload failed')
      throw new AppError(502, 'STORAGE_ERROR', 'Image storage rejected the upload')
    }
    return { url: out.secure_url, key: publicId }
  }
  if (usingSupabase()) {
    const key = `products/${name}`
    const res = await fetch(`${config.supabase.url}/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}/${key}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.supabase.serviceKey}`, apikey: config.supabase.serviceKey, 'Content-Type': mime, 'x-upsert': 'false',
        'Cache-Control': 'max-age=31536000', // names are unique and never reused
      },
      body: buf,
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) throw new AppError(502, 'STORAGE_ERROR', 'Image storage rejected the upload')
    return { url: `${supabasePublicPrefix()}${key}`, key }
  }
  await mkdir(uploadDir, { recursive: true })
  await writeFile(path.join(uploadDir, name), buf)
  const base = config.publicBaseUrl || ''
  return { url: `${base}/uploads/${name}`, key: name }
}

/** Legacy single-file store (original bytes, sniffed type). New uploads go through services/images.js instead. */
export async function saveImage(buf) {
  const t = sniffImage(buf)
  if (!t) throw badRequest('Only JPEG, PNG, WebP or GIF images are allowed', undefined, 'INVALID_FILE_TYPE')
  if (buf.length > config.uploadMaxBytes) throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Image is too large')
  return putObject(buf, `${crypto.randomUUID()}.${t.ext}`, t.mime)
}

// Only URLs this server produced (`/uploads/<name>` or `<PUBLIC_BASE_URL>/uploads/<name>`) map to a local file.
export async function removeLocalImage(url) {
  const u = String(url || '')
  const local = u.startsWith('/uploads/') || (!!config.publicBaseUrl && u.startsWith(`${config.publicBaseUrl}/uploads/`))
  const m = /\/uploads\/([0-9a-f-]{36}(?:-\d{2,5})?\.(?:jpg|png|webp|gif))$/.exec(u)
  const exact = m && (u === `/uploads/${m[1]}` || (!!config.publicBaseUrl && u === `${config.publicBaseUrl}/uploads/${m[1]}`)) // no /uploads/x/../ spellings
  if (local && exact) await unlink(path.join(uploadDir, m[1])).catch(() => {})
}

/**
 * Best-effort removal of stored images (every URL that this server created: Cloudinary assets in this shop's folder,
 * objects in the configured Supabase bucket, or local files). URLs pointing anywhere else (images added by URL) are
 * left alone. Never throws.
 */
export async function removeImages(urls) {
  const list = [...new Set((urls || []).filter(Boolean))]
  if (!list.length) return
  if (usingCloudinary()) {
    const ids = list.map(cloudinaryPublicId).filter(Boolean)
    await Promise.all(ids.map(async (publicId) => {
      try {
        const timestamp = String(Math.round(Date.now() / 1000))
        const body = new URLSearchParams({ public_id: publicId, timestamp, invalidate: 'true', api_key: config.cloudinary.apiKey, signature: cloudSign({ invalidate: 'true', public_id: publicId, timestamp }) }) // invalidate: purge the CDN copy too
        const res = await fetch(cloudApi('destroy'), { method: 'POST', body, signal: AbortSignal.timeout(20_000) })
        if (!res.ok) logger.warn({ status: res.status }, 'cloudinary delete failed')
      } catch (e) {
        logger.warn({ err: String(e?.name || 'error') }, 'cloudinary delete failed')
      }
    }))
    return
  }
  if (!usingSupabase()) {
    await Promise.all(list.map(removeLocalImage))
    return
  }
  const prefix = supabasePublicPrefix()
  const keys = list.filter((u) => u.startsWith(prefix)).map((u) => u.slice(prefix.length)).filter((k) => /^products\//.test(k) && NAME_RE.test(k.slice(9)))
  if (!keys.length) return
  try {
    const res = await fetch(`${config.supabase.url}/storage/v1/object/${encodeURIComponent(config.supabase.bucket)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${config.supabase.serviceKey}`, apikey: config.supabase.serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: keys }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) logger.warn({ status: res.status, n: keys.length }, 'storage delete failed')
  } catch (e) {
    logger.warn({ err: String(e?.name || 'error') }, 'storage delete failed')
  }
}
