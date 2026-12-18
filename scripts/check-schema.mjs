// Validates db/*.sql against a real Postgres engine (PGlite, in-process, no install needed).
// Applies every migration + the seed, proves the newer migrations are idempotent, proves the upgrade path keeps legacy
// data, then runs behaviour tests (positive AND negative) for every constraint, trigger and view, and finally the
// schema linter. Does NOT touch your Supabase database.   Run: npm run db:check
import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { NOTIFY_ON_STATUS, ORDER_STATUSES, PAYMENT_STATUSES, SOLD_STATUSES, TRANSITIONS } from '../src/lib/constants.js'
import { lintDatabase, printLint } from './lint-schema.mjs'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db')
const files = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()
const sqlOf = (f) => readFileSync(path.join(dir, f), 'utf8')
let failed = 0
const ok = (m) => console.log('  ✓', m)
const bad = (m) => { failed++; console.log('  ✗', m) }

const apply = async (db, list, label) => {
  for (const f of list) {
    try { await db.exec(sqlOf(f)) } catch (e) { bad(`${label} ${f}: ${e.message}`); process.exit(1) }
  }
}

// ---------------------------------------------------------------------------------------------------------------
console.log('Applying migrations')
const db = new PGlite()
await apply(db, files, 'apply')
ok(`${files.join(', ')}`)

// 001 is the baseline and is applied exactly once per database (scripts/migrate.js records it); every later file and
// the seed must be safe to apply again. Compare a fingerprint of the whole schema before and after.
const fingerprint = async (d) => (await d.query(`
  select md5(string_agg(x, E'\\n' order by x)) as h, count(*)::int as n from (
    select 'c ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) || convalidated::text as x from pg_constraint where connamespace = 'public'::regnamespace
    union all select 'i ' || indexdef from pg_indexes where schemaname = 'public'
    union all select 't ' || tgrelid::regclass::text || ' ' || tgname || ' ' || pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
    union all select 'd ' || objoid::text || ' ' || objsubid || ' ' || description from pg_description where classoid = 'pg_class'::regclass
    union all select 'v ' || viewname || ' ' || md5(definition) from pg_views where schemaname = 'public'
    union all select 'f ' || p.proname || coalesce(p.proconfig::text, '') from pg_proc p where p.pronamespace = 'public'::regnamespace
  ) s`)).rows[0]
const before = await fingerprint(db)
console.log('Re-applying everything except 001 (idempotency)')
await apply(db, files.slice(1), 're-apply')
const after = await fingerprint(db)
before.h === after.h ? ok(`schema fingerprint unchanged after the second run (${after.n} objects)`) : bad('second run changed the schema')

const one = async (sql, d = db) => (await d.query(sql)).rows
const expect = async (label, sql, fn, d = db) => { try { const r = await one(sql, d); fn(r) ? ok(label) : bad(label + ' → ' + JSON.stringify(r)) } catch (e) { bad(`${label}: ${e.message}`) } }
const run = async (label, sql, d = db) => { try { await d.exec(sql); ok(label) } catch (e) { bad(`${label}: ${e.message}`) } }
// a negative test must fail AND name the rule that rejected it (constraint / trigger / message fragment)
const mustFail = async (label, sql, rule, d = db) => {
  try { await d.exec(sql); bad(label + ' (should have been rejected)') } catch (e) {
    if (rule && !String(e.message).includes(rule)) bad(`${label}: rejected, but by "${e.message}" instead of ${rule}`)
    else ok(label)
  }
}

// ---------------------------------------------------------------------------------------------------------------
console.log('Seed and baseline integrity')
await expect('19 products, 8 categories, 5 combos', `select (select count(*) from products)::int p, (select count(*) from categories)::int c, (select count(*) from combos)::int b`, (r) => r[0].p === 19 && r[0].c === 8 && r[0].b === 5)
await expect('seed is idempotent (no duplicate rows, second run included)', `select count(*)::int n from products`, (r) => r[0].n === 19)
await expect('every product has stock row', `select count(*)::int n from products p left join inventory i on i.product_id = p.id where i.product_id is null`, (r) => r[0].n === 0)
await expect('every combo slot default is among its options', `select count(*)::int n from combo_slots s where not exists (select 1 from combo_slot_options o where o.slot_id = s.id and o.product_id = s.default_product_id)`, (r) => r[0].n === 0)
await expect('prices stored in paise (Aria 3 = 3890000)', `select price_paise::int v from products where slug='aria-3-seater-sofa'`, (r) => r[0].v === 3890000)
await expect('full-text search works', `select count(*)::int n from products where search @@ plainto_tsquery('simple','sofa')`, (r) => r[0].n >= 4)
await expect('RLS enabled on every public table', `select count(*)::int n from pg_tables t join pg_class c on c.relname = t.tablename where t.schemaname='public' and not c.relrowsecurity`, (r) => r[0].n === 0)
await expect('updated_at trigger fires', `update products set name = name where slug='aria-3-seater-sofa' returning updated_at > created_at as moved`, (r) => r[0].moved === true)
await expect('every constraint is validated (no legacy rows broke a rule)', `select count(*)::int n from pg_constraint where connamespace='public'::regnamespace and not convalidated`, (r) => r[0].n === 0)

// ---------------------------------------------------------------------------------------------------------------
console.log('Reference data equals the backend constants (src/lib/constants.js)')
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
await expect('order_statuses = ORDER_STATUSES', `select code from order_statuses`, (r) => same(r.map((x) => x.code), ORDER_STATUSES))
await expect('payment_statuses = PAYMENT_STATUSES', `select code from payment_statuses`, (r) => same(r.map((x) => x.code), PAYMENT_STATUSES))
await expect('order_status_transitions = TRANSITIONS', `select from_status f, to_status t from order_status_transitions`,
  (r) => same(r.map((x) => `${x.f}>${x.t}`), Object.entries(TRANSITIONS).flatMap(([f, ts]) => ts.map((t) => `${f}>${t}`))))
await expect('is_sold = SOLD_STATUSES', `select code from order_statuses where is_sold`, (r) => same(r.map((x) => x.code), SOLD_STATUSES))
await expect('is_live = every status except cancelled/refunded', `select code from order_statuses where is_live`, (r) => same(r.map((x) => x.code), ORDER_STATUSES.filter((s) => !['cancelled', 'refunded'].includes(s))))
await expect('notify_template = NOTIFY_ON_STATUS', `select code, notify_template t from order_statuses where notify_template is not null`,
  (r) => same(r.map((x) => `${x.code}>${x.t}`), Object.entries(NOTIFY_ON_STATUS).map(([k, v]) => `${k}>${v}`)))

