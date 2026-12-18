import { Router } from 'express'
import { z } from 'zod'
import { query } from '../../db/index.js'
import { cartItem, cartPayload, phone, pincode, validate, visitorId } from '../../lib/validate.js'
import { optionalCustomer } from '../../middleware/customerAuth.js'
import { computeDelivery, publicDelivery, resolveZone } from '../../services/delivery.js'
import { publicCoupon } from '../../services/coupons.js'
import { buildQuote, publicQuote } from '../../services/pricing.js'
import { syncCart } from '../../services/analytics.js'
import { rupees } from '../../lib/money.js'

export const cartRouter = Router()

const quoteBody = z.object({ ...cartPayload, items: z.array(cartItem).max(40), phone: phone.optional() })

// Optional Bearer: a signed-in customer's coupon limits (first order, per customer) are evaluated on the account as well as the phone.
const who = (req) => ({ phone: req.body.phone || req.customer?.phone, customerId: req.customer?.id || null })

cartRouter.post('/cart/quote', optionalCustomer, validate({ body: quoteBody }), async (req, res) => {
  const r = await buildQuote(query, req.body, who(req))
  res.json(publicQuote(r))
})

cartRouter.post('/coupons/validate', optionalCustomer, validate({ body: quoteBody.extend({ couponCode: z.string().trim().min(1).max(40) }) }), async (req, res) => {
  const r = await buildQuote(query, req.body, who(req))
  res.json({ ...publicCoupon(r.coupon), subtotal: rupees(r.subtotalPaise), total: rupees(r.totalPaise) })
})

cartRouter.get('/delivery/check', validate({ query: z.object({ pincode, subtotal: z.coerce.number().min(0).optional() }) }), async (req, res) => {
  const { pincode: pin, subtotal } = req.validQuery
  const resolved = await resolveZone(query, { pincode: pin })
  res.json({ pincode: pin, ...publicDelivery(computeDelivery(resolved, subtotal === undefined ? null : Math.round(subtotal * 100))) })
})

// Optional Bearer: a signed-in customer's cart is linked to the account (GET /me/cart brings it to another device).
cartRouter.put('/cart/sync', optionalCustomer, validate({ body: z.object({ visitorId, items: z.array(cartItem).max(40) }) }), async (req, res) => {
  res.json(await syncCart({ ...req.body, customerId: req.customer?.id || null }))
})
