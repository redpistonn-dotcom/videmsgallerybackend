// Product image pipeline (admin uploads and ZIP import). Every image is:
//   type-sniffed from its bytes -> decoded by sharp (refused when it is not really an image or is absurdly large)
//   -> auto-rotated from EXIF -> re-encoded as WebP (quality 80) at widths 480 / 960 / 1600, never wider than the original.
// Re-encoding drops all metadata (EXIF incl. GPS, XMP, comments); colour is converted to sRGB.
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { AppError, badRequest } from '../lib/errors.js'
import { putObject, removeImages, sniffImage } from './storage.js'

export const WIDTHS = [480, 960, 1600]
export const QUALITY = 80
export const MAX_PIXELS = 50_000_000 // about 8660 x 5770; bigger inputs are refused (decompression bombs)
const SHARP_IN = { limitInputPixels: MAX_PIXELS, failOn: 'error' }

/** Output widths for an (oriented) original width: the standard widths below it plus the original/top width. */
export function widthsFor(originalWidth) {
  const top = Math.min(originalWidth, WIDTHS.at(-1))
  return [...WIDTHS.filter((w) => w < top), top]
}

/** `"<url> 480w, <url> 960w, <url> 1600w"` from a variants object (null when there are none). */
export function srcsetOf(variants) {
  if (!variants || typeof variants !== 'object') return null
  const ws = Object.keys(variants).filter((k) => /^\d+$/.test(k) && variants[k]).map(Number).sort((a, b) => a - b)
  return ws.length ? ws.map((w) => `${variants[w]} ${w}w`).join(', ') : null
}

const invalid = () => badRequest('The file could not be read as an image', undefined, 'INVALID_IMAGE')

/** Cheap check (header only): real JPEG/PNG/WebP/GIF, decodable, within the pixel limit. Returns { mime, width, height }. */
export async function inspectImage(buf) {
  const type = sniffImage(buf)
  if (!type) throw badRequest('Only JPEG, PNG, WebP or GIF images are allowed', undefined, 'INVALID_FILE_TYPE')
  let meta
  try {
    meta = await sharp(buf, SHARP_IN).metadata()
  } catch (e) {
    if (/pixel limit/i.test(String(e?.message))) throw new AppError(413, 'IMAGE_TOO_LARGE', 'The image has too many pixels (max 50 megapixels)')
    throw invalid()
  }
  if (!meta.width || !meta.height) throw invalid()
  if (meta.width * meta.height > MAX_PIXELS) throw new AppError(413, 'IMAGE_TOO_LARGE', 'The image has too many pixels (max 50 megapixels)')
  const turned = (meta.orientation || 1) >= 5 // EXIF orientations 5-8 swap width and height
  return { mime: type.mime, width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height }
}

/**
 * Full pipeline + storage. Returns { url, width, height, variants } where url / width / height describe the largest
 * rendition. Stored files are removed again if anything fails half-way.
 */
export async function processAndStore(buf) {
  const info = await inspectImage(buf)
  const id = crypto.randomUUID()
  const renditions = []
  try {
    for (const w of widthsFor(info.width)) {
      const out = await sharp(buf, SHARP_IN).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: QUALITY }).toBuffer({ resolveWithObject: true })
      renditions.push({ w: out.info.width, h: out.info.height, data: out.data })
    }
  } catch (e) {
    if (e instanceof AppError) throw e
    throw invalid()
  }
  const variants = {}
  const stored = []
  try {
    for (const r of renditions) {
      if (variants[r.w]) continue // two targets rounded to the same width
      const saved = await putObject(r.data, `${id}-${r.w}.webp`, 'image/webp')
      stored.push(saved.url)
      variants[r.w] = saved.url
    }
  } catch (e) {
    await removeImages(stored)
    throw e
  }
  const top = renditions.reduce((a, b) => (b.w > a.w ? b : a))
  return { url: variants[top.w], width: top.w, height: top.h, variants }
}

/** Every stored URL of an image row (variants + main url) for clean-up. */
export const urlsOf = (row) => (row ? [row.url, ...Object.values(row.variants || {})] : [])

// Client file names are only echoed back as labels (JSON-escaped), never used as paths.
export const displayName = (name) => String(name || 'file').replace(/[\u0000-\u001f\u007f]/g, '').slice(-200) || 'file'

/**
 * Processes multer temp files one at a time. Files that are not usable images end up in `rejected` with the reason;
 * a storage outage (5xx) aborts the whole batch and removes what was already stored.
 * Returns { ready: [{ file, image: { url, width, height, variants } }], rejected: [{ file, code, reason }] }.
 */
export async function storeUploads(files) {
  const ready = []
  const rejected = []
  for (const f of files) {
    const file = displayName(f.originalname)
    try {
      const buf = await readFile(f.path)
      ready.push({ file, image: await processAndStore(buf) })
    } catch (e) {
      if (e instanceof AppError && e.status < 500) { rejected.push({ file, code: e.code, reason: e.message }); continue }
      await removeImages(ready.flatMap((r) => urlsOf(r.image)))
      throw e
    }
  }
  return { ready, rejected }
}

/** Removes stored files of deleted / never-saved images, keeping any URL that a product image, category or combo still references. */
export async function removeUnusedImages(q, urls) {
  const list = [...new Set(urls.filter(Boolean))]
  if (!list.length) return
  const used = new Set((await q(
    `select pi.url as u from product_images pi where pi.url = any($1::text[])
     union select v.value from product_images pi, jsonb_each_text(coalesce(pi.variants, '{}'::jsonb)) v where v.value = any($1::text[])
     union select c.image_url from categories c where c.image_url = any($1::text[])
     union select cb.image_url from combos cb where cb.image_url = any($1::text[])`, [list])).rows.map((r) => r.u))
  await removeImages(list.filter((u) => !used.has(u)))
}