// ---------------------------------------------------------------------------------------------------------------
console.log('Orders: formats, arithmetic, lifecycle, state machine')
let seq = 0
const orderNo = () => `VG-20250101-T${String(++seq).padStart(3, '0')}`
const order = (o = {}) => {
  const sub = o.sub ?? 1000, disc = o.disc ?? 0, ship = o.ship === undefined ? null : o.ship
  const total = o.total ?? sub - disc + (ship ?? 0)
  return `insert into orders (order_no, customer_name, phone, email, address_line1, city, state, pincode, subtotal_paise, discount_paise, coupon_code, shipping_paise, total_paise, status, payment_status${o.cols || ''})
          values ('${o.no || orderNo()}', 'Asha Rao', '${o.phone || '9876543210'}', ${o.email === undefined ? 'null' : `'${o.email}'`}, '12 MG Road', 'Hyderabad', 'Telangana', '500001',
                  ${sub}, ${disc}, ${o.code ? `'${o.code}'` : 'null'}, ${ship}, ${total}, '${o.status || 'pending_payment'}', '${o.pay || 'pending'}'${o.vals || ''});`
}
const item = (no, o = {}) => `insert into order_items (order_id, item_type, product_id, combo_id, name, qty, unit_price_paise, line_total_paise, config)
  select id, '${o.type || 'product'}', ${o.type === 'combo' ? 'null' : o.both ? `(select id from products where sku='VG-0001')` : `(select id from products where sku='VG-0001')`},
         ${o.type === 'combo' || o.both ? `(select id from combos where slug='the-dining-set')` : 'null'}, 'Line', ${o.qty ?? 2}, ${o.unit ?? 500}, ${o.line ?? 1000},
         ${o.config === undefined ? (o.type === 'combo' ? `'[{"productId":"x","qty":1}]'::jsonb` : 'null') : o.config}
  from orders where order_no = '${no}';`
const A = 'VG-20250101-AAAA'
await run('valid order with matching lines and shipping to be confirmed (null) is accepted', order({ no: A, sub: 1000 }) + item(A))
await expect('total with null shipping = subtotal - discount', `select total_paise::int t, shipping_paise s from orders where order_no='${A}'`, (r) => r[0].t === 1000 && r[0].s === null)
await mustFail('order delivery coordinates must be supplied as a pair', order({ cols: ', delivery_latitude', vals: ', 17.385' }), 'ck_orders__delivery_coordinates')
await mustFail('order delivery coordinates stay within valid ranges', order({ cols: ', delivery_latitude, delivery_longitude', vals: ', 17.385, 181' }), 'ck_orders__delivery_coordinates')
await run('order with a coupon discount and a shipping charge is accepted', order({ sub: 5000, disc: 500, code: 'VIDEM10', ship: 150000 }))
await mustFail('rejects total that does not add up', order({ sub: 1000, total: 999 }), 'ck_orders__total_arithmetic')
await mustFail('rejects discount above subtotal', order({ sub: 1000, disc: 2000, code: 'X1X', total: 0 }), 'ck_orders__discount_lte_subtotal')
await mustFail('rejects discount without a coupon code', order({ sub: 1000, disc: 100 }), 'ck_orders__discount_requires_coupon')
await mustFail('rejects negative shipping', order({ sub: 1000, ship: -1, total: 999 }), 'ck_orders__shipping_nonneg')
await mustFail('rejects malformed order number', order({ no: 'T1' }), 'ck_orders__order_no_format')
await mustFail('rejects bad phone on orders', order({ phone: '12345' }), 'ck_orders__phone_format')
await mustFail('rejects bad e-mail on orders', order({ email: 'not-an-email' }), 'ck_orders__email_format')
await mustFail('rejects unknown order status (FK to order_statuses)', order({ status: 'weird' }), 'fk_orders__status')
await mustFail('rejects unknown payment status (FK to payment_statuses)', order({ pay: 'weird' }), 'fk_orders__payment_status')
await mustFail('rejects cancelled order without cancelled_at', order({ status: 'cancelled' }), 'ck_orders__lifecycle_timestamps')
await mustFail('rejects delivered order without delivered_at', order({ status: 'delivered' }), 'ck_orders__lifecycle_timestamps')
await mustFail('rejects cancelled_at on a pending order', order({ cols: ', cancelled_at', vals: ', now()' }), 'ck_orders__lifecycle_timestamps')
await mustFail('rejects confirmed_at before placed_at', order({ status: 'confirmed', cols: ', confirmed_at', vals: ", now() - interval '1 day'" }), 'ck_orders__lifecycle_timestamps')
await run('confirmed order with confirmed_at is accepted', order({ status: 'confirmed', cols: ', confirmed_at', vals: ', now()' }))

await mustFail('rejects order whose subtotal differs from the sum of its lines (checked at commit)', order({ no: 'VG-20250101-BBBB', sub: 999 }) + item('VG-20250101-BBBB'), 'does not equal the sum')
await expect('...and the failed statement batch left no order behind (atomic)', `select count(*)::int n from orders where order_no='VG-20250101-BBBB'`, (r) => r[0].n === 0)
await mustFail('rejects a line whose total is not qty x unit', order({ no: 'VG-20250101-CCCC', sub: 999 }) + item('VG-20250101-CCCC', { line: 999 }), 'ck_order_items__line_total_eq_qty_x_unit')
await mustFail('rejects a line that is both product and combo', order({ no: 'VG-20250101-DDDD' }) + item('VG-20250101-DDDD', { both: true }), 'ck_order_items__item_type_ref')
await mustFail('rejects a product line carrying a combo config', order({ no: 'VG-20250101-EEEE' }) + item('VG-20250101-EEEE', { config: `'[]'::jsonb` }), 'ck_order_items__config_shape')
await mustFail('rejects a combo line without config', order({ no: 'VG-20250101-FFFF' }) + item('VG-20250101-FFFF', { type: 'combo', config: 'null' }), 'ck_order_items__config_shape')
await run('combo line with config array is accepted', order({ no: 'VG-20250101-GGGG' }) + item('VG-20250101-GGGG', { type: 'combo' }))

// state machine
const move = (no, to, extra = '') => `update orders set status = '${to}'${extra} where order_no = '${no}'`
await run('pending_payment -> confirmed is allowed', move(A, 'confirmed'))
await mustFail('confirmed -> delivered skips steps: rejected by the guard trigger', move(A, 'delivered', ', delivered_at = now()'), 'illegal order status transition')
await mustFail('confirmed -> pending_payment goes backwards: rejected', move(A, 'pending_payment'), 'illegal order status transition')
await run('confirmed -> processing -> packed -> out_for_delivery -> delivered', [['processing'], ['packed'], ['out_for_delivery'], ['delivered', ', delivered_at = now()']].map(([s, e]) => move(A, s, e)).join(';'))
await run('delivered -> refunded is allowed', move(A, 'refunded'))
await mustFail('refunded is terminal', move(A, 'delivered', ', delivered_at = now()'), 'illegal order status transition')
await run('cancelling a pending order is allowed', order({ no: 'VG-20250101-HHHH' }) + move('VG-20250101-HHHH', 'cancelled', ', cancelled_at = now()'))
await mustFail('cancelled is terminal', move('VG-20250101-HHHH', 'confirmed'), 'illegal order status transition')
await run('updating other columns of a terminal order is still possible', `update orders set delivery_note = 'x' where order_no = 'VG-20250101-HHHH'`)

