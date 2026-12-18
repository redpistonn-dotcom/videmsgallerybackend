// Throw-away performance sanity check (in-memory PGlite, nothing is written to disk, nothing touches a real database).
//   npm run db:perf [-- --small]       --small = 2k products / 5k orders / 50k events (quick smoke run)
// 1. builds schema 001 + seed, then a large dataset (default 20k products, 50k orders, 100k order lines, 500k events)
// 2. times the hot storefront / admin / analytics queries (copied from backend/src) = BEFORE
// 3. applies migrations 003..007 on top of that data (also timing the upgrade) and re-times everything = AFTER
// PGlite is a single-connection WASM Postgres: absolute numbers say nothing about Supabase, the RATIOS and the plans
// (which index each query uses) are what carry over. Tiny tables never need indexes; this exists to prove the
// indexes help once the tables are big, and to show what they cost on the write path.
import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const small = process.argv.includes('--small')
const N = small ? { products: 2000, orders: 5000, events: 50000, sessions: 10000, carts: 2000 } : { products: 20000, orders: 50000, events: 500000, sessions: 100000, carts: 20000 }
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db')
const files = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()
const sqlOf = (f) => readFileSync(path.join(dir, f), 'utf8')
const db = new PGlite({ extensions: { pg_trgm } })
const t0 = performance.now()
const lap = (m) => console.log(`  ${(((performance.now() - t0) / 1000) | 0).toString().padStart(4)}s  ${m}`)

console.log(`Building dataset: ${N.products} products, ${N.orders} orders, ${N.events} events ...`)
await db.exec(sqlOf(files[0]))
await db.exec(sqlOf(files[1]))
lap('schema 001 + seed')

await db.exec(`
with cats as (select array_agg(id order by slug) a from categories)
insert into products (sku, slug, name, description, category_id, material, kind, tone, price_paise, mrp_paise, status, rating_avg, rating_count)
select 'PF-' || lpad(i::text, 6, '0'), 'pf-' || i,
       (array['Aria','Milano','Verona','Kyoto','Oslo','Aethel','Torcello','Halo'])[1 + i % 8] || ' ' || (array['sofa','bed','table','chair','lamp','wardrobe'])[1 + i % 6] || ' ' || i,
       'Generated product ' || i || ' in premium wood', cats.a[1 + i % 8], (array['Sheesham wood','Mango wood','Teak wood'])[1 + i % 3], 'sofa', '#7B1E2E',
       (100000 + (i * 7919) % 9000000)::bigint, ((100000 + (i * 7919) % 9000000) * 1.3)::bigint, case when i % 10 = 0 then 'draft' else 'active' end, 4.5, (i * 31) % 500
from generate_series(1, ${N.products}) i, cats;
insert into inventory (product_id, qty_on_hand, qty_reserved, low_stock_threshold) select id, (row_number() over ()) % 31, 0, 3 from products where sku like 'PF-%';
insert into product_images (product_id, url, sort_order, is_primary) select id, 'https://cdn.example.com/' || sku || '-1.jpg', 0, true from products where sku like 'PF-%';
insert into product_images (product_id, url, sort_order, is_primary) select id, 'https://cdn.example.com/' || sku || '-2.jpg', 1, false from products where sku like 'PF-%';
insert into customers (name, phone) select 'Customer ' || i, '9' || lpad(i::text, 9, '0') from generate_series(1, ${N.orders / 2.5}) i;
`)
lap('products, stock, images, customers')

