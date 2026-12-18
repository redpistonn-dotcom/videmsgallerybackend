import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { ORDER_STATUSES, PAYMENT_STATUSES, TRANSITIONS } from '../../lib/constants.js'
import { notFound } from '../../lib/errors.js'
import { rupees } from '../../lib/money.js'
import { like } from '../../lib/sql.js'
import { dateOnly, pagination, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { notifyOrderStatus } from '../../services/mailer.js'
import { changeStatus } from '../../services/orderStatus.js'
import { ORDER_NO_RE } from '../../services/orders.js'
import * as whatsapp from '../../services/whatsapp.js'

export const ordersAdminRouter = Router()

const toListRow = (o) => ({
  id: o.id, orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, customerName: o.customer_name, phone: o.phone, city: o.city, pincode: o.pincode,
  total: rupees(o.total_paise), shippingToBeConfirmed: o.shipping_paise === null, itemCount: o.item_count, placedAt: o.placed_at, deliveryDate: o.delivery_date,
})

ordersAdminRouter.get('/', validate({ query: z.object({
  status: z.enum(ORDER_STATUSES).optional(), payment: z.enum(PAYMENT_STATUSES).optional(), from: dateOnly.optional(), to: dateOnly.optional(),
  phone: z.string().regex(/^\d{4,10}$/).optional(), q: z.string().trim().max(100).optional(), page: pagination.page, limit: pagination.limit,
}) }), async (req, res) => {
  const f = req.validQuery
  const where = ['true']
  const params = []
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)) }
  if (f.status) add('o.status = ?', f.status)
  if (f.payment) add('o.payment_status = ?', f.payment)
  if (f.from) add(`o.placed_at >= (?::date)::timestamp at time zone 'Asia/Kolkata'`, f.from)
  if (f.to) add(`o.placed_at < ((?::date) + 1)::timestamp at time zone 'Asia/Kolkata'`, f.to)
  if (f.phone) add('o.phone like ?', `%${f.phone}`)
  if (f.q) add(`(o.order_no ilike ? or o.customer_name ilike ? or o.phone like ?)`, like(f.q))
  const w = where.join(' and ')
  const total = (await query(`select count(*)::int n from orders o where ${w}`, params)).rows[0].n
  const { rows } = await query(
    `select o.*, (select coalesce(sum(qty), 0)::int from order_items i where i.order_id = o.id) as item_count from orders o where ${w} order by o.placed_at desc limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
  res.json({ items: rows.map(toListRow), page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) })
})

async function resolveId(q, idOrNo) {
  if (ORDER_NO_RE.test(idOrNo.toUpperCase())) return (await q(`select id from orders where order_no = $1`, [idOrNo.toUpperCase()])).rows[0]?.id
  return idOrNo
}

async function detail(q, id) {
  const o = (await q(`select * from orders where id = $1`, [id])).rows[0]
  if (!o) throw notFound('Order not found')
  const [items, hist, pays, notes] = await Promise.all([
    q(`select * from order_items where order_id = $1 order by name`, [id]),
    q(`select h.*, a.name as admin_name from order_status_history h left join admin_users a on a.id = h.admin_id where h.order_id = $1 order by h.created_at, h.id`, [id]),
    q(`select id, provider, provider_txn_id, amount_paise, status, method, created_at from payments where order_id = $1 order by created_at`, [id]),
    q(`select id, template, channel, status, provider_sid, error, attempts, created_at from notifications where order_id = $1 order by created_at`, [id]),
  ])
  return {
    id: o.id, orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, allowedNext: TRANSITIONS[o.status] || [],
    customer: { name: o.customer_name, phone: o.phone, email: o.email },
    address: {
      line1: o.address_line1, line2: o.address_line2, landmark: o.landmark,
      city: o.city, state: o.state, pincode: o.pincode,
      location: o.delivery_latitude == null ? null : { latitude: Number(o.delivery_latitude), longitude: Number(o.delivery_longitude) },
    },
    zone: o.zone_type, notes: o.notes, deliveryDate: o.delivery_date, deliveryNote: o.delivery_note, visitorId: o.visitor_id,
    totals: { subtotal: rupees(o.subtotal_paise), discount: rupees(o.discount_paise), coupon: o.coupon_code, shipping: rupees(o.shipping_paise), shippingToBeConfirmed: o.shipping_paise === null, total: rupees(o.total_paise) },
    placedAt: o.placed_at, confirmedAt: o.confirmed_at, deliveredAt: o.delivered_at, cancelledAt: o.cancelled_at,
    items: items.rows.map((i) => ({ id: i.id, type: i.item_type, productId: i.product_id, comboId: i.combo_id, name: i.name, meta: i.meta, finish: i.finish, qty: i.qty, unitPrice: rupees(i.unit_price_paise), lineTotal: rupees(i.line_total_paise), config: i.config ? i.config.map((c) => ({ ...c, unitPrice: rupees(c.unitPaise), delta: rupees(c.deltaPaise), unitPaise: undefined, deltaPaise: undefined })) : null })),
    history: hist.rows.map((h) => ({ from: h.from_status, to: h.to_status, note: h.note, by: h.admin_name, at: h.created_at })),
    payments: pays.rows.map((p) => ({ id: p.id, provider: p.provider, txnId: p.provider_txn_id, amount: rupees(p.amount_paise), status: p.status, method: p.method, at: p.created_at })),
    notifications: notes.rows.map((n) => ({ id: n.id, template: n.template, channel: n.channel, status: n.status, providerSid: n.provider_sid, error: n.error, attempts: n.attempts, at: n.created_at })),
  }
}

const idParam = z.object({ id: z.string().trim().max(40).refine((v) => ORDER_NO_RE.test(v.toUpperCase()) || uuid.safeParse(v).success, 'Expected an order id or order number') })

ordersAdminRouter.get('/:id', validate({ params: idParam }), async (req, res) => {
  const id = await resolveId(query, req.params.id)
  if (!id) throw notFound('Order not found')
  res.json(await detail(query, id))
})

ordersAdminRouter.patch('/:id/status', validate({ params: idParam, body: z.object({ status: z.enum(ORDER_STATUSES), note: z.string().trim().max(300).optional() }) }), async (req, res) => {
  let ids = []
  let statusMail = null
  const out = await tx(async (q) => {
    const id = await resolveId(q, req.params.id)
    if (!id) throw notFound('Order not found')
    const r = await changeStatus(q, id, req.body.status, { adminId: req.admin.id, note: req.body.note || null })
    ids = r.notificationIds
    statusMail = r.statusMail
    await audit(q, req, 'order.status', 'order', id, { from: r.from, to: req.body.status, note: req.body.note })
    return detail(q, id)
  })
  whatsapp.flush(ids)
  notifyOrderStatus(statusMail)
  res.json(out)
})

ordersAdminRouter.patch('/:id/delivery', validate({ params: idParam, body: z.object({ deliveryDate: dateOnly.nullable().optional(), deliveryNote: z.string().trim().max(500).nullable().optional() }).refine((b) => b.deliveryDate !== undefined || b.deliveryNote !== undefined, 'Nothing to update') }), async (req, res) => {
  const out = await tx(async (q) => {
    const id = await resolveId(q, req.params.id)
    if (!id) throw notFound('Order not found')
    const b = req.body
    const r = await q(
      `update orders set delivery_date = case when $2::boolean then $3::date else delivery_date end, delivery_note = case when $4::boolean then $5 else delivery_note end where id = $1 returning id`,
      [id, b.deliveryDate !== undefined, b.deliveryDate ?? null, b.deliveryNote !== undefined, b.deliveryNote ?? null])
    if (!r.rows[0]) throw notFound('Order not found')
    await audit(q, req, 'order.delivery', 'order', id, b)
    return detail(q, id)
  })
  res.json(out)
})
