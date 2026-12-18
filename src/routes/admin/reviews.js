// Admin: review moderation. Read for every role; approve / reject / reply / delete for owner and admin (router guard).
// The product rating is recounted by the database trigger on every change. Every write is audit-logged.
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { notFound, unprocessable } from '../../lib/errors.js'
import { like } from '../../lib/sql.js'
import { pagination, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { ADMIN_REVIEW_SELECT, adminReview } from '../../services/reviews.js'

export const reviewsAdminRouter = Router()

const FROM = `from product_reviews r join products p on p.id = r.product_id`

reviewsAdminRouter.get('/', validate({ query: z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'all']).default('all'),
  q: z.string().trim().max(100).optional(),
  productId: uuid.optional(),
  page: pagination.page,
  limit: pagination.limit,
}) }), async (req, res) => {
  const f = req.validQuery
  const where = ['true']
  const params = []
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)) }
  if (f.productId) add('r.product_id = ?', f.productId)
  if (f.q) add('(r.title ilike ? or r.body ilike ? or r.author_name ilike ? or p.name ilike ?)', like(f.q))
  const base = where.join(' and ')
  const counts = { pending: 0, approved: 0, rejected: 0 } // per tab, with the same search / product filter
  for (const r of (await query(`select r.status, count(*)::int n ${FROM} where ${base} group by r.status`, params)).rows) counts[r.status] = r.n
  if (f.status !== 'all') add('r.status = ?', f.status)
  const w = where.join(' and ')
  const total = (await query(`select count(*)::int n ${FROM} where ${w}`, params)).rows[0].n
  const { rows } = await query(`${ADMIN_REVIEW_SELECT} where ${w} order by r.created_at desc, r.id limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
  res.json({ items: rows.map(adminReview), total, page: f.page, limit: f.limit, totalPages: Math.max(1, Math.ceil(total / f.limit)), counts })
})

const idParam = z.object({ id: uuid })
const blankToNull = (v) => (typeof v === 'string' && v.trim() === '' ? null : v)

reviewsAdminRouter.patch('/:id', validate({ params: idParam, body: z.object({
  status: z.enum(['approved', 'rejected']).optional(),
  rejectReason: z.preprocess(blankToNull, z.string().trim().max(200).nullable()).optional(),
  reply: z.preprocess(blankToNull, z.string().trim().max(1000).nullable()).optional(), // null or '' removes the reply
}).strict().refine((b) => Object.keys(b).length > 0, 'Nothing to update') }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    const cur = (await q(`select * from product_reviews where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Review not found')
    const status = b.status ?? cur.status
    if (b.rejectReason && status !== 'rejected') throw unprocessable('A reason can only be given when rejecting', [{ path: 'rejectReason', message: 'Only with status "rejected"' }])
    const reason = status === 'rejected' ? (b.rejectReason !== undefined ? b.rejectReason : cur.reject_reason) : null
    const setReply = b.reply !== undefined
    await q(
      `update product_reviews set status = $2, reject_reason = $3,
         reply_body = case when $4::boolean then $5::text else reply_body end,
         replied_at = case when not $4::boolean then replied_at when $5::text is null then null
                           when $5::text is distinct from reply_body then now() else replied_at end
       where id = $1`, [cur.id, status, reason, setReply, setReply ? b.reply : null])
    await audit(q, req, 'review.moderate', 'product_review', cur.id, {
      from: cur.status, to: status, ...(reason ? { rejectReason: reason } : {}), ...(setReply ? { reply: b.reply ? 'set' : 'removed' } : {}),
    })
    return (await q(`${ADMIN_REVIEW_SELECT} where r.id = $1`, [cur.id])).rows[0]
  })
  res.json(adminReview(out))
})

reviewsAdminRouter.delete('/:id', validate({ params: idParam }), async (req, res) => {
  await tx(async (q) => {
    const r = (await q(`delete from product_reviews where id = $1 returning product_id, status`, [req.params.id])).rows[0]
    if (!r) throw notFound('Review not found')
    await audit(q, req, 'review.delete', 'product_review', req.params.id, { productId: r.product_id, status: r.status })
  })
  res.json({ ok: true })
})
