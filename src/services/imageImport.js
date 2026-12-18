// Bulk product photos from a ZIP archive: `<SKU>.jpg` (position 1 = primary), `<SKU>-2.png`, `<SKU>_3.webp`, in any folder.
// Safety: entries are read straight into memory (never extracted to disk, so a name like ../../x cannot escape anywhere) and the
// archive is refused outright when an entry name is absolute or contains "..". Limits: 500 entries, 15 MB per image, 500 MB
// uncompressed in total; content types are sniffed from the bytes; every image goes through the normal pipeline (services/images.js).
import yauzl from 'yauzl'
import { open } from 'node:fs/promises'
import { query, tx } from '../db/index.js'
import { AppError, badRequest } from '../lib/errors.js'
import { displayName, inspectImage, processAndStore, removeUnusedImages, urlsOf } from './images.js'

export const LIMITS = { entries: 500, imageBytes: 15 * 1024 * 1024, totalBytes: 500 * 1024 * 1024, archiveBytes: 520 * 1024 * 1024, perProduct: 20 }
const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i
const junk = (name) => name.startsWith('__MACOSX/') || /(^|\/)\.[^/]*$/.test(name) || /(^|\/)(thumbs\.db|desktop\.ini)$/i.test(name)
const MB = (n) => Math.round(n / 1024 / 1024)

const unsafe = () => badRequest('The archive contains unsafe file names (absolute paths or "..")', undefined, 'UNSAFE_ARCHIVE')
const notZip = () => badRequest('Upload a valid .zip archive', undefined, 'INVALID_ARCHIVE')

async function looksLikeZip(path) {
  const fh = await open(path, 'r')
  try {
    const b = Buffer.alloc(4)
    await fh.read(b, 0, 4, 0)
    return b.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) || b.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  } finally {
    await fh.close()
  }
}

const openZip = (path) => new Promise((resolve, reject) => {
  yauzl.open(path, { lazyEntries: true, autoClose: false, strictFileNames: false, validateEntrySizes: true, decodeStrings: true }, (err, zip) => (err ? reject(err) : resolve(zip)))
})

// Central directory only (names, sizes): nothing is decompressed here. yauzl rejects absolute / ".." names with an error.
function listEntries(zip) {
  return new Promise((resolve, reject) => {
    const out = []
    zip.on('entry', (e) => { out.push(e); zip.readEntry() })
    zip.on('end', () => resolve(out))
    zip.on('error', reject)
    zip.readEntry()
  })
}

function readEntry(zip, entry, max) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) return reject(err)
      const chunks = []
      let n = 0
      stream.on('data', (c) => {
        n += c.length
        if (n > max) { stream.destroy(); reject(new AppError(413, 'IMAGE_TOO_LARGE', `Larger than ${MB(max)} MB`)) } else chunks.push(c)
      })
      stream.on('end', () => resolve(Buffer.concat(chunks)))
      stream.on('error', reject)
    })
  })
}

// `<stem>` -> { product, position }: the whole stem as a SKU first (SKUs may themselves end in -2), then `<sku>[-_]<n>`.
function resolveSku(stem, skus) {
  const whole = skus.get(stem.toLowerCase())
  if (whole) return { product: whole, position: 1 }
  const m = /^(.+?)[-_](\d{1,2})$/.exec(stem)
  if (!m) return null
  const p = skus.get(m[1].toLowerCase())
  const position = Number(m[2])
  return p && position >= 1 && position <= LIMITS.perProduct ? { product: p, position } : null
}

/**
 * opts: { path, filename, dryRun, req, addImage(q, req, productId, img), audit(q, action, entity, id, diff) }
 * -> { dryRun, matched: [{ file, sku, productId, productName, position }], unmatched: [file], rejected: [{ file, reason }], applied }
 */