await mustFail('history: first row must be pending_payment', `insert into order_status_history (order_id, from_status, to_status) select id, null, 'confirmed' from orders where order_no='${A}'`, 'ck_order_status_history__initial_status')
await run('history: initial row (null -> pending_payment) accepted', `insert into order_status_history (order_id, from_status, to_status) select id, null, 'pending_payment' from orders where order_no='${A}'`)
await mustFail('history: illegal hop pending_payment -> delivered rejected', `insert into order_status_history (order_id, from_status, to_status) select id, 'pending_payment', 'delivered' from orders where order_no='${A}'`, 'fk_order_status_history__from_status_to_status')
await run('history: legal hop accepted', `insert into order_status_history (order_id, from_status, to_status) select id, 'pending_payment', 'confirmed' from orders where order_no='${A}'`)

// ---------------------------------------------------------------------------------------------------------------
console.log('Relations and delete rules')
await run('a sold-once product (SOLD-1) exists', `insert into products (sku, slug, name, category_id, price_paise, mrp_paise) select 'SOLD-1','sold-1','Sold one', id, 500, 500 from categories limit 1;` + order({ no: 'VG-20250101-SOLD' }) + `insert into order_items (order_id, item_type, product_id, name, qty, unit_price_paise, line_total_paise) select o.id, 'product', p.id, 'Sold one', 2, 500, 1000 from orders o, products p where o.order_no='VG-20250101-SOLD' and p.sku='SOLD-1'`)
await mustFail('a product that has been sold cannot be deleted (order_items.product_id RESTRICT)', `delete from products where sku = 'SOLD-1'`, 'fk_order_items__product_id')
await mustFail('a product used as a combo default cannot be deleted (RESTRICT)', `delete from products where sku = 'VG-0001'`, 'fk_combo_slots__default_product_id')
await mustFail('a combo that has been sold cannot be deleted (RESTRICT)', `delete from combos where slug = 'the-dining-set'`, 'fk_order_items__combo_id')
await run('payment row accepted', `insert into payments (order_id, provider_txn_id, amount_paise, status, raw) select id, 'txn-1', 1000, 'success', '{"a":1}'::jsonb from orders where order_no='${A}'`)
await mustFail('payment raw must be a JSON object', `insert into payments (order_id, amount_paise, raw) select id, 1, '[1]'::jsonb from orders where order_no='${A}'`, 'ck_payments__raw_object')
await mustFail('an order with payments cannot be deleted (RESTRICT)', `delete from orders where order_no='${A}'`, 'fk_payments__order_id')
await mustFail('duplicate provider transaction rejected', `insert into payments (order_id, provider_txn_id, amount_paise) select id, 'txn-1', 1 from orders where order_no='${A}'`, 'uq_payments__provider_provider_txn_id')
await run('coupon redemption accepted', `insert into coupon_redemptions (coupon_id, order_id, phone, discount_paise) select c.id, o.id, '9876543210', 1 from coupons c, orders o where c.code='FIRST5' and o.order_no='${A}'`)
await mustFail('a coupon that was redeemed cannot be deleted (RESTRICT)', `delete from coupons where code='FIRST5'`, 'fk_coupon_redemptions__coupon_id')
await mustFail('redemption phone format', `insert into coupon_redemptions (coupon_id, order_id, phone, discount_paise) select c.id, o.id, '123', 1 from coupons c, orders o where c.code='COMBO15' and o.order_no='${A}'`, 'ck_coupon_redemptions__phone_format')
await run('notification accepted', `insert into notifications (order_id, template, to_phone, payload) select id, 'order_confirmed', '9876543210', '{}'::jsonb from orders where order_no='${A}'`)
await mustFail('notification template format', `insert into notifications (template, to_phone) values ('Bad Template', '9876543210')`, 'ck_notifications__template_format')
await mustFail('notification attempts >= 0', `insert into notifications (template, to_phone, attempts) values ('x_y', '9876543210', -1)`, 'ck_notifications__attempts_nonneg')
await mustFail('notification payload must be an object', `insert into notifications (template, to_phone, payload) values ('x_y', '9876543210', '[]'::jsonb)`, 'ck_notifications__payload_object')

// ---------------------------------------------------------------------------------------------------------------
console.log('Inventory and the stock ledger')
await expect('generated qty_available / stock_status: out, low, in', `select (select stock_status from inventory i join products p on p.id=i.product_id where p.slug='ember-lounge-chair') a,
  (select stock_status from inventory i join products p on p.id=i.product_id where p.slug='verona-accent-sofa') b,
  (select stock_status from inventory i join products p on p.id=i.product_id where p.slug='aria-3-seater-sofa') c,
  (select qty_available from inventory i join products p on p.id=i.product_id where p.slug='aria-3-seater-sofa') q`, (r) => r[0].a === 'out' && r[0].b === 'low' && r[0].c === 'in' && r[0].q === 25)
await run('reserving moves availability, backorder keeps status out of "out"', `update inventory set qty_reserved = 24 where product_id = (select id from products where slug='aria-3-seater-sofa')`)
await expect('available = on_hand - reserved, status low', `select qty_available q, stock_status s from inventory where product_id = (select id from products where slug='aria-3-seater-sofa')`, (r) => r[0].q === 1 && r[0].s === 'low')
await run('reset reserved', `update inventory set qty_reserved = 0 where product_id = (select id from products where slug='aria-3-seater-sofa')`)
await mustFail('rejects negative stock', `update inventory set qty_on_hand = -1`, 'ck_inventory__qty_on_hand_nonneg')
await mustFail('rejects reserved above on-hand without backorder', `update inventory set qty_reserved = 99 where product_id = (select id from products where slug='aria-3-seater-sofa')`, 'ck_inventory__reserved_lte_on_hand_unless_backorder')
const mv = (reason, delta, orderId = 'null') => `insert into inventory_movements (product_id, reason, delta, order_id) select id, '${reason}', ${delta}, ${orderId} from products where sku='VG-0002'`
await run('movement reserve +2 / release -2 / sale -2 / return +2 accepted', [mv('reserve', 2), mv('release', -2), mv('sale', -2), mv('return', 2)].join(';'))
await mustFail('movement delta 0 rejected', mv('adjustment', 0), 'ck_inventory_movements__delta_nonzero')
await mustFail('sale must be negative', mv('sale', 2), 'ck_inventory_movements__delta_sign')
await mustFail('reserve must be positive', mv('reserve', -2), 'ck_inventory_movements__delta_sign')
await run('movement may reference an existing order', mv('reserve', 1, `(select id from orders where order_no='${A}')`))
await mustFail('movement referencing a non-existent order rejected (new FK)', mv('reserve', 1, `'00000000-0000-0000-0000-000000000000'`), 'fk_inventory_movements__order_id')
await mustFail('ledger rows are append-only (update refused)', `update inventory_movements set delta = 5 where id = (select min(id) from inventory_movements)`, 'append-only')
await mustFail('audit_log rows are append-only', `insert into audit_log (action, entity) values ('x.y','z'); update audit_log set action = 'q.q'`, 'append-only')
await mustFail('order_status_history rows are append-only', `update order_status_history set note = 'x'`, 'append-only')
await run('... but the admin_id set-null of an FK is allowed', `insert into admin_users (email, password_hash, name) values ('ledger@test.dev','h','L'); insert into audit_log (admin_id, action, entity) select id, 'a.b', 'c' from admin_users where email='ledger@test.dev'; delete from admin_users where email='ledger@test.dev'`)