await db.exec(`
insert into orders (order_no, customer_id, customer_name, phone, address_line1, city, state, pincode, zone_type, subtotal_paise, discount_paise, coupon_code, shipping_paise, total_paise,
                    status, payment_status, visitor_id, placed_at, confirmed_at, delivered_at, cancelled_at)
select 'VG-' || to_char(pl, 'YYYYMMDD') || '-' || lpad(upper(to_hex(i)), 4, '0'),
       (select id from customers where phone = '9' || lpad((1 + i % ${N.orders / 2.5 | 0})::text, 9, '0')),
       'Customer ' || i, '9' || lpad((1 + i % ${N.orders / 2.5 | 0})::text, 9, '0'), 'Line one of ' || i, 'Hyderabad', 'Telangana', '500001', 'within',
       sub, disc, case when disc > 0 then 'VIDEM10' end, ship, sub - disc + coalesce(ship, 0), st,
       case st when 'pending_payment' then 'pending' when 'cancelled' then 'failed' else 'paid' end,
       'vis-' || lpad(((i * 7) % ${N.sessions})::text, 8, '0'), pl,
       case when st in ('confirmed', 'delivered') then pl + interval '1 hour' end, case when st = 'delivered' then pl + interval '3 days' end, case when st = 'cancelled' then pl + interval '2 hours' end
from (select i, now() - (i % 365) * interval '1 day' - (i % 24) * interval '1 hour' as pl,
             (1 + i % 3) * (1 + i % 50) * 10000 + 250000 + (i % 7) * 1000 as sub,
             case when i % 10 = 0 then 10000 else 0 end as disc, case when i % 4 = 0 then null else 150000 end as ship,
             (array['pending_payment','confirmed','delivered','delivered','delivered','delivered','delivered','delivered','delivered','cancelled'])[1 + i % 10] as st
        from generate_series(1, ${N.orders}) i) g;
create temp table o_i as select id, ('x' || lpad(substr(order_no, 13), 8, '0'))::bit(32)::int as i from orders;
insert into order_items (order_id, item_type, product_id, name, qty, unit_price_paise, line_total_paise)
select o.id, 'product', p.id, 'Item A', 1 + o.i % 3, (1 + o.i % 50) * 10000, (1 + o.i % 3) * (1 + o.i % 50) * 10000 from o_i o join products p on p.sku = 'PF-' || lpad((1 + o.i % ${N.products})::text, 6, '0');
insert into order_items (order_id, item_type, product_id, name, qty, unit_price_paise, line_total_paise)
select o.id, 'product', p.id, 'Item B', 1, 250000 + (o.i % 7) * 1000, 250000 + (o.i % 7) * 1000 from o_i o join products p on p.sku = 'PF-' || lpad((1 + (o.i * 3) % ${N.products})::text, 6, '0');
insert into payments (order_id, provider_txn_id, amount_paise, status) select o.id, 'txn-' || o_i.i, o.total_paise, 'success' from orders o join o_i on o_i.id = o.id where o.payment_status = 'paid';
insert into coupon_redemptions (coupon_id, order_id, phone, discount_paise) select (select id from coupons where code = 'VIDEM10'), id, phone, discount_paise from orders where discount_paise > 0;
insert into notifications (order_id, template, to_phone, status, provider_sid) select o.id, 'order_confirmed', o.phone, 'sent', 'SM' || o_i.i from orders o join o_i on o_i.id = o.id where o.status <> 'pending_payment';
insert into order_status_history (order_id, from_status, to_status) select id, null, 'pending_payment' from orders;
drop table o_i;
`)
lap('orders, lines, payments, redemptions, notifications, history')

await db.exec(`
insert into analytics_sessions (visitor_id, started_at, last_seen_at, device)
select 'vis-' || lpad(i::text, 8, '0'), now() - ((i::bigint * 7919) % (90 * 86400)) * interval '1 second', now() - ((i::bigint * 7919) % (90 * 86400)) * interval '1 second' + interval '10 minutes', (array['mobile','desktop','tablet'])[1 + i % 3]
from generate_series(0, ${N.sessions - 1}) i;
create temp table sess as select id, row_number() over () as n, visitor_id from analytics_sessions;
create temp table prod_n as select id, row_number() over () as n from products where sku like 'PF-%';
create temp table cat_n as select id, row_number() over () as n from categories;
insert into analytics_events (session_id, visitor_id, event_type, product_id, category_id, created_at)
select s.id, s.visitor_id, t,
       case when t in ('product_view','product_click','add_to_cart') then p.id end,
       case when t = 'category_view' then c.id end,
       now() - ((i::bigint * 104729) % (90 * 86400)) * interval '1 second'
from (select i, (array['page_view','page_view','page_view','page_view','page_view','page_view','page_view','page_view','product_view','product_view','product_view','product_view','product_view','product_click','product_click','add_to_cart','add_to_cart','category_view','begin_checkout','order_placed'])[1 + i % 20] as t
        from generate_series(1, ${N.events}) i) e
join sess s on s.n = 1 + e.i % ${N.sessions}
left join prod_n p on p.n = 1 + e.i % ${N.products}
left join cat_n c on c.n = 1 + e.i % 8;
drop table sess; drop table prod_n; drop table cat_n;
insert into carts (visitor_id, items, item_count, subtotal_paise, status, updated_at)
select 'vis-' || lpad((i + ${N.sessions}* 2)::text, 8, '0'), '[]'::jsonb, 1 + i % 3, 100000 * (1 + i % 9), 'active', now() - (i % 200) * interval '1 hour' from generate_series(1, ${N.carts}) i;
`)
lap('sessions, events, carts')
await db.exec('vacuum analyze')
lap('vacuum analyze')

