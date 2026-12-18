// E-mail over SMTP (nodemailer): password reset, order confirmation to the customer, new-order alert to the shop.
// Configured when SMTP_HOST and MAIL_FROM are set (plus SMTP_USER / SMTP_PASS when the server needs a login): Gmail app
// password, Zoho, Brevo, SES SMTP all work. Every message is recorded in `notifications` (channel 'email') WITHOUT the address:
// the recipient is derived when sending (the order's e-mail, ORDER_ALERT_EMAIL). Addresses, links, tokens and bodies are
// never logged; a failure is stored as an SMTP error code only (server replies can quote the address).
import nodemailer from 'nodemailer'
import { config } from '../config.js'
import { query } from '../db/index.js'
import { logger } from '../lib/logger.js'
import { setSenders } from './senders.js'
import { publicStore } from './settings.js'

export const isConfigured = () => !!(config.mail.host && config.mail.from && (!config.mail.user || config.mail.pass))

let transport = null
/** Tests inject a fake ({ sendMail(msg) -> { messageId } }); null goes back to SMTP. */
export function setTransport(t) { transport = t }
function smtp() {
  if (!transport) {
    const { host, port, secure, user, pass } = config.mail
    transport = nodemailer.createTransport({
      host, port, secure, auth: user ? { user, pass } : undefined,
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    })
  }
  return transport
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
const inr = (paise) => '₹' + (Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
const oneLine = (s, n = 120) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n) // subjects / headers: no line breaks

async function storeName() {
  try {
    const row = (await query(`select value from settings where key = 'store'`)).rows[0]
    return publicStore(row?.value).name || "Videm's Gallery"
  } catch {
    return "Videm's Gallery"
  }
}

// Branded, table-based HTML (renders in Gmail / Outlook), inline styles only. Every dynamic value is escaped by the caller.
function layout(store, { heading, bodyHtml, button }) {
  const btn = button
    ? `<tr><td style="padding:8px 0 24px"><a href="${esc(button.href)}" style="display:inline-block;background:#6b1f2a;color:#fffaf2;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:600">${esc(button.label)}</a></td></tr>`
    : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(heading)}</title></head>
<body style="margin:0;background:#f7f2ea;font-family:Arial,Helvetica,sans-serif;color:#2b2b2b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f2ea;padding:24px 0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffdf9;border:1px solid #eadfcd;border-radius:8px">
<tr><td style="background:#6b1f2a;color:#f3e3c3;padding:16px 24px;font-size:18px;font-weight:700;border-radius:8px 8px 0 0">${esc(store)}</td></tr>
<tr><td style="padding:24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="font-size:20px;font-weight:700;padding-bottom:12px">${esc(heading)}</td></tr>
<tr><td style="font-size:15px;line-height:1.5;padding-bottom:16px">${bodyHtml}</td></tr>
${btn}</table></td></tr>
<tr><td style="padding:16px 24px;font-size:12px;color:#7a6f62;border-top:1px solid #eadfcd">${esc(store)} · This is an automated message.</td></tr>
</table></td></tr></table></body></html>`
}

async function record(template, orderId) {
  const r = await query(
    `insert into notifications (order_id, channel, template, to_phone, status, payload) values ($1, 'email', $2, null, 'queued', '{}'::jsonb) returning id`,
    [orderId || null, template])
  return r.rows[0].id
}

// Sends one message and records the outcome. Never throws; returns 'sent' | 'failed'.
async function deliver({ template, orderId = null, to, subject, html, text }) {
  let id = null
  try {
    id = await record(template, orderId)
    const info = await smtp().sendMail({
      from: config.mail.from, ...(config.mail.replyTo ? { replyTo: config.mail.replyTo } : {}),
      to, subject: oneLine(subject, 200), html, text,
    })
    await query(`update notifications set status = 'sent', provider_sid = $2, error = null, attempts = attempts + 1 where id = $1`, [id, String(info?.messageId || '').slice(0, 200) || null])
    return 'sent'
  } catch (e) {
    const code = [e?.code, e?.responseCode].filter(Boolean).join(' ').slice(0, 60) || 'error'
    logger.warn({ template, code }, 'e-mail delivery failed')
    if (id) await query(`update notifications set status = 'failed', error = $2, attempts = attempts + 1 where id = $1`, [id, `smtp ${code}`]).catch(() => {})
    return 'failed'
  }
}

// ---------- password reset ----------
export async function sendPasswordReset({ email, code, expiresMinutes }) {
  const store = await storeName()
  const heading = 'Your password reset code'
  const bodyHtml = `Use this code to choose a new password for your ${esc(store)} account. It works once and expires in ${esc(expiresMinutes)} minutes.<br><br><span style="display:inline-block;font-size:32px;font-weight:700;letter-spacing:.35em;padding:8px 0">${esc(code)}</span><br><br>If you did not ask for this, ignore this e-mail: your password stays the same. Never share this code with anyone.`
  const status = await deliver({
    template: 'password_reset', to: email, subject: `${code} is your ${store} password reset code`,
    html: layout(store, { heading, bodyHtml }),
    text: `${heading}\n\nYour code: ${code}\nIt works once and expires in ${expiresMinutes} minutes.\n\nIf you did not ask for this, ignore this e-mail. Never share this code with anyone.\n\n${store}`,
  })
  if (status !== 'sent') throw Object.assign(new Error('password reset e-mail failed'), { code: 'DELIVERY_FAILED' })
}

// ---------- sign-up code ----------
export async function sendSignupCode({ email, code, ttlMinutes }) {
  const store = await storeName()
  const heading = 'Your verification code'
  // the code is the only thing in the body worth reading: big, spaced, selectable
  const bodyHtml = `Use this code to finish creating your ${esc(store)} account. It works once and expires in ${esc(ttlMinutes)} minutes.<br><br>`
    + `<span style="display:inline-block;font-size:32px;font-weight:700;letter-spacing:8px;color:#6b1f2a;background:#f7f2ea;border:1px solid #eadfcd;border-radius:6px;padding:10px 18px">${esc(code)}</span>`
    + `<br><br>If you did not try to create an account, ignore this e-mail. Nobody can sign in without this code.`
  const status = await deliver({
    template: 'signup_code', to: email, subject: `${code} is your ${store} verification code`,
    html: layout(store, { heading, bodyHtml }),
    text: `${heading}\n\nYour code: ${code}\nIt works once and expires in ${ttlMinutes} minutes.\n\nIf you did not try to create an account, ignore this e-mail.\n\n${store}`,
  })
  if (status !== 'sent') throw Object.assign(new Error('sign-up code e-mail failed'), { code: 'DELIVERY_FAILED' })
}

// Sent instead of a code when the address already has an account: the page answers the same either way (no account lookup).
export async function sendAccountExists({ email }) {
  const store = await storeName()
  const heading = 'You already have an account'
  const link = `${config.storefrontUrl}/login`
  const bodyHtml = `Someone, hopefully you, tried to create a ${esc(store)} account with this e-mail address, but it already has one.<br><br>Sign in with Google or with your password. If you forgot the password, you can reset it from the sign-in page.`
  await deliver({
    template: 'signup_exists', to: email, subject: `${heading} - ${store}`,
    html: layout(store, { heading, bodyHtml, button: { href: link, label: 'Go to sign in' } }),
    text: `${heading}\n\nSomeone tried to create an account with this e-mail address, but it already has one.\nSign in: ${link}\n\n${store}`,
  })
}

/** Called once at boot: reset links and sign-up codes go out by e-mail when SMTP is configured (otherwise they stay 501 NOT_CONFIGURED). */
export function registerMailSenders() {
  if (!isConfigured()) return
  setSenders({
    passwordReset: { configured: () => isConfigured(), send: (m) => sendPasswordReset(m) },
    emailOtp: { configured: () => isConfigured(), send: (m) => sendSignupCode(m), notice: (m) => sendAccountExists(m) },
  })
}

// ---------- order placed (customer) + new-order alert (shop) ----------
async function loadOrder(orderNo) {
  const o = (await query(
    `select id, order_no, customer_name, phone, email, city, state, pincode, delivery_date, subtotal_paise, discount_paise, coupon_code, shipping_paise, total_paise, zone_type
       from orders where order_no = $1`, [orderNo])).rows[0]
  if (!o) return null
  const items = (await query(`select name, finish, qty, line_total_paise from order_items where order_id = $1 order by name, id`, [o.id])).rows
  return { ...o, items }
}

function itemsTable(o) {
  const rows = o.items.map((i) => `<tr><td style="padding:4px 0">${esc(i.name)}${i.finish ? ` <span style="color:#7a6f62">(${esc(i.finish)})</span>` : ''} × ${esc(i.qty)}</td><td align="right" style="padding:4px 0">${esc(inr(i.line_total_paise))}</td></tr>`).join('')
  const line = (label, v, bold) => `<tr><td style="padding:4px 0${bold ? ';font-weight:700' : ''}">${esc(label)}</td><td align="right" style="padding:4px 0${bold ? ';font-weight:700' : ''}">${esc(v)}</td></tr>`
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-top:1px solid #eadfcd;margin-top:8px">${rows}
${line('Subtotal', inr(o.subtotal_paise))}${Number(o.discount_paise) ? line(`Discount${o.coupon_code ? ` (${o.coupon_code})` : ''}`, `- ${inr(o.discount_paise)}`) : ''}
${line('Delivery', Number(o.shipping_paise) ? inr(o.shipping_paise) : 'Free / to be confirmed')}${line('Total', inr(o.total_paise), true)}</table>`
}
const itemsText = (o) => o.items.map((i) => `- ${i.name}${i.finish ? ` (${i.finish})` : ''} x ${i.qty}: ${inr(i.line_total_paise)}`).join('\n')

