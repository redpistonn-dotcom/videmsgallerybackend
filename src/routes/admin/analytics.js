// Admin analytics + dashboard, all from first-party tables. Dates are interpreted in IST (Asia/Kolkata).
// "revenue" counts orders that reached confirmed or later (not pending_payment / cancelled / refunded);
// "orders" counts every order that has not been cancelled or refunded; pendingPaymentValue is the unpaid remainder.
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../../db/index.js'
import { TZ } from '../../lib/constants.js'
import { rupees } from '../../lib/money.js'
import { dateOnly, validate } from '../../lib/validate.js'

export const analyticsRouter = Router()
export const dashboardRouter = Router()

const istDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
const rangeQuery = z.object({ from: dateOnly.optional(), to: dateOnly.optional() })

function range(f) {
  const to = f.to || istDate(new Date())
  const from = f.from || istDate(new Date(new Date(`${to}T00:00:00Z`).getTime() - 29 * 86_400_000))
  return { from, to }
}
// Parameter placeholders: $1 = from date, $2 = to date (inclusive)
const inRange = (col) => `${col} >= ($1::date)::timestamp at time zone '${TZ}' and ${col} < (($2::date) + 1)::timestamp at time zone '${TZ}'`
const LIVE = `status not in ('cancelled','refunded')`
const REVENUE = `status not in ('pending_payment','cancelled','refunded')`

analyticsRouter.get('/overview', validate({ query: rangeQuery }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const p = [from, to]
  const [visitors, noOrder, ord, carts] = await Promise.all([
    query(`select count(distinct visitor_id)::int n from analytics_sessions where ${inRange('started_at')}`, p),
    query(`select count(distinct s.visitor_id)::int n from analytics_sessions s where ${inRange('s.started_at')}
           and not exists (select 1 from orders o where o.visitor_id = s.visitor_id and o.${LIVE} and ${inRange('o.placed_at')})`, p),
    query(`select count(*) filter (where ${LIVE})::int as orders,
                  count(distinct phone) filter (where ${LIVE})::int as customers,
                  count(*) filter (where ${REVENUE})::int as paid_orders,
                  coalesce(sum(total_paise) filter (where ${REVENUE}), 0) as revenue,
                  coalesce(sum(total_paise) filter (where status = 'pending_payment'), 0) as pending_value
           from orders where ${inRange('placed_at')}`, p),
    query(`select count(*)::int n, coalesce(sum(subtotal_paise), 0) as value from v_abandoned_carts where ${inRange('updated_at')}`, p),
  ])
  const o = ord.rows[0]
  res.json({
    from, to,
    visitors: visitors.rows[0].n,
    customersWhoOrdered: o.customers,
    visitorsWithoutOrder: noOrder.rows[0].n,
    unfinishedCarts: { count: carts.rows[0].n, value: rupees(carts.rows[0].value) },
    totalOrders: o.orders,
    revenue: rupees(o.revenue),
    pendingPaymentValue: rupees(o.pending_value),
    averageOrderValue: o.paid_orders ? rupees(Math.round(o.revenue / o.paid_orders)) : null,
  })
})

analyticsRouter.get('/sales-over-time', validate({ query: rangeQuery.extend({ granularity: z.enum(['day', 'week', 'month']).default('day') }) }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { rows } = await query(
    `select date_trunc($3, placed_at at time zone '${TZ}')::date::text as period, count(*)::int as orders, coalesce(sum(total_paise), 0) as revenue
     from orders where ${REVENUE} and ${inRange('placed_at')} group by 1 order by 1`, [from, to, req.validQuery.granularity])
  res.json({ from, to, granularity: req.validQuery.granularity, items: rows.map((r) => ({ period: r.period, orders: r.orders, revenue: rupees(r.revenue) })) })
})

const EVENT_BY = { views: 'product_view', clicks: 'product_click', adds: 'add_to_cart' }

analyticsRouter.get('/top-products', validate({ query: rangeQuery.extend({ by: z.enum(['views', 'clicks', 'adds', 'orders']).default('views'), limit: z.coerce.number().int().min(1).max(50).default(10) }) }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { by, limit } = req.validQuery
  const rows = by === 'orders'
    ? (await query(
        `select p.id, p.sku, p.name, sum(i.qty)::int as count, coalesce(sum(i.line_total_paise), 0) as revenue
         from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id
         where o.${LIVE} and ${inRange('o.placed_at')} group by p.id order by count desc, p.name limit ${limit}`, [from, to])).rows
    : (await query(
        `select p.id, p.sku, p.name, count(*)::int as count, 0 as revenue
         from analytics_events e join products p on p.id = e.product_id
         where e.event_type = $3 and ${inRange('e.created_at')} group by p.id order by count desc, p.name limit ${limit}`, [from, to, EVENT_BY[by]])).rows
  res.json({ from, to, by, items: rows.map((r) => ({ productId: r.id, sku: r.sku, name: r.name, count: r.count, ...(by === 'orders' ? { revenue: rupees(r.revenue) } : {}) })) })
})