// ------------------------------------------------------------------ queries (SQL copied from backend/src)
const TZ = 'Asia/Kolkata'
const day = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10)
const from = day(30), to = day(0)
const inRange = (col) => `${col} >= ('${from}'::date)::timestamp at time zone '${TZ}' and ${col} < (('${to}'::date) + 1)::timestamp at time zone '${TZ}'`
const LIVE = `status not in ('cancelled','refunded')`
const REVENUE = `status not in ('pending_payment','cancelled','refunded')`
const AVAIL = 'greatest(coalesce(i.qty_on_hand, 0) - coalesce(i.qty_reserved, 0), 0)'
const STOCK = `(case when ${AVAIL} = 0 and not coalesce(i.allow_backorder, false) then 'out' when ${AVAIL} <= coalesce(i.low_stock_threshold, 3) then 'low' else 'in' end)`
const IMAGES = `coalesce((select json_agg(pi.url order by pi.is_primary desc, pi.sort_order, pi.created_at) from product_images pi where pi.product_id = p.id), '[]'::json)`
const COLS = `p.id, p.sku, p.status, p.slug, p.name, p.description, p.kind, p.tone, p.material, p.price_paise, p.mrp_paise, p.tag, p.rating_avg, p.rating_count, p.specs, p.category_id, c.slug as category_slug, c.name as category_name, ${STOCK} as stock, ${AVAIL} as available, ${IMAGES} as images`
const FROM = `from products p join categories c on c.id = p.category_id left join inventory i on i.product_id = p.id`
const ACTIVE = `p.status = 'active' and c.is_active`
const sampleProduct = (await db.query(`select id, category_id from products where sku = 'PF-000777'`)).rows[0]
const ordItems = `(select coalesce(sum(qty), 0)::int from order_items i where i.order_id = o.id) as item_count`