// ---------------------------------------------------------------------------------------------------------------
console.log('Catalogue formats, uniqueness, categories, combos')
const prod = (o = {}) => `insert into products (sku, slug, name, category_id, price_paise, mrp_paise${o.cols || ''}) select '${o.sku || 'NEW-1'}', '${o.slug ?? 'new-product-1'}', '${o.name || 'New product'}', id, ${o.price ?? 100}, ${o.mrp ?? 200}${o.vals || ''} from categories limit 1`
await run('valid product accepted', prod())
await mustFail('SKU format', prod({ sku: 'a', slug: 'sku-fmt' }), 'ck_products__sku_format')
await mustFail('SKU is unique ignoring case (vg-0001 vs VG-0001)', prod({ sku: 'vg-0001', slug: 'ci-sku' }), 'uq_products__sku_ci')
await mustFail('slug rejects capitals / trailing hyphen', prod({ sku: 'NEW-2', slug: 'Bad-Slug-' }), 'ck_products__slug_format')
await mustFail('slug rejects empty string', prod({ sku: 'NEW-3', slug: '' }), 'ck_products__slug_format')
await mustFail('tone must be #rrggbb', prod({ sku: 'NEW-4', slug: 'tone-4', cols: ', tone', vals: `, '#12'` }), 'ck_products__tone_hex')
await mustFail('specs must be a JSON object', prod({ sku: 'NEW-5', slug: 'specs-5', cols: ', specs', vals: `, '[]'::jsonb` }), 'ck_products__specs_object')
await mustFail('rating must be 0..5', prod({ sku: 'NEW-6', slug: 'rate-6', cols: ', rating_avg', vals: ', 6' }), 'ck_products__rating_range')
await mustFail('name length cap (200)', prod({ sku: 'NEW-7', slug: 'name-7', name: 'x'.repeat(201) }), 'ck_products__text_limits')
await mustFail('rejects MRP below price', `update products set mrp_paise = 1 where slug='aria-3-seater-sofa'`, 'ck_products__mrp_gte_price')
await mustFail('variant name unique ignoring case', `insert into product_variants (product_id, name) select id, 'ivory' from products where slug='aria-3-seater-sofa'`, 'uq_product_variants__product_id_name_ci')
await mustFail('variant swatch must be #rrggbb', `insert into product_variants (product_id, name, swatch_hex) select id, 'Teal', 'teal' from products where slug='aria-3-seater-sofa'`, 'ck_product_variants__swatch_hex')
await mustFail('only one primary image per product', `insert into product_images (product_id, url, is_primary) select id, 'https://x/1.jpg', true from products where slug='aria-3-seater-sofa'; insert into product_images (product_id, url, is_primary) select id, 'https://x/2.jpg', true from products where slug='aria-3-seater-sofa'`, 'uq_product_images__product_id_primary')

await mustFail('category slug format', `insert into categories (slug, name) values ('Bad Slug', 'x')`, 'ck_categories__slug_format')
await run('category tree: A, then B under A', `insert into categories (slug, name) values ('cat-a','A'); insert into categories (slug, name, parent_id) select 'cat-b','B', id from categories where slug='cat-a'`)
await mustFail('category cannot be its own parent', `update categories set parent_id = id where slug='cat-a'`, 'its own parent')
await mustFail('category cycle A -> B -> A rejected by trigger', `update categories set parent_id = (select id from categories where slug='cat-b') where slug='cat-a'`, 'would create a cycle')
await run('re-parenting without a cycle works', `update categories set parent_id = null where slug='cat-b'`)

await mustFail('combo MRP below base price rejected', `update combos set mrp_paise = 1 where slug='the-dining-set'`, 'ck_combos__mrp_gte_base')
await mustFail('combo slug format', `insert into combos (slug, name, base_price_paise, mrp_paise) values ('Bad Slug','x',1,1)`, 'ck_combos__slug_format')
const comboSql = `insert into combos (slug, name, base_price_paise, mrp_paise) values ('t-combo','T combo',100,200);`
const slotSql = `insert into combo_slots (combo_id, label, default_product_id, qty) select cb.id, 'Sofa', p.id, 1 from combos cb, products p where cb.slug='t-combo' and p.sku='VG-0001';`
const optSql = (sku) => `insert into combo_slot_options (slot_id, product_id) select s.id, p.id from combo_slots s join combos cb on cb.id=s.combo_id, products p where cb.slug='t-combo' and p.sku='${sku}';`
await mustFail('slot whose default is not among its options is rejected at commit', comboSql + slotSql, 'must list its default product')
await mustFail('slot with options that exclude the default is rejected', comboSql + slotSql + optSql('VG-0002'), 'must list its default product')
await run('admin flow: slot first, options right after, same transaction', comboSql + slotSql + optSql('VG-0001') + optSql('VG-0002'))
await mustFail('removing the default option alone is rejected', `delete from combo_slot_options where product_id = (select id from products where sku='VG-0001') and slot_id in (select s.id from combo_slots s join combos cb on cb.id=s.combo_id where cb.slug='t-combo')`, 'must list its default product')
await mustFail('switching the default to a non-option product is rejected', `update combo_slots set default_product_id = (select id from products where sku='VG-0003') where combo_id = (select id from combos where slug='t-combo')`, 'must list its default product')
await run('switching the default to another option is fine', `update combo_slots set default_product_id = (select id from products where sku='VG-0002') where combo_id = (select id from combos where slug='t-combo')`)
await run('admin rewrite: delete all slots (cascade) and insert new ones in one transaction', `delete from combo_slots where combo_id = (select id from combos where slug='t-combo');` + slotSql + optSql('VG-0001'))
await run('deleting a combo cascades its slots and options without tripping the trigger', `delete from combos where slug='t-combo'`)

