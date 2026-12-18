// Admin: abandoned carts. Customers who put things in their cart while signed in and never ordered, with how long ago it was
// started and last touched, so the shop can call them or send a promotional e-mail.
//   GET  /            list (idle for at least `idleHours`), newest first, with a summary
//   POST /promote     e-mail a promotion to the chosen carts' customers. Marketing mail: only customers who opted in, never twice
//                     within COOLDOWN_DAYS, at most MAX_PROMO carts per call. Read for every role; the POST needs owner/admin (router guard).
// Phone numbers and e-mails of registered customers are shown to staff here exactly as they already are on the Customers page.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../../db/index.js'
import { AppError } from '../../lib/errors.js'
import { rupees } from '../../lib/money.js'
import { pagination, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { isConfigured, sendCartPromo, storeName } from '../../services/mailer.js'

export const cartsAdminRouter = Router()

export const COOLDOWN_DAYS = 3
export const MAX_PROMO = 25
const gapMs = () => Number(process.env.PROMO_SEND_GAP_MS ?? 550) // Resend allows about 2 requests a second

// The newest idle cart per customer (a person on two devices is one row), every anonymous cart as its own row. A cart is left out once the
// customer placed an order after it was last touched.
const LATEST = `
  select distinct on (coalesce(c.customer_id::text, c.id::text))
         c.id, c.items, c.item_count, c.subtotal_paise, c.created_at, c.updated_at, c.customer_id,
         cu.id as cu_id, cu.name, cu.phone, cu.email, cu.marketing_opt_in, cu.whatsapp_opt_in
    from carts c
    left join customers cu on cu.id = c.customer_id and cu.account_status = 'active'
   where c.status = 'active' and c.item_count > 0
     and c.updated_at < now() - make_interval(hours => $1::int)
     and not exists (select 1 from orders o where o.customer_id = c.customer_id and o.placed_at > c.updated_at)
   order by coalesce(c.customer_id::text, c.id::text), c.updated_at desc`

/** items jsonb ([{type, productId|comboSlug, finish, qty}]) -> [{ name, qty, finish }] for several carts at once. */
async function linesFor(carts) {
  const pids = new Set()
  const slugs = new Set()
  for (const c of carts) for (const i of c.items || []) { if (i.productId) pids.add(i.productId); if (i.comboSlug) slugs.add(i.comboSlug) }
  const [p, k] = await Promise.all([
    pids.size ? query(`select id, name from products where id = any($1::uuid[])`, [[...pids]]) : { rows: [] },
    slugs.size ? query(`select slug, name from combos where slug = any($1::text[])`, [[...slugs]]) : { rows: [] },
  ])
  const pn = new Map(p.rows.map((r) => [r.id, r.name]))
  const kn = new Map(k.rows.map((r) => [r.slug, r.name]))
  return (c) => (c.items || []).map((i) => ({
    type: i.type, qty: i.qty, finish: i.finish || null,
    name: (i.type === 'combo' ? kn.get(i.comboSlug) : pn.get(i.productId)) || 'Item no longer available',
  }))
}

cartsAdminRouter.get('/', validate({ query: z.object({
  idleHours: z.coerce.number().int().min(1).max(720).default(1),
  who: z.enum(['all', 'customers', 'guests']).default('all'),
  page: pagination.page,
  limit: pagination.limit,
}) }), async (req, res) => {
  const f = req.validQuery
  const [sumR, listR] = await Promise.all([
    query(`with latest as (${LATEST})
           select count(*)::int as carts, coalesce(sum(subtotal_paise), 0) as value,
                  count(*) filter (where cu_id is not null)::int as customers, count(*) filter (where cu_id is null)::int as guests,
                  count(*) filter (where cu_id is not null and marketing_opt_in and email is not null)::int as reachable
             from latest`, [f.idleHours]),
    query(`with latest as (${LATEST})
           select l.*, lp.sent_at as promo_at, lp.subject as promo_subject, lp.status as promo_status, pc.n as promo_count
             from latest l
             left join lateral (select sent_at, subject, status from cart_promotions p where p.cart_id = l.id or (l.customer_id is not null and p.customer_id = l.customer_id) order by sent_at desc limit 1) lp on true
             left join lateral (select count(*)::int as n from cart_promotions p where p.cart_id = l.id or (l.customer_id is not null and p.customer_id = l.customer_id)) pc on true
            where ($2 = 'all' or ($2 = 'customers' and l.cu_id is not null) or ($2 = 'guests' and l.cu_id is null))
            order by l.updated_at desc, l.id
            limit ${f.limit} offset ${(f.page - 1) * f.limit}`, [f.idleHours, f.who]),
  ])
  const s = sumR.rows[0]
  const total = f.who === 'customers' ? s.customers : f.who === 'guests' ? s.guests : s.carts
  const lineOf = await linesFor(listR.rows)
  res.json({
    idleHours: f.idleHours,
    summary: { carts: s.carts, value: rupees(s.value), customers: s.customers, guests: s.guests, marketingReachable: s.reachable },
    cooldownDays: COOLDOWN_DAYS, maxPerSend: MAX_PROMO, emailConfigured: isConfigured(),
    items: listR.rows.map((r) => ({
      id: r.id,
      itemCount: r.item_count,
      subtotal: rupees(r.subtotal_paise),
      startedAt: r.created_at,
      lastActivityAt: r.updated_at,
      lines: lineOf(r),
      customer: r.cu_id ? { id: r.cu_id, name: r.name, phone: r.phone, email: r.email, marketingOptIn: r.marketing_opt_in, whatsappOptIn: r.whatsapp_opt_in } : null,
      lastPromo: r.promo_at ? { at: r.promo_at, subject: r.promo_subject, status: r.promo_status } : null,
      promoCount: r.promo_count || 0,
    })),
    total, page: f.page, limit: f.limit, totalPages: Math.max(1, Math.ceil(total / f.limit)),
  })
})

const promoBody = z.object({
  cartIds: z.array(uuid).min(1).max(MAX_PROMO),
  subject: z.string().trim().min(3).max(120),
  message: z.string().trim().min(10).max(1500),
  couponCode: z.string().trim().toUpperCase().min(1).max(40).optional().or(z.literal('').transform(() => undefined)),
})

cartsAdminRouter.post('/promote', validate({ body: promoBody }), async (req, res) => {
  if (!isConfigured()) throw new AppError(501, 'NOT_CONFIGURED', 'E-mail delivery is not set up on this server (SMTP_*)')
  const { subject, message, couponCode } = req.body
  const cartIds = [...new Set(req.body.cartIds)]
  if (couponCode) {
    const ok = (await query(
      `select 1 from coupons where upper(code) = $1 and is_active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())`, [couponCode])).rows.length
    if (!ok) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', [{ path: 'couponCode', message: 'No active coupon with this code' }])
  }
  const carts = (await query(
    `select c.id, c.items, c.status, c.item_count, c.customer_id, cu.name, cu.email, cu.marketing_opt_in
       from carts c left join customers cu on cu.id = c.customer_id and cu.account_status = 'active'
      where c.id = any($1::uuid[])`, [cartIds])).rows
  const byId = new Map(carts.map((c) => [c.id, c]))
  const customerIds = [...new Set(carts.map((c) => c.customer_id).filter(Boolean))]
  const cooling = new Set(customerIds.length
    ? (await query(
      `select distinct customer_id from cart_promotions where customer_id = any($1::uuid[]) and status = 'sent' and sent_at > now() - make_interval(days => $2::int)`,
      [customerIds, COOLDOWN_DAYS])).rows.map((r) => r.customer_id)
    : [])
  const lineOf = await linesFor(carts)
  const store = await storeName()
  const seen = new Set()
  const results = []
  let sentAny = false
  for (const id of cartIds) {
    const c = byId.get(id)
    const skip = (reason) => results.push({ cartId: id, result: 'skipped', reason })
    if (!c || c.status !== 'active' || c.item_count < 1) { skip('cart_gone'); continue }
    if (!c.customer_id || !c.name) { skip('no_account'); continue }
    if (!c.email) { skip('no_email'); continue }
    if (!c.marketing_opt_in) { skip('no_consent'); continue }
    if (seen.has(c.customer_id)) { skip('duplicate'); continue }
    if (cooling.has(c.customer_id)) { skip('recently_contacted'); continue }
    seen.add(c.customer_id)
    if (sentAny && gapMs() > 0) await new Promise((r) => setTimeout(r, gapMs()))
    sentAny = true
    const status = await sendCartPromo({ email: c.email, name: c.name, subject, message, lines: lineOf(c), couponCode: couponCode || null, store })
    await query(
      `insert into cart_promotions (cart_id, customer_id, admin_id, channel, subject, coupon_code, status) values ($1, $2, $3, 'email', $4, $5, $6)`,
      [c.id, c.customer_id, req.admin.id, subject, couponCode || null, status])
    results.push({ cartId: id, result: status })
  }
  const count = (r) => results.filter((x) => x.result === r).length
  await audit(query, req, 'cart.promote', 'cart', null, { carts: cartIds.length, sent: count('sent'), failed: count('failed'), skipped: count('skipped'), subject, couponCode: couponCode || null })
  res.json({ sent: count('sent'), failed: count('failed'), skipped: count('skipped'), results })
})