const Q = [
  ['storefront', 'category page, sort by price (page 1)', `select ${COLS} ${FROM} where ${ACTIVE} and c.slug = 'sofas' order by p.price_paise asc, p.name limit 24`],
  ['storefront', 'category page, count', `select count(*)::int n ${FROM} where ${ACTIVE} and c.slug = 'sofas'`],
  ['storefront', 'all products, sort price asc', `select ${COLS} ${FROM} where ${ACTIVE} order by p.price_paise asc, p.name limit 24`],
  ['storefront', 'all products, sort popular', `select ${COLS} ${FROM} where ${ACTIVE} order by p.rating_count desc, p.name limit 24`],
  ['storefront', 'price range 20k-50k sorted low', `select ${COLS} ${FROM} where ${ACTIVE} and p.price_paise >= 2000000 and p.price_paise <= 5000000 order by p.price_paise asc, p.name limit 24`],
  ['storefront', 'text search "sofa" (tsvector + ILIKE)', `select ${COLS} ${FROM} where ${ACTIVE} and (p.search @@ websearch_to_tsquery('simple', 'sofa') or p.name ilike '%sofa%' or p.material ilike '%sofa%') order by p.rating_count desc, p.name limit 24`],
  ['storefront', 'product detail by slug', `select ${COLS} ${FROM} where p.slug = 'pf-777' and p.status = 'active' and c.is_active`],
  ['storefront', 'related products (8)', `select ${COLS} ${FROM} where ${ACTIVE} and p.id <> '${sampleProduct.id}' order by (p.category_id = '${sampleProduct.category_id}') desc, p.rating_count desc limit 8`],
  ['admin', 'orders list, newest 20', `select o.*, ${ordItems} from orders o where true order by o.placed_at desc limit 20`],
  ['admin', 'orders list, count', `select count(*)::int n from orders o where true`],
  ['admin', 'orders: status=confirmed + 30-day range', `select o.*, ${ordItems} from orders o where o.status = 'confirmed' and ${inRange('o.placed_at')} order by o.placed_at desc limit 20`],
  ['admin', 'orders: payment_status=failed', `select o.*, ${ordItems} from orders o where o.payment_status = 'failed' order by o.placed_at desc limit 20`],
  ['admin', 'orders: phone suffix filter', `select o.*, ${ordItems} from orders o where o.phone like '%000123' order by o.placed_at desc limit 20`],
  ['admin', 'orders: free-text search', `select o.*, ${ordItems} from orders o where (o.order_no ilike '%00A1%' or o.customer_name ilike '%Customer 123%' or o.phone like '%0123%') order by o.placed_at desc limit 20`],
  ['admin', 'orders of one customer phone', `select o.id from orders o where o.phone = '9000000123' order by o.placed_at desc`],
  ['admin', 'products list, newest', `select p.*, c.slug as category_slug, i.qty_on_hand from products p join categories c on c.id = p.category_id left join inventory i on i.product_id = p.id order by p.created_at desc, p.name limit 20`],
  ['admin', 'products: status=draft', `select p.*, c.slug as category_slug from products p join categories c on c.id = p.category_id where p.status = 'draft' order by p.created_at desc, p.name limit 20`],
  ['admin', 'products: search name/sku/slug', `select p.*, c.slug as category_slug from products p join categories c on c.id = p.category_id where (p.name ilike '%milano sofa 7%' or p.sku ilike '%000777%' or p.slug ilike '%pf-777%') order by p.created_at desc limit 20`],
  ['admin', 'inventory: lowest availability first', `select i.*, p.sku, p.name from inventory i join products p on p.id = i.product_id where p.status <> 'archived' order by greatest(i.qty_on_hand - i.qty_reserved, 0) asc, p.name limit 20`,
    `select i.*, p.sku, p.name from inventory i join products p on p.id = i.product_id where p.status <> 'archived' order by i.qty_available asc, p.name limit 20`],
  ['admin', 'inventory: low-stock count (dashboard)', `select count(*)::int n from inventory i join products p on p.id = i.product_id where p.status = 'active' and greatest(i.qty_on_hand - i.qty_reserved, 0) <= i.low_stock_threshold`,
    `select count(*)::int n from inventory i join products p on p.id = i.product_id where p.status = 'active' and i.stock_status <> 'in'`],
  ['admin', 'dashboard: orders by status', `select count(*) filter (where status = 'pending_payment')::int a, count(*) filter (where status in ('confirmed','processing','packed'))::int b, count(*) filter (where status = 'out_for_delivery')::int c from orders`],
  ['admin', 'dashboard: today + recent 10', `select id, order_no, status, total_paise, placed_at from orders order by placed_at desc limit 10`],
  ['admin', 'stock movements of one product', `select id, delta, reason, order_id, created_at from inventory_movements where product_id = '${sampleProduct.id}' order by created_at desc, id desc limit 20`],
  ['analytics', 'overview: distinct visitors in range', `select count(distinct visitor_id)::int n from analytics_sessions where ${inRange('started_at')}`],
  ['analytics', 'overview: visitors without an order', `select count(distinct s.visitor_id)::int n from analytics_sessions s where ${inRange('s.started_at')} and not exists (select 1 from orders o where o.visitor_id = s.visitor_id and o.${LIVE} and ${inRange('o.placed_at')})`],
  ['analytics', 'overview: order totals in range', `select count(*) filter (where ${LIVE})::int as orders, count(distinct phone) filter (where ${LIVE})::int as customers, coalesce(sum(total_paise) filter (where ${REVENUE}), 0) as revenue, coalesce(sum(total_paise) filter (where status = 'pending_payment'), 0) as pending_value from orders where ${inRange('placed_at')}`],
  ['analytics', 'sales over time (day)', `select date_trunc('day', placed_at at time zone '${TZ}')::date::text as period, count(*)::int as orders, coalesce(sum(total_paise), 0) as revenue from orders where ${REVENUE} and ${inRange('placed_at')} group by 1 order by 1`],
  ['analytics', 'top products by views', `select p.id, p.sku, p.name, count(*)::int as count from analytics_events e join products p on p.id = e.product_id where e.event_type = 'product_view' and ${inRange('e.created_at')} group by p.id order by count desc, p.name limit 10`],
  ['analytics', 'top products by units sold', `select p.id, p.sku, p.name, sum(i.qty)::int as count, coalesce(sum(i.line_total_paise), 0) as revenue from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id where o.${LIVE} and ${inRange('o.placed_at')} group by p.id order by count desc, p.name limit 10`],
  ['analytics', 'top categories (4 correlated subqueries)', `select * from (select c.id, c.slug, c.name,
     (select count(*)::int from analytics_events e where e.event_type = 'category_view' and e.category_id = c.id and ${inRange('e.created_at')}) as category_views,
     (select count(*)::int from analytics_events e join products p on p.id = e.product_id where e.event_type = 'product_view' and p.category_id = c.id and ${inRange('e.created_at')}) as product_views,
     (select coalesce(sum(i.qty), 0)::int from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id where p.category_id = c.id and o.${LIVE} and ${inRange('o.placed_at')}) as units,
     (select coalesce(sum(i.line_total_paise), 0) from order_items i join orders o on o.id = i.order_id join products p on p.id = i.product_id where p.category_id = c.id and o.${LIVE} and ${inRange('o.placed_at')}) as revenue
     from categories c) x order by (category_views + product_views) desc, units desc, name`],
  ['analytics', 'coupon performance', `select c.id, c.code, count(*)::int as uses, coalesce(sum(r.discount_paise), 0) as discount, coalesce(sum(o.total_paise), 0) as revenue from coupon_redemptions r join coupons c on c.id = r.coupon_id join orders o on o.id = r.order_id where o.${LIVE} and ${inRange('o.placed_at')} group by c.id order by uses desc, c.code`],
  ['analytics', 'conversion funnel (distinct visitors per step)', `select event_type, count(distinct visitor_id)::int as visitors from analytics_events e where e.event_type in ('product_view','add_to_cart','begin_checkout','order_placed') and ${inRange('e.created_at')} group by event_type`],
  ['analytics', 'abandoned carts: count in range', `select count(*)::int n, coalesce(sum(subtotal_paise), 0) as value from v_abandoned_carts where ${inRange('updated_at')}`],
  ['analytics', 'abandoned carts: list 50', `select id, visitor_id, item_count, subtotal_paise, updated_at from v_abandoned_carts where ${inRange('updated_at')} order by updated_at desc limit 50`],
  ['reporting', 'v_product_funnel top 10 by views (all time)', `select * from v_product_funnel order by views desc limit 10`],
  ['reporting', 'v_daily_sales last 14 days', `select * from v_daily_sales order by day desc limit 14`],
]

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
async function timeAll(label, phase) {
  const res = []
  for (const [grp, name, sqlBefore, sqlAfter] of Q) {
    const sql = phase === 'after' && sqlAfter ? sqlAfter : sqlBefore
    let plan = ''
    try { plan = (await db.query('explain ' + sql)).rows.map((r) => r['QUERY PLAN']).join('\n') } catch { /* view columns may differ */ }
    const scans = [...plan.matchAll(/(Index Only Scan|Index Scan|Bitmap Index Scan|Seq Scan) (?:Backward )?(?:using ([^\s]+) )?(?:on ([^\s]+))?/g)]
      .map((m) => (m[1].startsWith('Seq') ? `Seq(${m[3]})` : m[1] === 'Bitmap Index Scan' ? `Bitmap:${m[3]}` : (m[1] === 'Index Only Scan' ? 'IxOnly:' : 'Ix:') + m[2]))
      .filter((x, i, arr) => arr.indexOf(x) === i)
    const times = []
    for (let r = 0; r < 5; r++) {
      const t = performance.now()
      await db.query(sql)
      times.push(performance.now() - t)
    }
    times.shift() // warm-up
    res.push({ grp, name, ms: median(times), min: Math.min(...times), scans })
  }
  lap(label + ' timed')
  return res
}
const insertBatch = async (label) => {
  class Rollback extends Error {}
  const times = []
  for (let r = 0; r < 3; r++) {
    const t = performance.now()
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`insert into analytics_events (visitor_id, event_type, product_id, created_at) select 'vis-' || lpad((i % 1000)::text, 8, '0'), 'product_view', (select id from products where sku = 'PF-000777'), now() from generate_series(1, 20000) i`)
        times.push(performance.now() - t)
        throw new Rollback()
      })
    } catch (e) { if (!(e instanceof Rollback)) throw e }
  }
  lap(label)
  return median(times)
}

