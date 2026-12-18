// WhatsApp notifications. Rows are always written to `notifications` (status "queued"); they are only sent through
// Twilio when TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM exist. No secret is ever logged.
// Outside the 24h session window WhatsApp only delivers pre-approved templates: with TWILIO_ORDER_CONTENT_SID / TWILIO_OTP_CONTENT_SID
// set, messages go out as Twilio Content Templates (ContentSid + ContentVariables; texts to submit are in README). Without them the
// free-form text below is sent (fine for the Twilio sandbox and replies inside a 24h session).
import crypto from 'node:crypto'
import { config } from '../config.js'
import { query } from '../db/index.js'
import { logger } from '../lib/logger.js'
import { rupees } from '../lib/money.js'

export const isConfigured = () => !!(config.twilio.sid && config.twilio.token && config.twilio.from)

const inr = (p) => '₹' + Math.round(rupees(p)).toLocaleString('en-IN')

export function messageFor(template, p) {
  const name = p.customerName ? ` ${p.customerName.split(' ')[0]}` : ''
  switch (template) {
    case 'order_confirmed': return `Hi${name}, your Videm's Gallery order ${p.orderNo} is confirmed. Total ${inr(p.totalPaise)}. We will WhatsApp you when it is out for delivery.`
    case 'out_for_delivery': return `Hi${name}, your order ${p.orderNo} is out for delivery${p.deliveryDate ? ` (${p.deliveryDate})` : ''}. Our team will call you before arriving.`
    case 'delivered': return `Hi${name}, your order ${p.orderNo} has been delivered. Thank you for choosing Videm's Gallery.`
    case 'cancelled': return `Hi${name}, your order ${p.orderNo} has been cancelled. If you paid, our team will contact you about the refund.`
    default: return `Update on your order ${p.orderNo}.`
  }
}

// Variables of the order-update Content Template:
//   "Hello {{1}}, your Videm's Gallery order {{2}} {{3}}. Reply to this message if you have any questions."
export function templateVariables(template, p) {
  const first = String(p.customerName || '').trim().split(/\s+/)[0] || 'there'
  const status = {
    order_confirmed: `is confirmed (total ${inr(p.totalPaise)}). We will message you when it is out for delivery`,
    out_for_delivery: `is out for delivery${p.deliveryDate ? ` (${p.deliveryDate})` : ''}. Our team will call you before arriving`,
    delivered: 'has been delivered. Thank you for choosing us',
    cancelled: 'has been cancelled. If you paid, our team will contact you about the refund',
  }[template] || 'has an update'
  return { 1: first.slice(0, 40), 2: String(p.orderNo || ''), 3: status }
}

const from = () => (config.twilio.from.startsWith('whatsapp:') ? config.twilio.from : `whatsapp:${config.twilio.from}`)
// One Messages API call. Returns { ok, status, json }; network errors propagate.
async function post(params) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilio.sid)}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${config.twilio.sid}:${config.twilio.token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(10_000),
  })
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) }
}

export async function enqueue(q, { orderId, template, phone, payload }) {
  const { rows } = await q(
    `insert into notifications (order_id, channel, template, to_phone, status, payload) values ($1, 'whatsapp', $2, $3, 'queued', $4::jsonb) returning id`,
    [orderId, template, phone, JSON.stringify(payload || {})])
  return rows[0].id
}

export async function send(id) {
  if (!isConfigured()) return { id, status: 'queued' }
  const { rows } = await query(`select * from notifications where id = $1 and status = 'queued'`, [id])
  const n = rows[0]
  if (!n) return { id, status: 'skipped' }
  const params = { To: `whatsapp:+91${n.to_phone}`, From: from() }
  if (config.twilio.orderContentSid) {
    params.ContentSid = config.twilio.orderContentSid
    params.ContentVariables = JSON.stringify(templateVariables(n.template, n.payload || {}))
  } else params.Body = messageFor(n.template, n.payload || {})
  if (config.twilio.webhookUrl) params.StatusCallback = config.twilio.webhookUrl
  try {
    const { ok, status, json: j } = await post(params)
    if (ok) {
      await query(`update notifications set status = 'sent', provider_sid = $2, error = null, attempts = attempts + 1 where id = $1`, [id, j.sid || null])
      return { id, status: 'sent' }
    }
    await query(`update notifications set status = 'failed', error = $2, attempts = attempts + 1 where id = $1`, [id, `twilio ${status}: ${String(j.message || j.code || 'error').slice(0, 300)}`])
    return { id, status: 'failed' }
  } catch (e) {
    await query(`update notifications set status = 'failed', error = $2, attempts = attempts + 1 where id = $1`, [id, `network: ${String(e.message).slice(0, 200)}`])
    return { id, status: 'failed' }
  }
}

// Fire-and-forget after the DB transaction has committed. Never throws.
export function flush(ids = []) {
  if (!isConfigured() || !ids.length) return
  Promise.allSettled(ids.map(send)).then((r) => {
    const failed = r.filter((x) => x.status === 'rejected').length
    if (failed) logger.warn({ failed }, 'whatsapp flush errors')
  })
}

const TWILIO_STATUS = { queued: 'queued', accepted: 'queued', sending: 'sent', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed', undelivered: 'failed' }

export function verifyTwilioSignature(url, params, signature) {
  if (!config.twilio.token || !signature) return false
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('')
  const expected = crypto.createHmac('sha1', config.twilio.token).update(data).digest('base64')
  const a = Buffer.from(expected)
  const b = Buffer.from(String(signature))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export async function applyTwilioStatus({ MessageSid, MessageStatus, ErrorCode }) {
  const status = TWILIO_STATUS[MessageStatus]
  if (!MessageSid || !status) return 0
  const r = await query(
    `update notifications set status = $2, error = $3 where provider_sid = $1 returning id`,
    [MessageSid, status, status === 'failed' ? `twilio error ${String(ErrorCode || 'unknown').slice(0, 20)}` : null])
  return r.rowCount
}

// One free-form WhatsApp text. Returns true when Twilio accepted it. The body is never logged or stored.
export async function sendText(toPhone, text) {
  if (!isConfigured()) return false
  try {
    return (await post({ To: `whatsapp:+91${toPhone}`, From: from(), Body: text })).ok
  } catch {
    return false
  }
}

// Verification code. With TWILIO_OTP_CONTENT_SID: the approved WhatsApp "authentication" template, variable {{1}} = the code
// (Meta's fixed text plus a copy-code button). Otherwise free-form text. The code is never logged or stored here.
export async function sendOtp(toPhone, code, ttlMinutes) {
  if (!isConfigured()) return false
  if (!config.twilio.otpContentSid) {
    return sendText(toPhone, `${code} is your Videm's Gallery verification code. It expires in ${ttlMinutes} minutes. Do not share it with anyone.`)
  }
  try {
    return (await post({ To: `whatsapp:+91${toPhone}`, From: from(), ContentSid: config.twilio.otpContentSid, ContentVariables: JSON.stringify({ 1: String(code) }) })).ok
  } catch {
    return false
  }
}
