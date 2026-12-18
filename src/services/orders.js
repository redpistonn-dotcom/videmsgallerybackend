// Order creation (one transaction) and the customer-facing order lookup.
import crypto from 'node:crypto'
import { tx, query } from '../db/index.js'
import { TZ } from '../lib/constants.js'
import { AppError, notFound, unprocessable } from '../lib/errors.js'
import { rupees } from '../lib/money.js'
import { reserve } from './inventory.js'
import { buildQuote, publicLine } from './pricing.js'

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function orderNoCandidate(now = new Date()) {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).replace(/-/g, '')
  let s = ''
  for (let i = 0; i < 4; i++) s += ALPHABET[crypto.randomInt(ALPHABET.length)]
  return `VG-${ymd}-${s}`
}

// Fills the contact and address of a signed-in customer's order from the profile / saved addresses when the request omits them.
async function resolveAccountInput(q, accountId, input) {
  const c = (await q(`select name, phone, email from customers where id = $1`, [accountId])).rows[0]
  const customer = { name: input.customer?.name || c.name, phone: input.customer?.phone || c.phone, email: input.customer?.email || c.email || undefined }
  let address = input.address
  if (!address) {
    const a = (await q(
      input.addressId
        ? `select * from customer_addresses where id = $2 and customer_id = $1`
        : `select * from customer_addresses where customer_id = $1 and is_default`,
      input.addressId ? [accountId, input.addressId] : [accountId])).rows[0]
    if (!a) throw unprocessable(input.addressId ? 'That saved address was not found' : 'Choose a delivery address or add one to your account', [{ path: 'address', message: 'required' }], 'ADDRESS_REQUIRED')
    address = {
      line1: a.line1, line2: a.line2 || undefined, landmark: a.landmark || undefined,
      city: a.city, state: a.state, pincode: a.pincode,
      location: a.latitude == null ? null : { latitude: Number(a.latitude), longitude: Number(a.longitude) },
    }
    if (!input.customer) { customer.name = a.name; customer.phone = a.phone }
  }
  return { customer, address }
}

// input: { customer?:{name,phone,email?}, address?:{...}, addressId?, zone?, notes?, items, couponCode?, visitorId?, whatsappOptIn? }
// opts.accountId: signed-in customer. The order is linked to the account; contact and address default to the profile / saved addresses.
// Guests (no accountId) must send customer + address; they are upserted by phone as before.
// Prices, discounts, delivery and totals are recomputed here; anything priced by the client is ignored (the schema has no price fields).
export async function createOrder(input, { accountId = null } = {}) {
  const result = await tx(async (q) => {
    let customer = input.customer
    let address = input.address
    if (accountId) ({ customer, address } = await resolveAccountInput(q, accountId, input))
    else if (!customer || !address) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', [{ path: !customer ? 'customer' : 'address', message: 'Required' }])

    const quote = await buildQuote(q, { items: input.items, couponCode: input.couponCode, pincode: address.pincode, zone: input.zone }, { lock: true, strict: true, phone: customer.phone, customerId: accountId })

    const cust = accountId
      ? { rows: [{ id: accountId }] }
      : await q(
          `insert into customers (name, phone, email, whatsapp_opt_in, whatsapp_opt_in_at)
           values ($1, $2, $3, coalesce($4::boolean, true), case when $4::boolean is null then null else now() end)
           on conflict (phone) where account_status = 'guest'
           do update set name = excluded.name, email = coalesce(excluded.email, customers.email),
                         whatsapp_opt_in = coalesce($4::boolean, customers.whatsapp_opt_in),
                         whatsapp_opt_in_at = case when $4::boolean is null then customers.whatsapp_opt_in_at else now() end
           returning id`,
          [customer.name, customer.phone, customer.email || null, input.whatsappOptIn ?? null])

    let order = null
    for (let attempt = 0; attempt < 10 && !order; attempt++) {
      const r = await q(
        `insert into orders (order_no, customer_id, customer_name, phone, email, address_line1, address_line2, landmark, city, state, pincode,
                             delivery_latitude, delivery_longitude, zone_id, zone_type, notes, subtotal_paise, discount_paise, coupon_id, coupon_code, shipping_paise, total_paise, visitor_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         on conflict (order_no) do nothing returning id, order_no, placed_at`,
        [orderNoCandidate(), cust.rows[0].id, customer.name, customer.phone, customer.email || null, address.line1, address.line2 || null, address.landmark || null,
          address.city, address.state, address.pincode, address.location?.latitude ?? null, address.location?.longitude ?? null,
          quote.delivery.zoneId, quote.delivery.zone, input.notes || null,
          quote.subtotalPaise, quote.discountPaise, quote.coupon?.applied ? quote.coupon.couponId : null, quote.coupon?.applied ? quote.coupon.code : null,
          quote.delivery.chargePaise, quote.totalPaise, input.visitorId || null])
      order = r.rows[0] || null
    }
    if (!order) throw new AppError(503, 'ORDER_NUMBER_EXHAUSTED', 'Could not allocate an order number, please retry')

    for (const l of quote.lines) {
      await q(
        `insert into order_items (order_id, item_type, product_id, combo_id, name, meta, finish, qty, unit_price_paise, line_total_paise, config, variant_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)`,
        [order.id, l.type, l.productId || null, l.comboId || null, l.name, l.meta || null, l.finish || null, l.qty, l.unitPaise, l.lineTotalPaise, l.config ? JSON.stringify(l.config) : null, l.variantId || null])
    }

    const need = new Map([...quote.required].map(([id, v]) => [id, v.qty]))
    need.variants = quote.requiredVariants || new Map()
    await reserve(q, need, { orderId: order.id, note: `order ${order.order_no}` })

    await q(`insert into order_status_history (order_id, from_status, to_status, note) values ($1, null, 'pending_payment', 'Order placed')`, [order.id])

    if (quote.coupon?.applied) {
      await q(`insert into coupon_redemptions (coupon_id, order_id, phone, discount_paise, customer_id) values ($1,$2,$3,$4,$5)`, [quote.coupon.couponId, order.id, customer.phone, quote.discountPaise, accountId])
      await q(`update coupons set used_count = used_count + 1 where id = $1`, [quote.coupon.couponId])
    }

    if (input.visitorId) {
      await q(`update carts set status = 'converted', order_id = $2, customer_id = coalesce($3::uuid, customer_id) where visitor_id = $1 and status = 'active'`, [input.visitorId, order.id, accountId])
      await q(`insert into analytics_events (visitor_id, event_type, order_id, props) values ($1, 'order_placed', $2, '{}'::jsonb)`, [input.visitorId, order.id])
    }
    return { order, quote }
  })

  const { order, quote } = result
  return {
    orderNo: order.order_no,
    status: 'pending_payment',
    paymentStatus: 'pending',
    placedAt: order.placed_at,
    totals: {
      subtotal: rupees(quote.subtotalPaise),
      discount: rupees(quote.discountPaise),
      coupon: quote.coupon?.applied ? quote.coupon.code : null,
      shipping: rupees(quote.delivery.chargePaise),
      shippingToBeConfirmed: quote.delivery.toBeConfirmed,
      total: rupees(quote.totalPaise),
    },
    items: quote.lines.map(publicLine),
  }
}