// ---------------------------------------------------------------------------------------------------------------
console.log('Coupons, delivery, customers, carts, analytics, import, settings')
await mustFail('rejects duplicate coupon code (case-insensitive)', `insert into coupons (code, discount_type, value) values ('videm10','percent',5)`, 'uq_coupons__code_upper')
await mustFail('rejects percent coupon over 100', `insert into coupons (code, discount_type, value) values ('BIG','percent',150)`, 'ck_coupons__percent_max_100')
await mustFail('rejects coupon code with spaces', `insert into coupons (code, discount_type, value) values ('A B C','percent',5)`, 'ck_coupons__code_format')
await mustFail('rejects coupon rules that are not an object', `insert into coupons (code, discount_type, value, rules) values ('RULES1','percent',5,'[]'::jsonb)`, 'ck_coupons__rules_object')
await mustFail('rejects negative used_count', `insert into coupons (code, discount_type, value, used_count) values ('USED1','percent',5,-1)`, 'ck_coupons__used_count_nonneg')
await mustFail('rejects coupon ending before it starts', `insert into coupons (code, discount_type, value, starts_at, ends_at) values ('WIN1','percent',5, now(), now() - interval '1 day')`, 'ck_coupons__window_order')
await run('valid coupon with window and limits accepted', `insert into coupons (code, discount_type, value, starts_at, ends_at, usage_limit_total, rules) values ('OK-1','percent',5, now(), now() + interval '1 day', 10, '{"categories":["sofas"]}')`)
await mustFail('rejects bad pincode', `insert into delivery_zone_pincodes (pincode, zone_id) select '012345', id from delivery_zones limit 1`, 'ck_delivery_zone_pincodes__pincode_format')
await mustFail('zone: est_days_min must not exceed est_days_max', `update delivery_zones set est_days_min = 9, est_days_max = 3 where zone_type='within'`, 'ck_delivery_zones__est_days_range')
await mustFail('zone: radius must be positive', `update delivery_zones set radius_km = 0 where zone_type='within'`, 'ck_delivery_zones__radius_positive')
await mustFail('rejects bad phone', `insert into customers (name, phone) values ('x','12345')`, 'ck_customers__phone_format')
await mustFail('rejects bad customer e-mail', `insert into customers (name, phone, email) values ('x','9876500000','nope')`, 'ck_customers__email_format')
await mustFail('rejects bad admin e-mail', `insert into admin_users (email, password_hash, name) values ('nope','h','n')`, 'ck_admin_users__email_format')
await mustFail('rejects duplicate admin e-mail ignoring case', `insert into admin_users (email, password_hash, name) values ('A@x.io','h','n'), ('a@X.io','h','n')`, 'uq_admin_users__email_lower')
await mustFail('cart items must be an array', `insert into carts (visitor_id, items) values ('visitor-0001', '{}'::jsonb)`, 'ck_carts__items_array')
await mustFail('cart visitor id format', `insert into carts (visitor_id) values ('short')`, 'ck_carts__visitor_id_format')
await mustFail('one active cart per visitor', `insert into carts (visitor_id) values ('visitor-0002'); insert into carts (visitor_id) values ('visitor-0002')`, 'uq_carts__visitor_id_active')
await run('upsert on the active-cart index still works (ON CONFLICT used by the API)', `insert into carts (visitor_id, item_count) values ('visitor-0003', 1) on conflict (visitor_id) where status = 'active' do update set item_count = excluded.item_count`)
await mustFail('analytics props must be an object', `insert into analytics_events (visitor_id, event_type, props) values ('visitor-0001','page_view','[]'::jsonb)`, 'ck_analytics_events__props_object')
await mustFail('analytics visitor id format', `insert into analytics_events (visitor_id, event_type) values ('x','page_view')`, 'ck_analytics_events__visitor_id_format')
await mustFail('analytics event type', `insert into analytics_events (visitor_id, event_type) values ('visitor-0001','weird')`, 'ck_analytics_events__event_type')
await mustFail('session last_seen before start rejected', `insert into analytics_sessions (visitor_id, started_at, last_seen_at) values ('visitor-0001', now(), now() - interval '1 hour')`, 'ck_analytics_sessions__seen_after_start')
await mustFail('session ip_hash must be 32 hex chars', `insert into analytics_sessions (visitor_id, ip_hash) values ('visitor-0001', 'raw-ip-1.2.3.4')`, 'ck_analytics_sessions__ip_hash_format')
await run('valid session + event accepted', `insert into analytics_sessions (visitor_id, ip_hash) values ('visitor-0001', 'abcdef0123456789abcdef0123456789'); insert into analytics_events (visitor_id, event_type, session_id, props) select 'visitor-0001','page_view', id, '{"a":1}' from analytics_sessions where visitor_id='visitor-0001'`)
await mustFail('import batch: ok + error rows cannot exceed total', `insert into import_batches (total_rows, ok_rows, error_rows) values (5, 4, 4)`, 'ck_import_batches__row_counts')
await mustFail('import batch: applied needs applied_at', `insert into import_batches (status) values ('applied')`, 'ck_import_batches__applied_at')
await mustFail('settings key format', `insert into settings (key, value) values ('Bad Key', '1')`, 'ck_settings__key_format')
await run('settings accepts JSON null and objects', `insert into settings (key, value) values ('probe.null', 'null'), ('probe.obj', '{"a":[1,2]}')`)
await mustFail('rejects order item with no product/combo', order({ no: 'VG-20250101-IIII' }) + `insert into order_items (order_id, item_type, name, qty, unit_price_paise, line_total_paise) select id,'product','x',1,1,1 from orders where order_no='VG-20250101-IIII'`, 'ck_order_items__item_type_ref')

// ---------------------------------------------------------------------------------------------------------------
console.log('Read models (views)')
await expect('v_product_catalog: 19 rows, Aria 3 has 26.5% off and 25 in stock', `select count(*)::int n, max(discount_pct) filter (where slug='aria-3-seater-sofa') d, max(qty_available) filter (where slug='aria-3-seater-sofa') q,
  max(stock_status) filter (where slug='ember-lounge-chair') e, bool_and(is_visible) filter (where status = 'active') vis from v_product_catalog where sku like 'VG-%'`, (r) => r[0].n === 19 && Number(r[0].d) === 26.5 && r[0].q === 25 && r[0].e === 'out' && r[0].vis)
