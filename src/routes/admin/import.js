import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { badRequest } from '../../lib/errors.js'
import { boolQ, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { query } from '../../db/index.js'
import { COLUMNS, DOC, applyBatch, getBatch, templateCsv, validateUpload } from '../../services/import.js'
import { LIMITS as ZIP_LIMITS, importImageArchive } from '../../services/imageImport.js'
import { removeTempFiles, tmpUploadDir } from '../../middleware/tempFiles.js'
import { addImage } from './products.js'

export const importRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
const kindParam = z.object({ kind: z.enum(['products', 'stock', 'prices']) })

importRouter.get('/template.csv', validate({ query: z.object({ kind: z.enum(['products', 'stock', 'prices']).default('products') }) }), (req, res) => {
  const kind = req.validQuery.kind
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="import-${kind}-template.csv"`)
  res.send(templateCsv(kind))
})

importRouter.get('/columns', (_req, res) => res.json({ columns: COLUMNS, notes: DOC }))

// Import history (latest 50 batches, without the stored rows).
importRouter.get('/', async (_req, res) => {
  const { rows } = await query(`select id, kind, filename, status, total_rows, ok_rows, error_rows, created_at, applied_at from import_batches order by created_at desc limit 50`)
  res.json({ items: rows.map((b) => ({ id: b.id, kind: b.kind, filename: b.filename, status: b.status, totalRows: b.total_rows, okRows: b.ok_rows, errorRows: b.error_rows, createdAt: b.created_at, appliedAt: b.applied_at })) })
})

importRouter.get('/:batchId', validate({ params: z.object({ batchId: uuid }) }), async (req, res) => res.json(await getBatch(req.params.batchId)))

// POST /import/products/validate  (also /stock/validate and /prices/validate), multipart field "file"
importRouter.post('/:kind/validate', upload.single('file'), validate({ params: kindParam }), async (req, res) => {
  if (!req.file) throw badRequest('Attach a CSV file in the "file" field', undefined, 'FILE_REQUIRED')
  const name = req.file.originalname || 'upload.csv'
  if (!/\.(csv|txt)$/i.test(name) && !/csv|text\/plain|excel/i.test(req.file.mimetype)) throw badRequest('Upload a .csv file', undefined, 'INVALID_FILE_TYPE')
  res.status(201).json(await validateUpload({ kind: req.params.kind, filename: name, buffer: req.file.buffer, adminId: req.admin.id }))
})

importRouter.post('/:batchId/apply', validate({ params: z.object({ batchId: uuid }), body: z.object({ requireClean: z.boolean().default(false) }) }), async (req, res) => {
  res.json(await applyBatch(req.params.batchId, { adminId: req.admin.id, requireClean: req.body.requireClean, audit: (q, action, entity, id, diff) => audit(q, req, action, entity, id, diff) }))
})

// ---------- phase 3 (BE-B): product photos from a ZIP archive ----------
// POST /import/images?dryRun=true|false (default true), multipart field "archive". The archive is streamed to a temp file.
const archiveUpload = multer({ dest: tmpUploadDir, defParamCharset: 'utf8', limits: { fileSize: ZIP_LIMITS.archiveBytes, files: 1, fields: 5 } }).single('archive')

importRouter.post('/images', removeTempFiles, archiveUpload, validate({ query: z.object({ dryRun: boolQ.default(true) }) }), async (req, res) => {
  if (!req.file) throw badRequest('Attach a .zip archive in the "archive" field', undefined, 'FILE_REQUIRED')
  res.json(await importImageArchive({
    path: req.file.path, filename: req.file.originalname, dryRun: req.validQuery.dryRun, req, addImage,
    audit: (q, action, entity, id, diff) => audit(q, req, action, entity, id, diff),
  }))
})