export async function importImageArchive({ path, filename, dryRun, req, addImage, audit }) {
  if (!(await looksLikeZip(path))) throw notZip()
  let zip
  try {
    zip = await openZip(path)
  } catch {
    throw notZip()
  }
  try {
    if (zip.entryCount > LIMITS.entries) throw new AppError(413, 'TOO_MANY_ENTRIES', `The archive has ${zip.entryCount} entries; at most ${LIMITS.entries} are allowed`)
    let entries
    try {
      entries = await listEntries(zip)
    } catch (e) {
      throw /relative path|absolute path|invalid characters/i.test(String(e?.message)) ? unsafe() : notZip()
    }
    const files = entries.filter((e) => !/\/$/.test(e.fileName) && !junk(e.fileName))
    const total = files.reduce((t, e) => t + e.uncompressedSize, 0)
    if (total > LIMITS.totalBytes) throw new AppError(413, 'ARCHIVE_TOO_LARGE', `The archive unpacks to ${MB(total)} MB; at most ${MB(LIMITS.totalBytes)} MB are allowed`)

    const skus = new Map()
    for (const p of (await query(`select id, sku, name from products`)).rows) {
      const k = p.sku.toLowerCase()
      if (!skus.has(k) || p.sku === k) skus.set(k, p)
    }

    const matched = []
    const unmatched = []
    const rejected = []
    const taken = new Set()
    for (const e of files) {
      const file = displayName(e.fileName)
      const base = e.fileName.split('/').pop()
      if (!IMAGE_EXT.test(base)) { rejected.push({ file, reason: 'Not an image file (use .jpg, .png, .webp or .gif)' }); continue }
      if (e.uncompressedSize > LIMITS.imageBytes) { rejected.push({ file, reason: `Larger than ${MB(LIMITS.imageBytes)} MB` }); continue }
      if (typeof e.isEncrypted === 'function' && e.isEncrypted()) { rejected.push({ file, reason: 'Encrypted entries are not supported' }); continue }
      const hit = resolveSku(base.replace(IMAGE_EXT, ''), skus)
      if (!hit) { unmatched.push(file); continue }
      const key = `${hit.product.id}:${hit.position}`
      if (taken.has(key)) { rejected.push({ file, reason: `Another file already uses position ${hit.position} for SKU ${hit.product.sku}` }); continue }
      taken.add(key)
      matched.push({ file, sku: hit.product.sku, productId: hit.product.id, productName: hit.product.name, position: hit.position, entry: e })
    }

    // room left per product (20 images max)
    const ids = [...new Set(matched.map((m) => m.productId))]
    const have = new Map(ids.length
      ? (await query(`select product_id, count(*)::int n from product_images where product_id = any($1::uuid[]) group by product_id`, [ids])).rows.map((r) => [r.product_id, r.n])
      : [])
    const byProduct = new Map()
    for (const m of [...matched].sort((a, b) => a.position - b.position)) {
      const list = byProduct.get(m.productId) || []
      if ((have.get(m.productId) || 0) + list.length >= LIMITS.perProduct) { m.reject = `Product ${m.sku} already has ${LIMITS.perProduct} images`; continue }
      list.push(m)
      byProduct.set(m.productId, list)
    }

    // read + check (dry run) or read + process + store (apply), one image in memory at a time
    for (const list of byProduct.values()) {
      for (const m of list) {
        try {
          const buf = await readEntry(zip, m.entry, LIMITS.imageBytes)
          if (dryRun) await inspectImage(buf)
          else m.image = await processAndStore(buf)
        } catch (e) {
          if (e instanceof AppError && e.status < 500) m.reject = e.message
          else if (e instanceof AppError) { // storage outage: stop; nothing is in the database yet, remove what was stored
            await removeUnusedImages(query, matched.flatMap((x) => urlsOf(x.image)))
            throw e
          } else m.reject = 'Could not read this entry from the archive'
        }
      }
    }

    let applied = 0
    if (!dryRun) {
      for (const [productId, list] of byProduct) {
        const ok = list.filter((m) => m.image)
        if (!ok.length) continue
        try {
          await tx(async (q) => {
            for (const m of ok) await addImage(q, req, productId, { ...m.image, primary: m.position === 1, source: 'zip' })
          })
          applied += ok.length
        } catch (e) {
          await removeUnusedImages(query, ok.flatMap((m) => urlsOf(m.image)))
          for (const m of ok) m.reject = e instanceof AppError ? e.message : 'Could not be saved'
        }
      }
    }

    for (const m of matched) if (m.reject) rejected.push({ file: m.file, reason: m.reject })
    const good = matched.filter((m) => !m.reject).map(({ file, sku, productId, productName, position }) => ({ file, sku, productId, productName, position }))
    if (!dryRun) {
      await tx((q) => audit(q, 'product.images.import', 'product_images', null, {
        archive: displayName(filename), applied, products: new Set(good.map((m) => m.productId)).size, unmatched: unmatched.length, rejected: rejected.length,
      }))
    }
    return { dryRun, matched: good, unmatched, rejected, applied }
  } finally {
    zip.close()
  }
}
