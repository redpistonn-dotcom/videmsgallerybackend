// Every error leaves the API as { error: { code, message, details? } } with no stack trace.
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const badRequest = (message, details, code = 'BAD_REQUEST') => new AppError(400, code, message, details)
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') => new AppError(401, code, message)
export const forbidden = (message = 'You do not have permission to do this', code = 'FORBIDDEN') => new AppError(403, code, message)
export const notFound = (message = 'Not found', code = 'NOT_FOUND') => new AppError(404, code, message)
export const conflict = (message, details, code = 'CONFLICT') => new AppError(409, code, message, details)
export const unprocessable = (message, details, code = 'UNPROCESSABLE') => new AppError(422, code, message, details)
export const notConfigured = (what) => new AppError(501, 'NOT_CONFIGURED', `${what} is not configured on this server`)

// Postgres unique-violation helper (works for pg and PGlite).
export const isUniqueViolation = (e) => e && (e.code === '23505' || /duplicate key value/i.test(e.message || ''))
export const constraintOf = (e) => e?.constraint || (/"([^"]+)"/.exec(e?.message || '') || [])[1]
