// Juspay + Twilio endpoints and first-party analytics ingestion.
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../config.js'
import { query } from '../../db/index.js'
import { notConfigured, notFound, unauthorized } from '../../lib/errors.js'
import { optionalCustomer } from '../../middleware/customerAuth.js'
import { ORDER_NO_RE } from '../../services/orders.js'
import { PII_KEYS, ingestEvents } from '../../services/analytics.js'
import * as juspay from '../../services/juspay.js'
import { notifyOrderStatus } from '../../services/mailer.js'
import * as mockPayments from '../../services/mockPayments.js'
import * as whatsapp from '../../services/whatsapp.js'
import { limiters } from '../../middleware/rateLimit.js'
import { phone, slugField, validate, visitorId } from '../../lib/validate.js'

export const integrationsRouter = Router()

// ---------- Juspay (HyperCheckout; see services/juspay.js) ----------
const needJuspay = (_req, _res, next) => (juspay.isConfigured() ? next() : next(notConfigured('Juspay payments')))
const needMockPayment = (_req, _res, next) => (config.paymentMode === 'mock' ? next() : next(notConfigured('Test payment simulator')))
const needTwilio = (_req, _res, next) => (whatsapp.isConfigured() ? next() : next(notConfigured('Twilio')))
const orderNo = z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number')
const paymentSessionBody = z.object({ orderNo, phone })
const mockToken = z.string().min(1).max(2048)

// Selects the configured provider. The mock provider is only enabled outside production.
integrationsRouter.post('/payments/session', limiters.order, optionalCustomer, validate({ body: paymentSessionBody }), async (req, res) => {
  const o = (await query(`select id, order_no, customer_id, phone, email, status, payment_status, total_paise from orders where order_no = $1 and phone = $2`, [req.body.orderNo, req.body.phone])).rows[0]
  if (!o) throw notFound('Order not found')
  if (config.paymentMode === 'mock') return res.json(mockPayments.createSession(o, config.storefrontUrl))
  res.json(await juspay.createSession(o, { customerId: req.customer?.id && req.customer.id === o.customer_id ? req.customer.id : null }))
})

integrationsRouter.get('/payments/mock/session', needMockPayment, validate({ query: z.object({ token: mockToken }) }), async (req, res) => {
  res.json(await mockPayments.getSession(req.validQuery.token))
})

integrationsRouter.post('/payments/mock/complete', needMockPayment, limiters.order, validate({ body: z.object({ token: mockToken, outcome: z.enum(['success', 'failed']) }) }), async (req, res) => {
  res.json(await mockPayments.complete(req.body.token, req.body.outcome))
})

// { orderNo, phone } -> { paymentUrl }. The phone must match the order (404 otherwise, so order numbers cannot be probed).
integrationsRouter.post('/payments/juspay/session', needJuspay, limiters.order, optionalCustomer, validate({ body: paymentSessionBody }), async (req, res) => {
  const o = (await query(`select id, order_no, customer_id, phone, email, status, payment_status, total_paise from orders where order_no = $1 and phone = $2`, [req.body.orderNo, req.body.phone])).rows[0]
  if (!o) throw notFound('Order not found')
  res.json(await juspay.createSession(o, { customerId: req.customer?.id && req.customer.id === o.customer_id ? req.customer.id : null }))
})

// Juspay sends the shopper back here (?order_id=...&status=...&signature=...). The query is never trusted: the status is
// fetched server-side, recorded, and the shopper is redirected to the storefront order page.
integrationsRouter.get('/payments/juspay/return', needJuspay, limiters.order, validate({ query: z.object({ order_id: orderNo }) }), async (req, res) => {
  const no = req.validQuery.order_id
  let payment = 'pending' // provider unreachable: the webhook (or the next visit) settles it
  try {
    const r = await juspay.reconcile(no, 'return')
    whatsapp.flush(r.notificationIds)
    notifyOrderStatus(r.statusMail)
    payment = r.payment
  } catch (e) {
    if (e?.status === 404) throw e
  }
  res.redirect(302, `${config.storefrontUrl}/order/${encodeURIComponent(no)}?payment=${payment}`)
})

// Basic-auth webhook. The body only says WHICH order changed; the status always comes from the Order Status API.
// 200 for every handled event (including unknown orders, so Juspay stops retrying); 5xx when Juspay itself is unreachable (it retries).
integrationsRouter.post('/payments/juspay/webhook', needJuspay, async (req, res) => {
  if (!juspay.verifyWebhookAuth(req.get('authorization'))) throw unauthorized('Invalid webhook credentials', 'INVALID_WEBHOOK_AUTH')
  const no = juspay.webhookOrderId(req.body)
  if (!no || !ORDER_NO_RE.test(no)) return res.json({ ok: true, outcome: 'ignored' })
  try {
    const r = await juspay.reconcile(no, 'webhook')
    whatsapp.flush(r.notificationIds)
    notifyOrderStatus(r.statusMail)
    res.json({ ok: true, outcome: r.outcome })
  } catch (e) {
    if (e?.status === 404) return res.json({ ok: true, outcome: 'unknown_order' })
    throw e
  }
})

// ---------- Twilio status callback ----------
integrationsRouter.post('/webhooks/twilio/status', needTwilio, async (req, res) => {
  const url = config.twilio.webhookUrl
  if (!url || !whatsapp.verifyTwilioSignature(url, req.body || {}, req.get('x-twilio-signature'))) throw unauthorized('Invalid signature', 'INVALID_SIGNATURE')
  const n = await whatsapp.applyTwilioStatus(req.body || {})
  res.json({ ok: true, updated: n })
})

// ---------- analytics ----------
const props = z
  .record(z.string().regex(/^[A-Za-z0-9_]{1,40}$/), z.union([z.string().max(100), z.number(), z.boolean()]))
  .refine((o) => Object.keys(o).length <= 10, 'at most 10 props')
  .refine((o) => !Object.keys(o).some((k) => PII_KEYS.test(k)), 'props must not contain personal data')

const event = z.object({
  type: z.enum(['page_view', 'product_view', 'product_click', 'category_view', 'combo_view', 'search', 'add_to_cart', 'remove_from_cart', 'begin_checkout', 'coupon_applied', 'order_placed', 'wishlist_add']),
  productSlug: slugField.optional(),
  categorySlug: slugField.optional(),
  comboSlug: slugField.optional(),
  path: z.string().max(300).optional(),
  props: props.optional(),
})

const analyticsBody = z.object({
  visitorId,
  events: z.array(event).min(1).max(50),
  context: z
    .object({ referrer: z.string().max(500).optional(), utmSource: z.string().max(80).optional(), utmMedium: z.string().max(80).optional(), utmCampaign: z.string().max(120).optional(), landingPath: z.string().max(300).optional() })
    .optional(),
})

integrationsRouter.post('/analytics/events', limiters.analytics, validate({ body: analyticsBody }), async (req, res) => {
  const out = await ingestEvents({ ...req.body, ip: req.ip, ua: req.get('user-agent') })
  res.status(202).json({ accepted: out.accepted })
})
