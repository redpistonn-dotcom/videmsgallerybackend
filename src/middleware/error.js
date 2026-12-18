import { AppError } from '../lib/errors.js'
import { logger } from '../lib/logger.js'

export function notFoundHandler(req, _res, next) {
  next(new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`))
}

// Maps known failures to { error: { code, message, details? } }. Unknown errors become a generic 500: no stack, no SQL.
export function errorHandler(err, req, res, _next) {
  let status = 500
  let body = { code: 'INTERNAL_ERROR', message: 'Something went wrong' }

  if (err instanceof AppError) {
    status = err.status
    body = { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) }
  } else if (err?.type === 'entity.parse.failed') {
    status = 400; body = { code: 'INVALID_JSON', message: 'Request body is not valid JSON' }
  } else if (err?.type === 'entity.too.large' || err?.code === 'LIMIT_FILE_SIZE') {
    status = 413; body = { code: 'PAYLOAD_TOO_LARGE', message: 'Request or file is too large' }
  } else if (err?.name === 'MulterError') {
    status = 400; body = { code: 'UPLOAD_ERROR', message: 'Invalid file upload' }
  } else if (err?.code === '23505') {
    status = 409; body = { code: 'CONFLICT', message: 'A record with the same unique value already exists', details: { constraint: err.constraint } }
  } else if (err?.code === '23503') {
    status = 409; body = { code: 'REFERENCED', message: 'This record is referenced by other data' }
  } else if (err?.code === '23514' || err?.code === '23502') {
    status = 422; body = { code: 'CONSTRAINT_VIOLATION', message: 'The values violate a data rule' }
  } else if (err?.code === '22P02' || err?.code === '22003' || err?.code === '22021' || err?.code === '22008' || err?.code === '22007') { // 22008/22007: impossible date such as 2026-02-31 // 22021: e.g. a NUL character in text
    status = 400; body = { code: 'BAD_REQUEST', message: 'Malformed value in request' }
  }

  if (status >= 500) logger.error({ code: err?.code, msg: err?.message, path: req.path, method: req.method }, 'unhandled error')
  res.status(status).json({ error: body })
}
