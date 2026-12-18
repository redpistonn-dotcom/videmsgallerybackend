// Public phase-3 endpoints, mounted on the catalogue router (/api): newsletter, product reviews, featured reviews, guest invoice.
import crypto from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../../db/index.js'
import { notFound } from '../../lib/errors.js'
import { pagination, phone, slugField, validate } from '../../lib/validate.js'
import { limiters } from '../../middleware/rateLimit.js'
import { invoiceForGuest } from '../../services/invoices.js'
import { ORDER_NO_RE } from '../../services/orders.js'
import { publicReview } from '../../services/reviews.js'

export const publicCommerceRouter = Router()

// ---------- newsletter (single opt-in; identical answer whether the address is new, subscribed or unsubscribed) ----------
const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid e-mail address').max(254))

publicCommerceRouter.post('/newsletter', limiters.order, validate({ body: z.object({ email, source: z.enum(['footer', 'checkout', 'account']).optional() }) }), async (req, res) => {
  // one statement on every path (new, already subscribed, re-subscribe), so neither the answer nor the work reveals the address' state
  await query(
    `insert into newsletter_subscribers (email, source, unsubscribe_token) values ($1, $2, $3)
     on conflict (email) do update set
       status = 'subscribed', unsubscribed_at = null,
       subscribed_at = case when newsletter_subscribers.status = 'unsubscribed' then now() else newsletter_subscribers.subscribed_at end,
       source = case when newsletter_subscribers.status = 'unsubscribed' then coalesce(excluded.source, newsletter_subscribers.source) else newsletter_subscribers.source end`,
    [req.body.email, req.body.source ?? null, crypto.randomBytes(32).toString('base64url')])
  res.status(202).json({ ok: true })
})

// A well-formed token always answers 200: unknown tokens belong to erased rows (nothing left to unsubscribe), so no oracle exists.
publicCommerceRouter.post('/newsletter/unsubscribe', limiters.order, validate({ body: z.object({ token: z.string().trim().regex(/^[A-Za-z0-9_-]{43}$/, 'This unsubscribe link is incomplete') }) }), async (req, res) => {
  await query(`update newsletter_subscribers set status = 'unsubscribed', unsubscribed_at = now() where unsubscribe_token = $1 and status = 'subscribed'`, [req.body.token])
  res.json({ ok: true })
})

// ---------- reviews ----------
const SORTS = { recent: 'r.created_at desc, r.id', highest: 'r.rating desc, r.created_at desc, r.id', lowest: 'r.rating asc, r.created_at desc, r.id' }

publicCommerceRouter.get(
  '/products/:slug/reviews',
  validate({ params: z.object({ slug: slugField }), query: z.object({ page: pagination.page, limit: z.coerce.number().int().min(1).max(50).default(10), sort: z.enum(['recent', 'highest', 'lowest']).default('recent') }) }),
  async (req, res) => {
    const p = (await query(`select p.id, p.rating_avg, p.rating_count from products p join categories c on c.id = p.category_id where p.slug = $1 and p.status = 'active' and c.is_active`, [req.params.slug])).rows[0]
    if (!p) throw notFound('Product not found')
    const { page, limit, sort } = req.validQuery
    const [hist, items] = await Promise.all([
      query(`select rating, count(*)::int n from product_reviews where product_id = $1 and status = 'approved' group by rating`, [p.id]),
      query(`select r.* from product_reviews r where r.product_id = $1 and r.status = 'approved' order by ${SORTS[sort]} limit ${limit} offset ${(page - 1) * limit}`, [p.id]),
    ])
    const histogram = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    for (const h of hist.rows) histogram[h.rating] = h.n
    const count = Object.values(histogram).reduce((a, b) => a + b, 0)
    // the average is the product's derived rating (same number as on the product card)
    res.json({ summary: { average: count ? Number(p.rating_avg) : 0, count, histogram }, items: items.rows.map(publicReview), total: count, page, limit })
  },
)

publicCommerceRouter.get('/reviews/featured', validate({ query: z.object({ limit: z.coerce.number().int().min(1).max(12).default(6) }) }), async (req, res) => {
  const { rows } = await query(
    `select r.id, r.rating, r.title, r.body, r.author_name, r.created_at, p.name as product_name, p.slug as product_slug
       from product_reviews r join products p on p.id = r.product_id join categories c on c.id = p.category_id
      where r.status = 'approved' and r.rating >= 4 and char_length(r.body) >= 40 and p.status = 'active' and c.is_active
      order by r.created_at desc, r.id limit ${req.validQuery.limit}`)
  res.json({ items: rows.map((r) => ({ id: r.id, rating: r.rating, title: r.title, body: r.body, author: r.author_name, createdAt: r.created_at, product: { name: r.product_name, slug: r.product_slug } })) })
})

// ---------- invoice for a guest (same proof as the order lookup: order number + phone; anything else is 404) ----------
publicCommerceRouter.get(
  '/orders/:orderNo/invoice',
  limiters.order,
  validate({ params: z.object({ orderNo: z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number') }), query: z.object({ phone }) }),
  async (req, res) => {
    res.json(await invoiceForGuest(query, req.params.orderNo, req.validQuery.phone))
  },
)
