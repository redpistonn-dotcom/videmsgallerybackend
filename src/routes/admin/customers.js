// Admin: customers (guests and registered accounts). Read for every role; deactivate / reactivate for owner and admin (router guard).
// Never exposes password hashes, tokens or codes. Every write is audit-logged in the same transaction.
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { conflict, notFound } from '../../lib/errors.js'
import { rupees } from '../../lib/money.js'
import { like } from '../../lib/sql.js'
import { pagination, uuid, validate } from '../../lib/validate.js'
import { requireRole } from '../../middleware/auth.js'
import { logEvent, revokeAllSessions } from '../../services/accounts.js'
import { audit } from '../../services/audit.js'

export const customersAdminRouter = Router()

const row = (c) => ({
  id: c.customer_id, name: c.name, phone: c.phone, email: c.email, status: c.account_status, registered: c.is_registered,
  registeredAt: c.registered_at, lastLoginAt: c.last_login_at, createdAt: c.created_at,
  login: { password: c.has_password_login, google: !!c.has_google_login, emailVerified: c.email_verified, phoneVerified: c.phone_verified },
  orders: { live: c.live_order_count, sold: c.sold_order_count, cancelled: c.cancelled_order_count, lifetimeValue: rupees(c.lifetime_value_paise), averageOrderValue: rupees(c.avg_order_value_paise), firstOrderAt: c.first_order_at, lastOrderAt: c.last_order_at },
  addressCount: c.address_count, wishlistSize: c.wishlist_count,
  consent: { whatsappOptIn: c.whatsapp_opt_in, marketingOptIn: c.marketing_opt_in },
})

