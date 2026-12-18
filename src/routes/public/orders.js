import { Router } from 'express'
import { z } from 'zod'
import { STATES } from '../../lib/constants.js'
import { cartPayload, emptyToUndef, phone, pincode, uuid, validate, visitorId } from '../../lib/validate.js'
import { limiters } from '../../middleware/rateLimit.js'
import { optionalCustomer } from '../../middleware/customerAuth.js'
import { ORDER_NO_RE, createOrder, getOrderForCustomer } from '../../services/orders.js'
import { notifyOrderPlaced } from '../../services/mailer.js'

export const ordersRouter = Router()

// No price/total/discount/shipping fields exist in this schema: unknown keys are dropped, so client-side prices cannot reach the server logic.
// Guests must send customer + address (checked in createOrder). A signed-in customer may omit them: the profile and the default (or addressId) saved address are used.
const orderBody = z.object({
  customer: z.object({
    name: z.string().trim().min(2).max(100),
    phone,
    email: emptyToUndef(z.email().max(120).optional()),
  }).optional(),
  address: z.object({
    line1: z.string().trim().min(5).max(200),
    line2: emptyToUndef(z.string().trim().max(200).optional()),
    landmark: emptyToUndef(z.string().trim().max(100).optional()),
    city: z.string().trim().min(2).max(80),
    state: z.enum(STATES),
    pincode,
    location: z.object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
    }).nullable().optional(),
  }).optional(),
  addressId: uuid.optional(),
  whatsappOptIn: z.boolean().optional(),
  zone: cartPayload.zone,
  notes: emptyToUndef(z.string().trim().max(500).optional()),
  items: cartPayload.items,
  couponCode: cartPayload.couponCode,
  visitorId: visitorId.optional(),
})

ordersRouter.post('/orders', limiters.order, optionalCustomer, validate({ body: orderBody }), async (req, res) => {
  const order = await createOrder(req.body, { accountId: req.customer?.id || null })
  res.status(201).json(order)
  notifyOrderPlaced(order.orderNo) // phase 3 BE-B: e-mails after the order committed; never throws, never delays the response
})

ordersRouter.get(
  '/orders/:orderNo',
  limiters.order,
  validate({ params: z.object({ orderNo: z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number') }), query: z.object({ phone }) }),
  async (req, res) => {
    res.json(await getOrderForCustomer(req.params.orderNo, req.validQuery.phone))
  },
)