console.log('\nBEFORE (schema 001 only)')
const before = await timeAll('before', 'before')
const insBefore = await insertBatch('before: 20k event insert')

console.log('\nApplying 003..007 on the loaded database')
const mig = []
for (const f of files.slice(2)) {
  const t = performance.now()
  await db.exec(sqlOf(f))
  mig.push([f, performance.now() - t])
}
mig.forEach(([f, ms]) => console.log(`  ${f.padEnd(24)} ${(ms / 1000).toFixed(2)}s`))
const warnings = (await db.query(`select count(*)::int n from pg_constraint where connamespace = 'public'::regnamespace and not convalidated`)).rows[0].n
console.log(`  constraints left NOT VALID: ${warnings}`)
await db.exec('vacuum analyze')
lap('vacuum analyze')

console.log('\nAFTER (003..007)')
const after = await timeAll('after (with pg_trgm indexes)', 'after')
const insAfter = await insertBatch('after: 20k event insert')

// the trigram indexes need the extension, so also show the result without them for the ILIKE-heavy queries
const trgm = (await db.query(`select indexname from pg_indexes where indexname like 'ix\\_%\\_trgm'`)).rows.map((r) => r.indexname)
if (trgm.length) {
  for (const n of trgm) await db.exec(`drop index ${n}`)
  await db.exec('analyze')
  const noTrgm = await timeAll('after (without trigram indexes)', 'after')
  after.forEach((a, k) => { a.msNoTrgm = noTrgm[k].ms; a.scansNoTrgm = noTrgm[k].scans })
}

