// Admin: one-off photo uploads for categories and combos (products have their own gallery endpoints).
// POST   /api/admin/media/images   multipart field "image" -> { url, width, height, variants } (same pipeline as product photos)
// DELETE /api/admin/media/images   { url } -> removes a stored photo that nothing references any more (forms call it on cancel)
import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { config } from '../../config.js'
import { query } from '../../db/index.js'
import { badRequest } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { removeTempFiles, tmpUploadDir } from '../../middleware/tempFiles.js'
import { audit } from '../../services/audit.js'
import { removeUnusedImages, storeUploads } from '../../services/images.js'
import { removeImages } from '../../services/storage.js'

export const mediaRouter = Router()
const upload = multer({ dest: tmpUploadDir, defParamCharset: 'utf8', limits: { fileSize: config.uploadMaxBytes, files: 1, fields: 2, fieldSize: 256 } }).single('image')

mediaRouter.post('/images', removeTempFiles, upload, async (req, res) => {
  if (!req.file) throw badRequest('Attach a photo in the "image" field', undefined, 'FILE_REQUIRED')
  const { ready, rejected } = await storeUploads([req.file])
  if (!ready.length) throw badRequest(rejected[0].reason, undefined, rejected[0].code)
  const img = ready[0].image
  // categories and combos keep one address only, so the smaller renditions would never be used (or cleaned up): drop them now
  await removeImages(Object.values(img.variants || {}).filter((u) => u !== img.url))
  await audit(query, req, 'media.upload', 'media', null, { url: img.url })
  res.status(201).json({ url: img.url, width: img.width, height: img.height })
})

mediaRouter.delete('/images', validate({ body: z.object({ url: z.string().trim().min(1).max(2048) }) }), async (req, res) => {
  await removeUnusedImages(query, [req.body.url])
  res.json({ ok: true })
})
