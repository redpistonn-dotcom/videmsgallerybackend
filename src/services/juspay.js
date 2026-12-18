// Juspay HyperCheckout (hosted payment page). Doc links and the exact fields used are listed in README ("Payments (Juspay)").
//   createSession(order)   POST {JUSPAY_BASE_URL}/session        -> payment_links.web (the customer is redirected there)
//   fetchStatus(orderNo)   GET  {JUSPAY_BASE_URL}/orders/{order_id} (Order Status API): the ONLY source of truth for a payment
//   reconcile(orderNo)     fetchStatus + record the transaction + confirm the order (CHARGED and amount == order total)
//   verifyWebhookAuth(h)   webhooks carry HTTP Basic auth (username / password set in the Juspay dashboard); their body is never trusted
// Both the return URL and the webhook end in reconcile(), which is idempotent: replays and duplicates change nothing.
// Never logged or stored: the API key, Basic credentials, sdk_payload / client auth tokens, card data, response bodies.
import crypto from 'node:crypto'
import { config } from '../config.js'
import { query, tx } from '../db/index.js'
import { AppError, conflict, notConfigured, notFound } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { changeStatus } from './orderStatus.js'

export const isConfigured = () => {
  const j = config.juspay
  return !!(j.merchantId && j.apiKey && j.clientId && j.webhookUsername && j.webhookPassword)
}

export const STATUS = {
  success: new Set(['CHARGED']),
  failed: new Set(['JUSPAY_DECLINED', 'AUTHENTICATION_FAILED', 'AUTHORIZATION_FAILED', 'CAPTURE_FAILED', 'VOIDED', 'VOID_FAILED']),
  refunded: new Set(['AUTO_REFUNDED']),
  notPaid: new Set(['NEW', 'NOT_FOUND']), // no transaction yet (customer left the payment page)
  // everything else (STARTED, PENDING_VBV, AUTHORIZING, AUTHORIZED, COD_INITIATED, CAPTURE_INITIATED, VOID_INITIATED, PARTIAL_CHARGED, ...) is pending
}

const providerError = (what) => new AppError(502, 'PAYMENT_PROVIDER_ERROR', `The payment provider could not be reached (${what}), please try again shortly`)

async function call(method, path, { body, routingId } = {}) {
  const j = config.juspay
  let res
  try {
    res = await fetch(`${j.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${j.apiKey}:`).toString('base64'),
        'x-merchantid': j.merchantId,
        'x-routing-id': routingId,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    logger.warn({ path: path.split('/')[1], code: e?.name }, 'juspay request failed')
    throw providerError('network')
  }
  const json = await res.json().catch(() => null)
  if (!res.ok || !json || typeof json !== 'object') {
    logger.warn({ path: path.split('/')[1], status: res.status }, 'juspay error response') // status only: bodies can hold personal data
    throw providerError(`HTTP ${res.status}`)
  }
  return json
}

const money = (paise) => (Number(paise) / 100).toFixed(2)
const okLink = (u) => {
  try {
    const x = new URL(u)
    return x.protocol === 'https:' || (!config.isProd && x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname))
  } catch { return false }
}

/**
 * Creates (or refreshes) the Juspay order + payment page session for one of our orders.
 * customerId: our customer id, only when the request is signed in as the order's own customer (enables saved payment
 * methods); guests get "" so nothing is ever saved against a phone number someone else could type.
 */
export async function createSession(order, { customerId = null } = {}) {
  if (!isConfigured()) throw notConfigured('Juspay payments')
  if (order.status !== 'pending_payment' || order.payment_status === 'paid') {
    throw conflict('This order does not need a payment', { status: order.status, paymentStatus: order.payment_status }, 'ORDER_NOT_PAYABLE')
  }
  const body = {
    order_id: order.order_no,
    amount: money(order.total_paise),
    currency: 'INR',
    customer_id: customerId || '',
    customer_phone: order.phone,
    ...(order.email ? { customer_email: order.email } : {}),
    payment_page_client_id: config.juspay.clientId,
    action: 'paymentPage',
    return_url: `${config.apiBaseUrl}/api/payments/juspay/return`,
    description: `Order ${order.order_no}`,
  }
  const r = await call('POST', '/session', { body, routingId: order.order_no })
  const url = r?.payment_links?.web
  if (!okLink(url)) {
    logger.warn({ hasLinks: !!r?.payment_links }, 'juspay session without a usable payment link')
    throw providerError('no payment link')
  }
  return { paymentUrl: url }
}

/** Order Status API. Returns the fields we use (never the raw body). */
export async function fetchStatus(orderNo) {
  const s = await call('GET', `/orders/${encodeURIComponent(orderNo)}`, { routingId: orderNo })
  if (s.order_id !== undefined && String(s.order_id) !== orderNo) {
    logger.warn('juspay status for a different order id')
    throw providerError('order id mismatch')
  }
  return {
    status: String(s.status || '').toUpperCase(),
    statusId: s.status_id ?? null,
    amount: s.amount,
    currency: s.currency || 'INR',
    txnId: s.txn_id || s.txn_uuid || null,
    txnUuid: s.txn_uuid || null,
    method: [s.payment_method_type, s.payment_method].filter(Boolean).join(':').slice(0, 100) || null,
  }
}

