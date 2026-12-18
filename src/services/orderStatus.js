// The only place an order's status changes. Handles the transition map, stock effects, coupon release,
// history rows and WhatsApp notification rows (all inside the caller's transaction).
import { TRANSITIONS, NOTIFY_ON_STATUS } from '../lib/constants.js'
import { conflict, notFound } from '../lib/errors.js'
import { convertToSale, release, returnSold, stockLinesForOrder } from './inventory.js'
import { assignInvoiceNumber } from './invoices.js'
import { enqueue } from './whatsapp.js'

export async function changeStatus(q, orderId, to, { adminId = null, note = null, paymentStatus = null } = {}) {
  const o = (await q(`select * from orders where id = $1 for update`, [orderId])).rows[0]
  if (!o) throw notFound('Order not found')
  if (!(TRANSITIONS[o.status] || []).includes(to)) {
    throw conflict(`Cannot move an order from "${o.status}" to "${to}"`, { from: o.status, to, allowed: TRANSITIONS[o.status] || [] }, 'INVALID_TRANSITION')
  }
  const lines = await stockLinesForOrder(q, o.id)
  const ctx = { orderId: o.id, adminId }

  if (o.status === 'pending_payment' && to === 'confirmed') await convertToSale(q, lines, { ...ctx, note: 'order confirmed' })
  if (to === 'cancelled') {
    if (o.status === 'pending_payment') await release(q, lines, { ...ctx, note: 'order cancelled before payment' })
    else await returnSold(q, lines, { ...ctx, note: 'order cancelled after confirmation' })
    const red = await q(`delete from coupon_redemptions where order_id = $1 returning coupon_id`, [o.id])
    if (red.rows.length) await q(`update coupons set used_count = greatest(used_count - 1, 0) where id = any($1::uuid[])`, [red.rows.map((r) => r.coupon_id)])
  }

  const ps = to === 'refunded' ? 'refunded' : paymentStatus
  const upd = await q(
    `update orders set status = $2, payment_status = coalesce($3, payment_status),
       confirmed_at = case when $2 = 'confirmed' then now() else confirmed_at end,
       delivered_at = case when $2 = 'delivered' then now() else delivered_at end,
       cancelled_at = case when $2 = 'cancelled' then now() else cancelled_at end
     where id = $1 returning *`, [o.id, to, ps])
  await q(`insert into order_status_history (order_id, from_status, to_status, note, admin_id) values ($1, $2, $3, $4, $5)`, [o.id, o.status, to, note, adminId])
  // GST invoice number: once, the first time the order is confirmed, in this same transaction (gapless per financial year)
  if (to === 'confirmed' && !o.invoice_no) upd.rows[0].invoice_no = await assignInvoiceNumber(q, o.id)

  const notificationIds = []
  const template = NOTIFY_ON_STATUS[to]
  // A customer who switched WhatsApp updates off (customers.whatsapp_opt_in = false) gets no message; the status change itself still happens.
  const optedOut = template && o.customer_id
    ? (await q(`select whatsapp_opt_in from customers where id = $1`, [o.customer_id])).rows[0]?.whatsapp_opt_in === false
    : false
  if (template && !optedOut) {
    notificationIds.push(await enqueue(q, {
      orderId: o.id, template, phone: o.phone,
      payload: { orderNo: o.order_no, customerName: o.customer_name, totalPaise: Number(o.total_paise), deliveryDate: o.delivery_date ? String(o.delivery_date).slice(0, 10) : null },
    }))
  }
  // the caller e-mails the customer once its transaction has committed (mailer.notifyOrderStatus)
  return { order: upd.rows[0], from: o.status, notificationIds, statusMail: { orderNo: o.order_no, to } }
}
