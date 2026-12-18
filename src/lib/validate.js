// Zod request validation. Parsed (and coerced) values replace req.body / req.params; query goes to req.validQuery
// because Express 5 makes req.query read-only.
import { z } from 'zod'
import { AppError } from './errors.js'

export const issuesOf = (err) => err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))

export function validate({ body, query, params }) {
  return (req, _res, next) => {
    try {
      if (params) req.params = parse(params, req.params, 'params')
      if (query) req.validQuery = parse(query, req.query, 'query')
      if (body) req.body = parse(body, req.body ?? {}, 'body')
      next()
    } catch (e) {
      next(e)
    }
  }
}

function parse(schema, data, where) {
  const r = schema.safeParse(data)
  if (r.success) return r.data
  throw new AppError(400, 'VALIDATION_ERROR', `Invalid request ${where}`, issuesOf(r.error))
}

export const parseOrThrow = (schema, data, where = 'body') => parse(schema, data, where)

// ---- reusable field schemas ----
export const uuid = z.string().uuid()
export const slugField = z.string().trim().toLowerCase().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits and hyphens only').max(120)
export const pincode = z.string().regex(/^[1-9][0-9]{5}$/, 'Enter a valid 6-digit pincode')
export const phone = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number'))
export const visitorId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'visitorId must be 8-64 chars [A-Za-z0-9_-]')
export const rupeeAmount = z.number().finite().min(0).max(100_000_000)
export const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'colour must look like #rrggbb')
export const emptyToUndef = (s) => z.preprocess((v) => (v === '' || v === null ? undefined : v), s)
export const boolQ = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')

export const pagination = {
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(24),
}
export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')

// Shared cart line schema (storefront cart / quote / order / sync).
export const cartItem = z
  .object({
    type: z.enum(['product', 'combo']),
    productId: uuid.optional(),
    comboSlug: slugField.optional(),
    finish: z.string().trim().max(60).optional(),
    picks: z.record(z.string(), uuid).optional(),
    qty: z.number().int().min(1).max(20),
  })
  .refine((i) => (i.type === 'product' ? !!i.productId : !!i.comboSlug), { message: 'productId (product) or comboSlug (combo) is required' })

export const cartPayload = {
  items: z.array(cartItem).min(1).max(40),
  couponCode: z.string().trim().min(1).max(40).optional(),
  pincode: pincode.optional(),
  zone: z.enum(['in', 'out']).optional(),
}