await expect('v_category_overview: sofas has 4 active products', `select active_product_count a from v_category_overview where slug='sofas'`, (r) => r[0].a === 4)
await expect('v_combo_overview: 5 seeded combos with slots, all available', `select count(*)::int n, bool_and(is_available) av, min(slot_count)::int s from v_combo_overview where slug in ('the-living-room-suite','the-dining-set','the-bedroom-nocturne','the-media-lounge') or true`, (r) => r[0].n >= 5 && r[0].av && r[0].s >= 1)
await expect('v_inventory_status: out and low are flagged', `select count(*) filter (where stock_status='out')::int o, count(*) filter (where stock_status='low')::int l, count(*) filter (where needs_attention)::int a from v_inventory_status where sku like 'VG-%'`, (r) => r[0].o === 1 && r[0].l === 1 && r[0].a === 2)
await expect('v_order_summary: item_count, status label, latest payment', `select item_count, status_label, latest_payment_status p, shipping_to_be_confirmed s, last_notification_status n from v_order_summary where order_no='${A}'`, (r) => r[0].item_count === 2 && r[0].status_label === 'Refunded' && r[0].p === 'success' && r[0].s === true && r[0].n === 'queued')
await expect('v_order_detail: items / history / payments / notifications arrays', `select jsonb_array_length(items) i, jsonb_array_length(status_history) h, jsonb_array_length(payments) p, jsonb_array_length(notifications) n from v_order_detail where order_no='${A}'`, (r) => r[0].i === 1 && r[0].h === 2 && r[0].p === 1 && r[0].n === 1)
await expect('v_coupon_performance: redemption counted, lifecycle live, drift flagged', `select redemption_count r, lifecycle_state s, counter_in_sync c from v_coupon_performance where code='FIRST5'`, (r) => r[0].r === 1 && r[0].s === 'live' && r[0].c === false)
await expect('v_customer_summary is queryable', `select count(*)::int n from v_customer_summary`, (r) => r[0].n >= 0)
await run('v_daily_sales groups by India-time day (20:00 UTC on 10 March is 11 March IST)', order({ no: 'VG-20250310-DAYX', status: 'confirmed', cols: ', placed_at, confirmed_at', vals: `, '2025-03-10 20:00:00+00', '2025-03-10 20:05:00+00'` }))
await expect('...day = 2025-03-11, revenue counted', `select day::text d, revenue_paise::int r, sold_orders::int s from v_daily_sales where day = '2025-03-11'`, (r) => r[0] && r[0].d === '2025-03-11' && r[0].r === 1000 && r[0].s === 1)
await expect('v_product_funnel keeps old columns and products without events', `select count(*)::int n, sum(views)::int v from v_product_funnel`, (r) => r[0].n >= 19)
await run('idle cart appears in v_abandoned_carts with idle minutes', `update carts set item_count = 2, subtotal_paise = 100 where visitor_id='visitor-0003'; alter table carts disable trigger trg_carts_updated; update carts set updated_at = now() - interval '3 hours' where visitor_id='visitor-0003'; alter table carts enable trigger trg_carts_updated`)
await expect('...idle_minutes >= 180', `select idle_minutes m from v_abandoned_carts where visitor_id='visitor-0003'`, (r) => r[0] && r[0].m >= 180)

// ---------------------------------------------------------------------------------------------------------------
console.log('Customer accounts (008/009): identities, sessions, codes, addresses, wishlist, erasure')
const cust = (phone) => `insert into customers (name, phone, email, account_status, registered_at) values ('Reg ${phone}', '${phone}', 'reg${phone}@example.com', 'active', now())`
const SHA = 'a'.repeat(64)
const HASH = '$2a$04$' + 'x'.repeat(53)
const ACTIVE1 = `from customers where phone = '9100000001' and account_status = 'active'`
await run('registered customer can share a phone with a guest row (uniqueness applies to guests only)', `insert into customers (name, phone) values ('Guest G', '9100000001'); ${cust('9100000001')}`)
await mustFail('two guest rows with the same phone are rejected', `insert into customers (name, phone) values ('Guest H', '9100000001')`, 'uq_customers__phone_guest')
await run('guest upsert by phone still works (ON CONFLICT on the partial unique index)', `insert into customers (name, phone) values ('Guest G2', '9100000001') on conflict (phone) where account_status = 'guest' do update set name = excluded.name`)
await mustFail('account_status must be a known value', `insert into customers (name, phone, account_status) values ('x', '9100000002', 'vip')`, 'ck_customers__account_status')
await mustFail('an active customer needs registered_at', `insert into customers (name, phone, account_status) values ('x', '9100000003', 'active')`, 'ck_customers__lifecycle')
await mustFail('a guest cannot carry registered_at', `insert into customers (name, phone, registered_at) values ('x', '9100000004', now())`, 'ck_customers__lifecycle')
await mustFail('a deactivated customer needs deactivated_at', `${cust('9100000005')}; update customers set account_status = 'deactivated' where phone = '9100000005' and account_status = 'active'`, 'ck_customers__lifecycle')
await mustFail('real phones must still look like a mobile number', `insert into customers (name, phone) values ('x', '12345')`, 'ck_customers__phone_format')
const idn = (phone, kind, ident, pw, ver = 'null') => `insert into customer_identities (customer_id, kind, identifier, password_hash, verified_at) select id, '${kind}', '${ident}', ${pw ? `'${HASH}'` : 'null'}, ${ver} from customers where phone = '${phone}' and account_status = 'active'`
await run('e-mail identity with a password hash and a verified phone identity are accepted', idn('9100000001', 'email', 'reg1@example.com', true) + ';' + idn('9100000001', 'phone', '9100000001', false, 'now()'))
await mustFail('identifier is unique per kind', `${cust('9100000006')}; ` + idn('9100000006', 'email', 'reg1@example.com', true), 'uq_customer_identities__kind_identifier')
await mustFail('a customer has at most one identity per kind', idn('9100000001', 'email', 'second@example.com', true), 'uq_customer_identities__customer_id_kind')
await mustFail('e-mail identity must carry a password hash', `${cust('9100000007')}; ` + idn('9100000007', 'email', 'nopw@example.com', false), 'ck_customer_identities__password_by_kind')
await mustFail('phone identity must not carry a password hash', `${cust('9100000008')}; ` + idn('9100000008', 'phone', '9100000008', true), 'ck_customer_identities__password_by_kind')
await mustFail('e-mail identifier must be lower-case and well formed', `${cust('9100000009')}; ` + idn('9100000009', 'email', 'Upper@Example.com', true), 'ck_customer_identities__identifier_format')
await mustFail('phone identifier must be a mobile number', `${cust('9100000010')}; ` + idn('9100000010', 'phone', '12345', false), 'ck_customer_identities__identifier_format')
const sess = (o = {}) => `insert into customer_sessions (customer_id, family_id, token_hash, auth_method, expires_at${o.cols || ''}) select id, gen_random_uuid(), '${o.hash || SHA}', '${o.method || 'password'}', now() + interval '30 days'${o.vals || ''} ${ACTIVE1}`
await run('refresh session accepted', sess())
await run('Google refresh session accepted', sess({ hash: 'd'.repeat(64), method: 'google' }))
await mustFail('a refresh token hash is unique', sess(), 'uq_customer_sessions__token_hash')
await mustFail('token_hash must be 64 hex characters (a raw token cannot be stored)', sess({ hash: 'plain-token' }), 'ck_customer_sessions__token_hash_format')
await mustFail('unknown auth method rejected', sess({ hash: 'b'.repeat(64), method: 'magic' }), 'ck_customer_sessions__auth_method')
await mustFail('revoked_at needs a revoked_reason', sess({ hash: 'c'.repeat(64), cols: ', revoked_at', vals: ', now()' }), 'ck_customer_sessions__revoked_reason')
const otp = (o = {}) => `insert into customer_otp_challenges (purpose, phone, customer_id, code_hash, attempts, max_attempts, expires_at) values ('${o.purpose || 'login'}', '9100000001', null, '${o.hash || SHA}', ${o.attempts ?? 0}, 5, now() + interval '5 minutes')`
await run('login OTP challenge accepted', otp())
await run('verify_phone challenge with a customer accepted', `insert into customer_otp_challenges (purpose, phone, customer_id, code_hash, expires_at) select 'verify_phone', '9100000001', id, '${'d'.repeat(64)}', now() + interval '5 minutes' ${ACTIVE1}`)
await mustFail('verify_phone challenge needs a customer', otp({ purpose: 'verify_phone' }), 'ck_customer_otp_challenges__verify_needs_customer')
await mustFail('attempts cannot exceed max_attempts', otp({ attempts: 6 }), 'ck_customer_otp_challenges__attempts')
await mustFail('a plain 6-digit code cannot be stored (hash format)', otp({ hash: '123456' }), 'ck_customer_otp_challenges__code_hash_format')
const reset = `insert into customer_password_resets (customer_id, token_hash, expires_at) select id, '${SHA}', now() + interval '30 minutes' ${ACTIVE1}`
await run('password reset token accepted', reset)
await mustFail('a reset token hash is unique', reset, 'uq_customer_password_resets__token_hash')
const adr = (label, def, pin = '500001') => `insert into customer_addresses (customer_id, label, name, phone, line1, city, state, pincode, is_default) select id, '${label}', 'Asha', '9876543210', '12 MG Road', 'Hyderabad', 'Telangana', '${pin}', ${def} ${ACTIVE1}`
await run('address accepted (default)', adr('Home', true))
const adrPin = (latitude, longitude) => `insert into customer_addresses (customer_id, label, name, phone, line1, city, state, pincode, latitude, longitude) select id, 'Pinned', 'Asha', '9876543210', '12 MG Road', 'Hyderabad', 'Telangana', '500001', ${latitude}, ${longitude} ${ACTIVE1}`
await run('customer delivery pin with valid coordinates is accepted', adrPin('17.385', '78.4867'))
await mustFail('customer delivery coordinates must be supplied as a pair', adrPin('17.385', 'null'), 'ck_customer_addresses__coordinates')
await mustFail('customer delivery coordinates stay within valid ranges', adrPin('91', '78.4867'), 'ck_customer_addresses__coordinates')
await mustFail('only one default address per customer', adr('Work', true), 'uq_customer_addresses__customer_id_default')
await mustFail('address labels are unique per customer ignoring case', adr('HOME', false), 'uq_customer_addresses__customer_id_label_ci')
await mustFail('address pincode format', adr('Farm', false, '012345'), 'ck_customer_addresses__pincode_format')
await run('a second non-default address is fine', adr('Work', false))
const wish = `insert into wishlist_items (customer_id, product_id) select c.id, p.id from customers c, products p where c.phone = '9100000001' and c.account_status = 'active' and p.sku = 'VG-0001'`
await run('wishlist row accepted', wish)
await mustFail('a product can be on a customer wishlist only once', wish, 'uq_wishlist_items__customer_id_product_id')
await run('security event accepted', `insert into customer_security_events (customer_id, event, detail) select id, 'login_success', '{"n":1}' ${ACTIVE1}`)
await mustFail('security events are append-only', `update customer_security_events set event = 'logout'`, 'append-only')
await mustFail('security event names are a closed list', `insert into customer_security_events (event) values ('hacked')`, 'ck_customer_security_events__event')
await run('a cart can be linked to a customer', `insert into carts (visitor_id, customer_id) select 'visitor-acct-1', id ${ACTIVE1}`)
await expect('v_customer_account shows the account, its logins, address and wishlist counts', `select account_status s, phone_verified pv, has_password_login hp, email_verified ev, address_count a, wishlist_count w, is_registered r from v_customer_account where phone = '9100000001' and account_status = 'active'`,
  (r) => r[0] && r[0].s === 'active' && r[0].pv === true && r[0].hp === true && r[0].ev === false && r[0].a === 3 && r[0].w === 1 && r[0].r === true)
