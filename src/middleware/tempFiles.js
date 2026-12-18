// Multipart uploads (product images, ZIP archives) are streamed by multer to a private temp folder instead of memory, so ten
// 15 MB photos or a large archive never sit in RAM at once. This middleware (mounted BEFORE multer) deletes those temp files
// when the response is finished or the connection drops, whatever happened in between.
import { mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const tmpUploadDir = path.join(os.tmpdir(), 'vg-uploads')
mkdirSync(tmpUploadDir, { recursive: true })

const filesOf = (req) => [...(req.file ? [req.file] : []), ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat())]

export function removeTempFiles(req, res, next) {
  res.on('close', () => {
    for (const f of filesOf(req)) if (f?.path) unlink(f.path).catch(() => {})
  })
  next()
}
