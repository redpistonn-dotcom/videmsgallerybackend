// Admin: newsletter list, CSV export (subscribed only, for any e-mail tool) and erasure of one address.
// Read for every role (the export is audit-logged); delete for owner and admin (router guard).
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../config.js'
import { query, tx } from '../../db/index.js'
import { notFound } from '../../lib/errors.js'
import { istDate } from '../../lib/gst.js'
import { like } from '../../lib/sql.js'
import { pagination, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'

export const newsletterAdminRouter = Router()

const toRow = (r) => ({ id: r.id, email: r.email, status: r.status, source: r.source, subscribedAt: r.subscribed_at, unsubscribedAt: r.unsubscribed_at })

newsletterAdminRouter.get('/', validate({ query: z.object({
  status: z.enum(['subscribed', 'unsubscribed', 'all']).default('all'),
  q: z.string().trim().max(100).optional(),
  page: pagination.page,
  limit: pagination.limit,
}) }), async (req, res) => {
  const f = req.validQuery
  const where = ['true']
  const params = []
  if (f.status !== 'all') { params.push(f.status); where.push(`status = $${params.length}`) }
  if (f.q) { params.push(like(f.q.toLowerCase())); where.push(`email like $${params.length}`) }
  const w = where.join(' and ')
  const total = (await query(`select count(*)::int n from newsletter_subscribers where ${w}`, params)).rows[0].n
  const { rows } = await query(`select * from newsletter_subscribers where ${w} order by subscribed_at desc, id limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
  res.json({ items: rows.map(toRow), total, page: f.page, limit: f.limit, totalPages: Math.max(1, Math.ceil(total / f.limit)) })
})

/** One CSV cell: text that a spreadsheet would run as a formula (= + - @, tab, CR) is prefixed with ', then RFC 4180 quoting. */
export function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s
}

newsletterAdminRouter.get('/export.csv', async (req, res) => {
  const { rows } = await query(`select email, source, subscribed_at, unsubscribe_token from newsletter_subscribers where status = 'subscribed' order by subscribed_at, email`)
  const lines = [['email', 'source', 'subscribed_at', 'unsubscribe_url'], ...rows.map((r) => [
    r.email, r.source, new Date(r.subscribed_at).toISOString(), `${config.storefrontUrl}/unsubscribe?token=${r.unsubscribe_token}`,
  ])].map((cols) => cols.map(csvCell).join(','))
  await audit(query, req, 'newsletter.export', 'newsletter_subscriber', null, { count: rows.length })
  res.set('Content-Type', 'text/csv; charset=utf-8')
  res.set('Content-Disposition', `attachment; filename="newsletter-subscribers-${istDate(new Date())}.csv"`)
  res.set('Cache-Control', 'no-store')
  res.send(lines.join('\r\n') + '\r\n')
})

// Erasure of one address (no copy of it is kept, not even in the audit trail).
newsletterAdminRouter.delete('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  await tx(async (q) => {
    const r = await q(`delete from newsletter_subscribers where id = $1`, [req.params.id])
    if (!r.rowCount) throw notFound('Subscriber not found')
    await audit(q, req, 'newsletter.erase', 'newsletter_subscriber', req.params.id)
  })
  res.json({ ok: true })
})