// one row per Juspay transaction; a settled row (success / refunded) is never downgraded by a later, older event
async function upsertPayment(q, o, s, status, amountPaise, source) {
  if (!s.txnId) return
  const raw = { status: s.status, status_id: s.statusId, amount: s.amount ?? null, currency: s.currency, txn_id: s.txnId, txn_uuid: s.txnUuid, source }
  await q(
    `insert into payments (order_id, provider, provider_order_id, provider_txn_id, amount_paise, status, method, raw)
     values ($1, 'juspay', $2, $3, $4, $5, $6, $7::jsonb)
     on conflict (provider, provider_txn_id) where provider_txn_id is not null do update
       set status = case when payments.status in ('success', 'refunded', 'partially_refunded') and excluded.status not in ('refunded', 'partially_refunded')
                         then payments.status else excluded.status end,
           amount_paise = excluded.amount_paise, method = coalesce(excluded.method, payments.method), raw = excluded.raw`,
    [o.id, o.order_no, s.txnId, Math.max(0, amountPaise || 0), status, s.method, JSON.stringify(raw)])
}

/**
 * Applies a status fetched from the Order Status API (one transaction, order row locked).
 * Returns { outcome, payment: 'success'|'failed'|'pending', notificationIds }.
 */
export async function applyStatus(orderNo, s, source) {
  return tx(async (q) => {
    const o = (await q(`select * from orders where order_no = $1 for update`, [orderNo])).rows[0]
    if (!o) throw notFound('Order not found')
    const amountPaise = Math.round(Number(s.amount) * 100)
    const none = { notificationIds: [] }

    if (STATUS.success.has(s.status)) {
      if (!Number.isFinite(amountPaise) || amountPaise !== Number(o.total_paise) || s.currency !== 'INR') {
        // money was taken but not for this total: keep the order unpaid and leave it to the shop (refund or adjust)
        await upsertPayment(q, o, s, 'pending', amountPaise, source)
        logger.warn({ orderNo: o.order_no, expected: Number(o.total_paise), got: Number.isFinite(amountPaise) ? amountPaise : null }, 'juspay amount mismatch')
        return { outcome: 'amount_mismatch', payment: 'pending', ...none }
      }
      await upsertPayment(q, o, s, 'success', amountPaise, source)
      if (o.payment_status === 'paid') return { outcome: 'already_paid', payment: 'success', ...none }
      if (o.status === 'pending_payment') {
        const r = await changeStatus(q, o.id, 'confirmed', { paymentStatus: 'paid', note: 'Payment received (Juspay)' })
        return { outcome: 'confirmed', payment: 'success', notificationIds: r.notificationIds, statusMail: r.statusMail }
      }
      // paid after the order was cancelled or confirmed by hand: record it, never move the status here (the shop refunds)
      await q(`update orders set payment_status = 'paid' where id = $1`, [o.id])
      return { outcome: 'paid_without_status_change', payment: 'success', ...none }
    }

    if (STATUS.failed.has(s.status) || STATUS.refunded.has(s.status)) {
      await upsertPayment(q, o, s, STATUS.refunded.has(s.status) ? 'refunded' : 'failed', amountPaise, source)
      if (o.payment_status === 'paid') return { outcome: 'already_paid', payment: 'success', ...none } // an older attempt; the order is paid
      if (o.payment_status === 'pending') await q(`update orders set payment_status = 'failed' where id = $1`, [o.id])
      return { outcome: STATUS.refunded.has(s.status) ? 'refunded' : 'failed', payment: 'failed', ...none }
    }

    if (o.payment_status === 'paid') return { outcome: 'already_paid', payment: 'success', ...none }
    if (STATUS.notPaid.has(s.status)) return { outcome: 'not_paid', payment: 'failed', ...none }
    await upsertPayment(q, o, s, 'pending', amountPaise, source)
    return { outcome: 'pending', payment: 'pending', ...none }
  })
}

/** Server-side confirmation used by the return URL and the webhook. 404 when the order is not ours (checked before calling Juspay). */
export async function reconcile(orderNo, source) {
  const exists = (await query(`select 1 from orders where order_no = $1`, [orderNo])).rows[0]
  if (!exists) throw notFound('Order not found')
  return applyStatus(orderNo, await fetchStatus(orderNo), source)
}

/** HTTP Basic credentials of a webhook call, compared in constant time. */
export function verifyWebhookAuth(header) {
  const { webhookUsername: u, webhookPassword: p } = config.juspay
  if (!u || !p) return false
  const m = /^Basic\s+([A-Za-z0-9+/=]{1,1024})\s*$/i.exec(String(header || ''))
  if (!m) return false
  const digest = (b) => crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(digest(Buffer.from(m[1], 'base64')), digest(Buffer.from(`${u}:${p}`, 'utf8')))
}

/** Order id of a webhook event ({ event_name, content: { order: { order_id, ... } } }); null for events without one. */
export function webhookOrderId(body) {
  const id = body?.content?.order?.order_id ?? body?.order_id
  return typeof id === 'string' ? id.trim().toUpperCase() : null
}