analyticsRouter.get('/top-categories', validate({ query: rangeQuery }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { rows } = await query(
    `select * from (select c.id, c.slug, c.name,
       (select count(*)::int from analytics_events e where e.event_type = 'category_view' and e.category_id = c.id and ${inRange('e.created_at')}) as category_views,
       (select count(*)::int from analytics_events e join products p on p.id = e.product_id where e.event_type = 'product_view' and p.category_id = c.id and ${inRange('e.created_at')}) as product_views,
       (select coalesce(sum(i.qty), 0)::int from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id where p.category_id = c.id and o.${LIVE} and ${inRange('o.placed_at')}) as units,
       (select coalesce(sum(i.line_total_paise), 0) from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id where p.category_id = c.id and o.${LIVE} and ${inRange('o.placed_at')}) as revenue
     from categories c) x order by (category_views + product_views) desc, units desc, name`, [from, to])
  res.json({ from, to, items: rows.map((r) => ({ categoryId: r.id, slug: r.slug, name: r.name, categoryViews: r.category_views, productViews: r.product_views, unitsSold: r.units, revenue: rupees(r.revenue) })) })
})

analyticsRouter.get('/coupons', validate({ query: rangeQuery }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { rows } = await query(
    `select c.id, c.code, count(*)::int as uses, coalesce(sum(r.discount_paise), 0) as discount, coalesce(sum(o.total_paise), 0) as revenue
     from coupon_redemptions r join coupons c on c.id = r.coupon_id join orders o on o.id = r.order_id
     where o.${LIVE} and ${inRange('o.placed_at')} group by c.id order by uses desc, c.code`, [from, to])
  res.json({ from, to, items: rows.map((r) => ({ couponId: r.id, code: r.code, uses: r.uses, discountGiven: rupees(r.discount), revenue: rupees(r.revenue) })) })
})

analyticsRouter.get('/funnel', validate({ query: rangeQuery }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { rows } = await query(
    `select event_type, count(distinct visitor_id)::int as visitors from analytics_events e
     where e.event_type in ('product_view','add_to_cart','begin_checkout','order_placed') and ${inRange('e.created_at')} group by event_type`, [from, to])
  const m = Object.fromEntries(rows.map((r) => [r.event_type, r.visitors]))
  const steps = ['product_view', 'add_to_cart', 'begin_checkout', 'order_placed'].map((s) => ({ step: s, visitors: m[s] || 0 }))
  res.json({ from, to, steps: steps.map((s, i) => ({ ...s, rateFromPrevious: i && steps[i - 1].visitors ? Math.round((s.visitors / steps[i - 1].visitors) * 1000) / 10 : null })) })
})

// Carts idle for over an hour (view v_abandoned_carts). visitorId is an anonymous random id, never a person.
analyticsRouter.get('/abandoned-carts', validate({ query: rangeQuery.extend({ limit: z.coerce.number().int().min(1).max(200).default(50) }) }), async (req, res) => {
  const { from, to } = range(req.validQuery)
  const { rows } = await query(
    `select id, visitor_id, item_count, subtotal_paise, updated_at from v_abandoned_carts where ${inRange('updated_at')} order by updated_at desc limit ${req.validQuery.limit}`, [from, to])
  res.json({ from, to, items: rows.map((c) => ({ id: c.id, visitorId: c.visitor_id, itemCount: c.item_count, subtotal: rupees(c.subtotal_paise), updatedAt: c.updated_at })) })
})

// ---------- dashboard ----------
dashboardRouter.get('/', async (_req, res) => {
  const today = istDate(new Date())
  const p = [today, today]
  const [t, pend, low, recent] = await Promise.all([
    query(`select count(*) filter (where ${LIVE})::int as orders, coalesce(sum(total_paise) filter (where ${REVENUE}), 0) as revenue from orders where ${inRange('placed_at')}`, p),
    query(`select count(*) filter (where status = 'pending_payment')::int as pending_payment, count(*) filter (where status in ('confirmed','processing','packed'))::int as to_fulfil, count(*) filter (where status = 'out_for_delivery')::int as out_for_delivery from orders`),
    query(`select count(*)::int n from inventory i join products p on p.id = i.product_id where p.status = 'active' and i.stock_status <> 'in'`),
    query(`select id, order_no, status, payment_status, customer_name, total_paise, placed_at from orders order by placed_at desc limit 10`),
  ])
  res.json({
    date: today,
    todayOrders: t.rows[0].orders,
    todayRevenue: rupees(t.rows[0].revenue),
    pendingOrders: pend.rows[0].pending_payment,
    toFulfil: pend.rows[0].to_fulfil,
    outForDelivery: pend.rows[0].out_for_delivery,
    lowStockCount: low.rows[0].n,
    recentOrders: recent.rows.map((o) => ({ id: o.id, orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, customerName: o.customer_name, total: rupees(o.total_paise), placedAt: o.placed_at })),
  })
})