// erasure
await run('an order of the account (for the erasure test)', order({ no: 'VG-20250101-ERAS', sub: 1000, cols: ', delivery_latitude, delivery_longitude', vals: ', 17.385, 78.4867' }) + `update orders set customer_id = (select id ${ACTIVE1}) where order_no = 'VG-20250101-ERAS'`)
await run('fn_anonymise_customer erases identity data and keeps the order', `select fn_anonymise_customer((select id ${ACTIVE1}))`)
await expect('...customer blanked, status anonymised, phone replaced, consent withdrawn', `select name, email, account_status s, phone like 'erased-%' p, whatsapp_opt_in w, marketing_opt_in m from customers where account_status = 'anonymised'`,
  (r) => r.length === 1 && r[0].name === 'Erased customer' && r[0].email === null && r[0].p === true && r[0].w === false && r[0].m === false)
await expect('...identities, sessions, codes, resets, addresses and wishlist are gone', `select (select count(*) from customer_identities where identifier = 'reg1@example.com')::int i, (select count(*) from customer_sessions where token_hash = '${SHA}')::int s,
  (select count(*) from customer_otp_challenges where code_hash = '${'d'.repeat(64)}')::int o, (select count(*) from customer_password_resets)::int r, (select count(*) from customer_addresses)::int a, (select count(*) from wishlist_items)::int w`,
  (r) => Object.values(r[0]).every((n) => n === 0))
await expect('...the order row is kept (accounting) with its amounts', `select total_paise::int t, customer_name n from orders where order_no = 'VG-20250101-ERAS'`, (r) => r[0].t === 1000 && r[0].n === 'Asha Rao')
await run('...optional order redaction clears contact, address text and map pins', `select fn_anonymise_customer((select id from customers where account_status = 'anonymised'), true)`)
await expect('...redacted snapshot', `select customer_name n, phone p, address_line1 a, total_paise::int t, delivery_latitude, delivery_longitude from orders where order_no = 'VG-20250101-ERAS'`, (r) => r[0].n === 'Erased customer' && r[0].p === '6000000000' && r[0].a === 'Erased' && r[0].t === 1000 && r[0].delivery_latitude === null && r[0].delivery_longitude === null)
await mustFail('anonymising an unknown customer is an error', `select fn_anonymise_customer(gen_random_uuid())`, 'not found')
await mustFail('an anonymised phone placeholder cannot be used by a live customer', `insert into customers (name, phone) values ('x', 'erased-${'0'.repeat(32)}')`, 'ck_customers__phone_format')