export async function sendOrderPlaced(o, store) {
  if (!o.email) return null
  const first = String(o.customer_name || '').split(' ')[0]
  const heading = `Thank you${first ? `, ${first}` : ''}! We have received your order`
  const link = `${config.storefrontUrl}/order/${encodeURIComponent(o.order_no)}`
  const bodyHtml = `Order <strong>${esc(o.order_no)}</strong>. We will confirm it once payment is received and keep you updated on WhatsApp.${itemsTable(o)}`
  return deliver({
    template: 'order_placed', orderId: o.id, to: o.email, subject: `Order ${o.order_no} received - ${store}`,
    html: layout(store, { heading, bodyHtml, button: { href: link, label: 'View your order' } }),
    text: `${heading}\n\nOrder ${o.order_no}\n${itemsText(o)}\nTotal: ${inr(o.total_paise)}\n\nView your order: ${link}\n\n${store}`,
  })
}

export async function sendOrderAlert(o, store) {
  const to = String(config.mail.alertTo || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (!to.length) return null
  const link = `${config.apiBaseUrl}/admin/orders/${encodeURIComponent(o.order_no)}`
  const who = `${o.customer_name} · ${o.phone} · ${o.city}, ${o.state} ${o.pincode}`
  return deliver({
    template: 'order_alert', orderId: o.id, to, subject: `New order ${o.order_no} - ${inr(o.total_paise)}`,
    html: layout(store, { heading: `New order ${o.order_no}`, bodyHtml: `${esc(who)}${itemsTable(o)}`, button: { href: link, label: 'Open in admin' } }),
    text: `New order ${o.order_no}\n${who}\n${itemsText(o)}\nTotal: ${inr(o.total_paise)}\n\n${link}`,
  })
}

// ---------- order status updates (customer) ----------
// One e-mail per status change, sent after the change has committed. Transactional (no marketing consent needed).
const STATUS_MAIL = {
  confirmed: { heading: 'Your order is confirmed', line: 'Payment is received and your order is confirmed. We will keep you updated at every step.', itemsShown: true },
  processing: { heading: 'We are preparing your order', line: 'Our team has started preparing your order.' },
  packed: { heading: 'Your order is packed', line: 'Your order is packed and waiting for dispatch.' },
  out_for_delivery: { heading: 'Your order is out for delivery', line: 'Your order is on its way. Our team will call you before arriving, so please keep your phone nearby.' },
  delivered: { heading: 'Your order has been delivered', line: 'Your order has been delivered. We hope you love it. Thank you for choosing us.' },
  cancelled: { heading: 'Your order has been cancelled', line: 'Your order has been cancelled. If you already paid, our team will contact you about the refund.' },
  refunded: { heading: 'Your order has been refunded', line: 'Your refund has been recorded. It can take a few working days to show in your account.' },
}

export async function sendOrderStatus(o, status, store) {
  const m = STATUS_MAIL[status]
  if (!m || !o.email) return null
  const first = String(o.customer_name || '').split(' ')[0]
  const when = status === 'out_for_delivery' && o.delivery_date ? ` Expected delivery: ${String(o.delivery_date).slice(0, 10)}.` : ''
  const link = `${config.storefrontUrl}/order/${encodeURIComponent(o.order_no)}`
  const bodyHtml = `${first ? `Hi ${esc(first)}, ` : ''}order <strong>${esc(o.order_no)}</strong>: ${esc(m.line)}${esc(when)}${m.itemsShown ? itemsTable(o) : ''}`
  return deliver({
    template: `status_${status}`, orderId: o.id, to: o.email, subject: `Order ${o.order_no}: ${m.heading.toLowerCase()} - ${store}`,
    html: layout(store, { heading: m.heading, bodyHtml, button: { href: link, label: 'View your order' } }),
    text: `${m.heading}\n\nOrder ${o.order_no}: ${m.line}${when}\n\nView your order: ${link}\n\n${store}`,
  })
}

// ---------- abandoned-cart promotion (admin-triggered, marketing: only to customers who opted in) ----------
const para = (t) => esc(t).replace(/\r?\n/g, '<br>')

export async function sendCartPromo({ email, name, subject, message, lines, couponCode, store }) {
  const first = String(name || '').trim().split(/\s+/)[0]
  const text = String(message).replaceAll('{{name}}', first || 'there')
  const link = `${config.storefrontUrl}/cart`
  const account = `${config.storefrontUrl}/account`
  const list = lines.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-top:1px solid #eadfcd;margin:16px 0 8px">${lines.map((l) => `<tr><td style="padding:6px 0">${esc(l.name)}${l.finish ? ` <span style="color:#7a6f62">(${esc(l.finish)})</span>` : ''} × ${esc(l.qty)}</td></tr>`).join('')}</table>`
    : ''
  const coupon = couponCode
    ? `<div style="margin:16px 0;padding:14px 16px;border:1px dashed #b8862f;border-radius:8px;background:#fbf0d9;text-align:center">Use code <strong style="font-size:18px;letter-spacing:.08em">${esc(couponCode)}</strong> at checkout</div>`
    : ''
  const bodyHtml = `${para(text)}${list}${coupon}<span style="font-size:12px;color:#7a6f62">You are receiving this because you chose to hear about offers. You can switch this off any time in My account, under Messages &amp; privacy: <a href="${esc(account)}" style="color:#6b1f2a">${esc(account)}</a></span>`
  const status = await deliver({
    template: 'cart_promo', to: email, subject, html: layout(store, { heading: subject, bodyHtml, button: { href: link, label: 'Return to your cart' } }),
    text: `${text}\n\n${lines.map((l) => `- ${l.name}${l.finish ? ` (${l.finish})` : ''} x ${l.qty}`).join('\n')}${couponCode ? `\n\nUse code ${couponCode} at checkout.` : ''}\n\nReturn to your cart: ${link}\n\nYou are receiving this because you chose to hear about offers. Switch it off in My account > Messages & privacy: ${account}\n\n${store}`,
  })
  return status
}

export { storeName }

/** After the status change has committed. `change` is changeStatus()'s `statusMail` ({ orderNo, to }). Fire-and-forget: never throws. */
export function notifyOrderStatus(change) {
  if (!isConfigured() || !change?.orderNo || !STATUS_MAIL[change.to]) return Promise.resolve()
  return (async () => {
    const o = await loadOrder(change.orderNo)
    if (!o) return
    await sendOrderStatus(o, change.to, await storeName())
  })().catch((e) => logger.warn({ code: e?.code }, 'order status e-mail failed'))
}

/** After the order has committed. Fire-and-forget: never throws, never delays the order response. */
export function notifyOrderPlaced(orderNo) {
  if (!isConfigured() || !orderNo) return Promise.resolve()
  return (async () => {
    const o = await loadOrder(orderNo)
    if (!o) return
    const store = await storeName()
    await Promise.allSettled([sendOrderPlaced(o, store), sendOrderAlert(o, store)])
  })().catch((e) => logger.warn({ code: e?.code }, 'order e-mails failed'))
}
