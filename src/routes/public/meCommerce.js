// /api/me/* phase-3 additions (mounted on meRouter, so every route already has a verified customer in req.customer):
// review eligibility, my reviews, submit a review, my order's invoice. Always scoped by req.customer.id.
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { conflict, forbidden, isUniqueViolation, notFound } from '../../lib/errors.js'
import { emptyToUndef, uuid, validate } from '../../lib/validate.js'
import { limiters } from '../../middleware/rateLimit.js'
import { invoiceForAccount } from '../../services/invoices.js'
import { ORDER_NO_RE } from '../../services/orders.js'
import { displayName, eligibleOrderFor, eligibleProducts, myReview } from '../../services/reviews.js'

export const meCommerceRouter = Router()

meCommerceRouter.get('/reviews/eligible', async (req, res) => {
  res.json({ items: await eligibleProducts(query, req.customer.id) })
})

meCommerceRouter.get('/reviews', async (req, res) => {
  const { rows } = await query(
    `select r.*, p.name as product_name, p.slug as product_slug from product_reviews r join products p on p.id = r.product_id
      where r.customer_id = $1 order by r.created_at desc, r.id`, [req.customer.id])
  res.json({ items: rows.map(myReview) })
})

const reviewBody = z.object({
  productId: uuid,
  rating: z.number().int().min(1).max(5),
  title: emptyToUndef(z.string().trim().max(80).optional()),
  body: z.string().trim().min(10, 'At least 10 characters').max(2000, 'At most 2000 characters'),
})

meCommerceRouter.post('/reviews', limiters.order, validate({ body: reviewBody }), async (req, res) => {
  const b = req.body
  const review = await tx(async (q) => {
    // the customers row serialises this customer's review writes, so "one review per product" also holds for double submits
    const c = (await q(`select name from customers where id = $1 for update`, [req.customer.id])).rows[0]
    const p = (await q(`select id, name, slug, status from products where id = $1`, [b.productId])).rows[0]
    if (!p) throw notFound('Product not found')
    const orderId = p.status === 'active' ? await eligibleOrderFor(q, req.customer.id, p.id) : null
    if (!orderId) throw forbidden('You can review products from your delivered orders', 'NOT_ELIGIBLE')
    const dup = () => conflict('You have already reviewed this product', undefined, 'ALREADY_REVIEWED')
    if ((await q(`select 1 from product_reviews where customer_id = $1 and product_id = $2`, [req.customer.id, p.id])).rows[0]) throw dup()
    try {
      const r = (await q(
        `insert into product_reviews (product_id, customer_id, order_id, rating, title, body, author_name) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
        [p.id, req.customer.id, orderId, b.rating, b.title || null, b.body, displayName(c.name)])).rows[0]
      return { ...r, product_name: p.name, product_slug: p.slug }
    } catch (e) {
      if (isUniqueViolation(e)) throw dup()
      throw e
    }
  })
  res.status(201).json({ review: myReview(review) })
})

meCommerceRouter.get('/orders/:orderNo/invoice', validate({ params: z.object({ orderNo: z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number') }) }), async (req, res) => {
  res.json(await invoiceForAccount(query, req.params.orderNo, req.customer.id))
})