customersAdminRouter.get(
  '/',
  validate({ query: z.object({
    q: z.string().trim().max(100).optional(),
    type: z.enum(['all', 'registered', 'guest']).default('all'),
    status: z.enum(['guest', 'active', 'deactivated', 'anonymised']).optional(),
    sort: z.enum(['recent', 'orders', 'value', 'name']).default('recent'),
    page: pagination.page,
    limit: pagination.limit,
  }) }),
  async (req, res) => {
    const f = req.validQuery
    const where = ['true']
    const params = []
    const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)) }
    if (f.type === 'registered') where.push('v.is_registered')
    if (f.type === 'guest') where.push('not v.is_registered')
    if (f.status) add('v.account_status = ?', f.status)
    if (f.q) add('(v.name ilike ? or v.phone like ? or v.email ilike ?)', like(f.q))
    const order = { recent: 'v.created_at desc', orders: 'v.live_order_count desc, v.created_at desc', value: 'v.lifetime_value_paise desc, v.created_at desc', name: 'lower(v.name), v.created_at' }[f.sort]
    const w = where.join(' and ')
    const total = (await query(`select count(*)::int n from v_customer_account v where ${w}`, params)).rows[0].n
    const { rows } = await query(
      `select v.*, exists (select 1 from customer_google_identities g where g.customer_id = v.customer_id) as has_google_login
         from v_customer_account v where ${w} order by ${order}, v.customer_id limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
    res.json({ items: rows.map(row), page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) })
  },
)

customersAdminRouter.get('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  const c = (await query(
    `select v.*, exists (select 1 from customer_google_identities g where g.customer_id = v.customer_id) as has_google_login
       from v_customer_account v where v.customer_id = $1`, [req.params.id])).rows[0]
  if (!c) throw notFound('Customer not found')
  const [addresses, orders, identities, sessions, events] = await Promise.all([
    query(`select id, label, name, phone, line1, line2, landmark, city, state, pincode, is_default from customer_addresses where customer_id = $1 order by is_default desc, created_at`, [c.customer_id]),
    query(`select order_no, status, payment_status, total_paise, placed_at, shipping_paise from orders where customer_id = $1 order by placed_at desc limit 50`, [c.customer_id]),
    query(
      `select kind, identifier, verified_at, locked_until, failed_attempts, password_changed_at, created_at
         from customer_identities where customer_id = $1
       union all
       select 'google' as kind, email as identifier, created_at as verified_at, null as locked_until,
              null as failed_attempts, null as password_changed_at, created_at
         from customer_google_identities where customer_id = $1
       order by kind, identifier`, [c.customer_id]),
    query(`select count(distinct family_id)::int n from customer_sessions where customer_id = $1 and revoked_at is null and rotated_at is null and expires_at > now()`, [c.customer_id]),
    query(`select event, created_at from customer_security_events where customer_id = $1 order by created_at desc, id desc limit 20`, [c.customer_id]),
  ])
  res.json({
    ...row(c),
    addresses: addresses.rows.map((a) => ({ id: a.id, label: a.label, name: a.name, phone: a.phone, line1: a.line1, line2: a.line2, landmark: a.landmark, city: a.city, state: a.state, pincode: a.pincode, isDefault: a.is_default })),
    orderList: orders.rows.map((o) => ({ orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, total: rupees(o.total_paise), shippingToBeConfirmed: o.shipping_paise === null, placedAt: o.placed_at })),
    identities: identities.rows.map((i) => ({ kind: i.kind, identifier: i.identifier, verified: !!i.verified_at, locked: !!(i.locked_until && new Date(i.locked_until) > new Date()), passwordChangedAt: i.password_changed_at, createdAt: i.created_at })),
    activeSessions: sessions.rows[0].n,
    recentSecurityEvents: events.rows.map((e) => ({ event: e.event, at: e.created_at })),
  })
})

// { active: false } deactivates a registered account (login blocked, every session revoked, orders kept); { active: true } reactivates it.
customersAdminRouter.patch(
  '/:id',
  validate({ params: z.object({ id: uuid }), body: z.object({ active: z.boolean(), reason: z.string().trim().max(200).optional() }) }),
  async (req, res) => {
    const { active, reason } = req.body
    const out = await tx(async (q) => {
      const c = (await q(`select id, account_status from customers where id = $1 for update`, [req.params.id])).rows[0]
      if (!c) throw notFound('Customer not found')
      if (c.account_status === 'guest') throw conflict('This customer has no account (guest checkout only)', undefined, 'NOT_REGISTERED')
      if (c.account_status === 'anonymised') throw conflict('This customer has been erased', undefined, 'CUSTOMER_ERASED')
      const to = active ? 'active' : 'deactivated'
      if (c.account_status !== to) {
        await q(
          `update customers set account_status = $2, deactivated_at = case when $2 = 'deactivated' then now() else null end where id = $1`, [c.id, to])
        if (!active) await revokeAllSessions(q, c.id, 'deactivated')
        await logEvent(q, c.id, active ? 'reactivated' : 'deactivated', req.ip, {})
        await audit(q, req, active ? 'customer.reactivate' : 'customer.deactivate', 'customer', c.id, { from: c.account_status, to, reason: reason || null })
      }
      return (await q(
        `select v.*, exists (select 1 from customer_google_identities g where g.customer_id = v.customer_id) as has_google_login
           from v_customer_account v where v.customer_id = $1`, [c.id])).rows[0]
    })
    res.json(row(out))
  },
)

// Erasure ("right to be forgotten"): owner only, typed confirmation, refused while an order is still open (not delivered, cancelled
// or refunded). Runs fn_anonymise_customer: identities, sessions, addresses, wishlist and mailing-list rows go, reviews lose the
// author, the customer row is blanked; orders and invoices stay as accounting records. The audit row names no personal data.
const OPEN_ORDER_SQL = `select order_no from orders where customer_id = $1 and status not in ('delivered', 'cancelled', 'refunded') order by placed_at`

customersAdminRouter.post(
  '/:id/erase',
  requireRole('owner'),
  validate({ params: z.object({ id: uuid }), body: z.object({ confirm: z.literal('ERASE', 'Type ERASE to confirm') }) }),
  async (req, res) => {
    const out = await tx(async (q) => {
      const c = (await q(`select id, account_status from customers where id = $1 for update`, [req.params.id])).rows[0]
      if (!c) throw notFound('Customer not found')
      if (c.account_status === 'anonymised') throw conflict('This customer has already been erased', undefined, 'CUSTOMER_ERASED')
      const open = (await q(OPEN_ORDER_SQL, [c.id])).rows
      if (open.length) throw conflict('This customer has open orders; deliver, cancel or refund them first', { openOrders: open.map((o) => o.order_no) }, 'OPEN_ORDERS')
      await q(`select fn_anonymise_customer($1::uuid)`, [c.id])
      await logEvent(q, c.id, 'anonymised', req.ip, {})
      await audit(q, req, 'customer.erase', 'customer', c.id, { from: c.account_status })
      return (await q(`select * from v_customer_account where customer_id = $1`, [c.id])).rows[0]
    })
    res.json(row(out))
  },
)