// ---------------------------------------------------------------------------------------------------------------
console.log('Supabase safety (simulated anon / authenticated roles with Supabase-style default grants)')
{
  const s = new PGlite()
  await s.exec(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`)
  await apply(s, files, 'supabase-sim')
  await expect('anon / authenticated / PUBLIC hold no privilege on any table, view or sequence', `select count(*)::int n from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated','PUBLIC')`, (r) => r[0].n === 0, s)
  await expect('... nor on any function', `select count(*)::int n from information_schema.role_routine_grants where routine_schema='public' and grantee in ('anon','authenticated','PUBLIC')`, (r) => r[0].n === 0, s)
  await s.exec(`create table future_probe (id int primary key); create view future_view as select 1 as x; create sequence future_seq; create function future_fn() returns int language sql as 'select 1';`)
  await expect('objects created by later migrations start with no anon / authenticated grants', `select count(*)::int n from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated') and table_name in ('future_probe','future_view','future_seq')`, (r) => r[0].n === 0, s)
  await expect('... and no function grant', `select count(*)::int n from information_schema.role_routine_grants where routine_schema='public' and grantee in ('anon','authenticated','PUBLIC') and routine_name = 'future_fn'`, (r) => r[0].n === 0, s)
  await expect('a table created later gets RLS from the DDL event trigger', `select relrowsecurity r from pg_class where relname='future_probe'`, (r) => r[0].r === true, s)
  const l = await lintDatabase(s)
  l.errors.filter((e) => /^\[(privilege|rls)\]/.test(e)).length === 0 ? ok('linter privilege / RLS rules pass on the simulated Supabase database') : bad(l.errors.join('; '))
  await s.close()
}
await expect('every view is security_invoker', `select count(*)::int n from pg_class where relnamespace='public'::regnamespace and relkind='v' and not coalesce(reloptions @> array['security_invoker=true'], false)`, (r) => r[0].n === 0)
await expect('no SECURITY DEFINER function exists', `select count(*)::int n from pg_proc where pronamespace='public'::regnamespace and prosecdef`, (r) => r[0].n === 0)

// ---------------------------------------------------------------------------------------------------------------
console.log('Search indexes (pg_trgm present, as on Supabase)')
{
  const t = new PGlite({ extensions: { pg_trgm } })
  await apply(t, files, 'trgm')
  await expect('7 trigram GIN indexes are created when pg_trgm is available', `select count(*)::int n from pg_indexes where schemaname='public' and indexname like 'ix\\_%\\_trgm'`, (r) => r[0].n === 7, t)
  await t.exec('set enable_seqscan = off')
  await expect('ILIKE %text% on products.name can use ix_products__name_trgm', `explain select * from products where name ilike '%sofa%'`, (r) => r.map((x) => x['QUERY PLAN']).join('\n').includes('ix_products__name_trgm'), t)
  await expect('LIKE on orders.phone can use ix_orders__phone_trgm', `explain select * from orders where phone like '%98765%'`, (r) => r.map((x) => x['QUERY PLAN']).join('\n').includes('ix_orders__phone_trgm'), t)
  await t.close()
}
await expect('without pg_trgm the migration still succeeded and creates no trigram index', `select count(*)::int n from pg_indexes where schemaname='public' and indexname like 'ix\\_%\\_trgm'`, (r) => r[0].n === 0)

// ---------------------------------------------------------------------------------------------------------------
console.log('Upgrade path: a database that already holds 001 + data receives 003..009')
{
  const u = new PGlite()
  await apply(u, files.slice(0, 2), 'upgrade-base')
  await u.exec(`
    insert into customers (name, phone, email) values ('Legacy', '9000000001', 'not-an-email');          -- breaks a NEW rule on purpose
    insert into orders (order_no, customer_name, phone, address_line1, city, state, pincode, subtotal_paise, total_paise, status, payment_status)
      values ('VG-20240101-OLD1','Legacy','9000000001','a','c','s','500001',1000,1000,'confirmed','paid');
    insert into order_items (order_id, item_type, product_id, name, qty, unit_price_paise, line_total_paise)
      select o.id, 'product', p.id, 'Aria', 1, 1000, 1000 from orders o, products p where o.order_no='VG-20240101-OLD1' and p.sku='VG-0001';
    insert into inventory_movements (product_id, delta, reason, order_id) select p.id, -1, 'sale', o.id from products p, orders o where p.sku='VG-0001' and o.order_no='VG-20240101-OLD1';
  `)
  const rest = files.filter((f) => !/^00[12]_/.test(f))
  await apply(u, rest, 'upgrade')
  await expect('legacy rows survive untouched', `select (select count(*) from orders)::int o, (select count(*) from order_items)::int i, (select count(*) from customers)::int c, (select count(*) from inventory_movements)::int m`, (r) => r[0].o === 1 && r[0].i === 1 && r[0].c === 1 && r[0].m === 19, u)
  await expect('the rule that legacy data breaks is left NOT VALID instead of failing the migration', `select convalidated v from pg_constraint where conname='ck_customers__email_format'`, (r) => r[0].v === false, u)
  await mustFail('...yet it is enforced for every new write immediately', `insert into customers (name, phone, email) values ('New', '9000000002', 'also-bad')`, 'ck_customers__email_format', u)
  await run('...and validates once the data is fixed', `update customers set email = null where phone='9000000001'; alter table customers validate constraint ck_customers__email_format`, u)
  await expect('old auto-named constraints and indexes were renamed, none left', `select count(*)::int n from pg_constraint where connamespace='public'::regnamespace and contype in ('p','f','u','c') and conname !~ '^(pk|fk|uq|ck)_'`, (r) => r[0].n === 0, u)
  await expect('the 001 index names are gone (replaced or renamed)', `select count(*)::int n from pg_indexes where schemaname='public' and indexname in ('orders_phone_idx','products_category_idx','analytics_events_type_time_idx','carts_one_active_per_visitor')`, (r) => r[0].n === 0, u)
  const l = await lintDatabase(u)
  l.errors.length === 0 ? ok('upgraded database passes the linter') : bad('upgraded database lint: ' + l.errors.join('; '))
  await u.close()
}

// ---------------------------------------------------------------------------------------------------------------
console.log('Linter catches violations (negative tests, rolled back)')
{
  class Rollback extends Error {}
  const expectRules = async (label, ddl, rules) => {
    let got = []
    try {
      await db.transaction(async (tx) => {
        await tx.exec(ddl)
        got = (await lintDatabase(tx)).errors
        throw new Rollback()
      })
    } catch (e) { if (!(e instanceof Rollback)) { bad(`${label}: ${e.message}`); return } }
    const missing = rules.filter((r) => !got.some((g) => g.startsWith(`[${r}]`)))
    missing.length ? bad(`${label}: linter did not report ${missing.join(', ')} (got ${got.length} errors)`) : ok(label)
  }
  await expectRules('table without PK / RLS / comments', `create table zz_bad (a int); alter table zz_bad disable row level security`, ['pk', 'rls', 'comment'])
  await expectRules('unindexed foreign key + badly named constraints and indexes', `create table zz_p (id uuid primary key); create table zz_c (id uuid, p uuid references zz_p(id), n int check (n > 0)); create index zz_c_idx on zz_c (n)`, ['fk-index', 'naming'])
  await expectRules('timestamp without time zone, text primary key', `create table zz_t (k text primary key, ts timestamp)`, ['timestamp', 'text-pk'])
  await expectRules('updated_at column without trigger', `create table zz_u (id int primary key, updated_at timestamptz)`, ['updated-at'])
  await expectRules('view without security_invoker', `create view v_zz as select 1 as x`, ['view'])
  await expectRules('SECURITY DEFINER function without search_path', `create function fn_zz() returns int language sql security definer as 'select 1'`, ['function'])
}

// ---------------------------------------------------------------------------------------------------------------
console.log('Schema lint on the final database')
const lint = await lintDatabase(db)
printLint(lint) ? ok('lint clean') : bad('schema lint found problems')

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll schema checks passed')
process.exit(failed ? 1 : 0)