export const ORDER_NO_RE = /^VG-\d{8}-[A-Z0-9]{4}$/

// phone must match, otherwise 404 (so order numbers cannot be probed).
export async function getOrderForCustomer(orderNo, phone) {
  const o = (await query(`select * from orders where order_no = $1 and phone = $2`, [orderNo.toUpperCase(), phone])).rows[0]
  if (!o) throw notFound('Order not found')
  return shapeOrder(o)
}

// A signed-in customer's own order (404 for anyone else's: the order number alone proves nothing).
export async function getOrderForAccount(orderNo, accountId) {
  const o = (await query(`select * from orders where order_no = $1 and customer_id = $2`, [orderNo.toUpperCase(), accountId])).rows[0]
  if (!o) throw notFound('Order not found')
  return shapeOrder(o)
}

export async function listOrdersForAccount(accountId, { page, limit, status }) {
  const params = [accountId]
  let where = 'o.customer_id = $1'
  if (status) { params.push(status); where += ` and o.status = $${params.length}` }
  const total = (await query(`select count(*)::int n from orders o where ${where}`, params)).rows[0].n
  const { rows } = await query(
    `select o.id, o.order_no, o.status, o.payment_status, o.placed_at, o.total_paise, o.shipping_paise, o.delivery_date,
            coalesce((select json_agg(json_build_object('name', i.name, 'qty', i.qty, 'type', i.item_type) order by i.name) from order_items i where i.order_id = o.id), '[]'::json) as items
       from orders o where ${where} order by o.placed_at desc, o.id limit ${Number(limit)} offset ${(page - 1) * limit}`, params)
  return {
    items: rows.map((o) => ({
      orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, placedAt: o.placed_at, deliveryDate: o.delivery_date ? String(o.delivery_date).slice(0, 10) : null,
      total: rupees(o.total_paise), shippingToBeConfirmed: o.shipping_paise === null,
      itemCount: o.items.reduce((t, i) => t + i.qty, 0), items: o.items,
    })),
    page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)),
  }
}

async function shapeOrder(o) {
  const [items, history, payments] = await Promise.all([
    query(`select item_type, name, meta, finish, qty, unit_price_paise, line_total_paise, config from order_items where order_id = $1 order by name`, [o.id]),
    query(`select from_status, to_status, created_at from order_status_history where order_id = $1 order by created_at, id`, [o.id]),
    query(`select provider from payments where order_id = $1 order by created_at desc, id desc limit 1`, [o.id]),
  ])
  return {
    orderNo: o.order_no,
    status: o.status,
    paymentStatus: o.payment_status,
    ...(payments.rows[0] ? { paymentProvider: payments.rows[0].provider } : {}),
    invoiceNo: o.invoice_no ?? null, // set once the order first reaches "confirmed"
    placedAt: o.placed_at,
    deliveryDate: o.delivery_date ? String(o.delivery_date).slice(0, 10) : null,
    customer: { name: o.customer_name, phone: o.phone, email: o.email },
    address: {
      line1: o.address_line1, line2: o.address_line2, landmark: o.landmark,
      city: o.city, state: o.state, pincode: o.pincode,
      location: o.delivery_latitude == null ? null : { latitude: Number(o.delivery_latitude), longitude: Number(o.delivery_longitude) },
    },
    zone: o.zone_type,
    notes: o.notes,
    totals: {
      subtotal: rupees(o.subtotal_paise), discount: rupees(o.discount_paise), coupon: o.coupon_code,
      shipping: rupees(o.shipping_paise), shippingToBeConfirmed: o.shipping_paise === null, total: rupees(o.total_paise),
    },
    items: items.rows.map((i) => ({
      type: i.item_type, name: i.name, meta: i.meta, finish: i.finish, qty: i.qty, unitPrice: rupees(i.unit_price_paise), lineTotal: rupees(i.line_total_paise),
      lines: i.config ? i.config.map((c) => `${c.qty > 1 ? c.qty + '× ' : ''}${c.name}`) : undefined,
    })),
    timeline: history.rows.map((h) => ({ from: h.from_status, to: h.to_status, at: h.created_at })),
  }
}