// what does each analytics_events index cost on the write path? (drop it, time the same 20k-row insert, put it back)
const evIdx = (await db.query(`select indexname, indexdef from pg_indexes where schemaname = 'public' and tablename = 'analytics_events' and indexname like 'ix\_%' order by 1`)).rows
const breakdown = []
for (const ix of evIdx) {
  await db.exec(`drop index ${ix.indexname}`)
  breakdown.push([ix.indexname, insAfter - (await insertBatch(`without ${ix.indexname}`))])
  await db.exec(ix.indexdef)
}

const f = (x) => (x < 10 ? x.toFixed(2) : x < 100 ? x.toFixed(1) : x.toFixed(0)).padStart(8)
console.log(`\nResults (median of 4 runs, ms; dataset: ${N.products} products, ${N.orders} orders, ${N.events} events)`)
console.log('group      query'.padEnd(66) + 'before'.padStart(8) + 'after'.padStart(8) + ' no-trgm'.padStart(9) + '   speedup  plan after')
before.forEach((b, k) => {
  const a = after[k]
  const sp = b.ms / a.ms
  console.log(`${b.grp.padEnd(10)} ${b.name.padEnd(54)}${f(b.ms)}${f(a.ms)}${a.msNoTrgm === undefined ? ''.padStart(9) : f(a.msNoTrgm).padStart(9)}   ${(sp >= 1 ? sp.toFixed(1) + 'x faster' : (1 / sp).toFixed(1) + 'x slower').padEnd(12)} ${a.scans.join(', ')}`)
})
console.log(`\nWrite path: 20k analytics events in one transaction  before ${insBefore.toFixed(0)} ms   after ${insAfter.toFixed(0)} ms   (${((insAfter / insBefore - 1) * 100).toFixed(0)}% ${insAfter >= insBefore ? 'slower' : 'faster'})`)
console.log('Write-path cost of each analytics_events index (ms saved on the 20k-row insert when it is absent; noisy, +-15 ms):')
breakdown.forEach(([n, ms]) => console.log(`  ${n.padEnd(58)} ${ms.toFixed(0).padStart(5)} ms`))
console.log(`Total run time ${(((performance.now() - t0) / 1000) | 0)}s. Everything lived in memory and is gone now.`)
await db.close()
