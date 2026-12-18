import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { ids, setup } from './helpers.js'

let t, P
const q = (sql, params) => t.db.query(sql, params)

before(async () => {
  t = await setup()
  P = await ids(t.request, 'aria-3-seater-sofa', 'milano-l-shape-sofa', 'verona-accent-sofa', 'luna-coffee-table', 'marlo-glass-coffee-table', 'halo-floor-lamp', 'kyoto-king-bed', 'ember-lounge-chair', 'torcello-dining-chair', 'cora-accent-chair')
})
after(() => t.db.close())

const combo = async (slug) => (await t.request.get(`/api/combos/${slug}`)).body
const slotId = (c, label) => c.slots.find((s) => s.label === label).id

describe('catalogue', () => {
  test('lists products with storefront shape, rupees and stock states', async () => {
    const r = await t.request.get('/api/products?limit=60')
    assert.equal(r.status, 200)
    assert.equal(r.body.total, 19)
    const aria = r.body.items.find((p) => p.slug === 'aria-3-seater-sofa')
    assert.deepEqual([aria.price, aria.mrp, aria.category, aria.stock, aria.tag], [38900, 52900, 'sofas', 'in', 'Bestseller'])
    assert.equal(r.body.items.find((p) => p.slug === 'verona-accent-sofa').stock, 'low')
    assert.equal(r.body.items.find((p) => p.slug === 'ember-lounge-chair').stock, 'out')
  })

  test('filters: category, price range, search, inStock, sort', async () => {
    assert.equal((await t.request.get('/api/products?category=sofas')).body.total, 4)
    const range = await t.request.get('/api/products?min=20000&max=30000&sort=low')
    assert.ok(range.body.items.every((p) => p.price >= 20000 && p.price <= 30000))
    const prices = range.body.items.map((p) => p.price)
    assert.deepEqual(prices, [...prices].sort((a, b) => a - b))
    assert.ok((await t.request.get('/api/products?q=velvet')).body.total >= 3)
    assert.equal((await t.request.get('/api/products?inStock=true')).body.items.some((p) => p.slug === 'ember-lounge-chair'), false)
    const high = (await t.request.get('/api/products?sort=high&limit=3')).body.items.map((p) => p.price)
    assert.deepEqual(high, [...high].sort((a, b) => b - a))
  })

  test('ids filter returns exactly the listed active products (guest wishlist) and rejects bad ids', async () => {
    const both = `${P['aria-3-seater-sofa']},${P['kyoto-king-bed']}`
    const r = await t.request.get(`/api/products?ids=${both}&limit=60`)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.items.map((p) => p.slug).sort(), ['aria-3-seater-sofa', 'kyoto-king-bed'])
    assert.equal((await t.request.get('/api/products?ids=00000000-0000-4000-8000-000000000000')).body.total, 0)
    assert.equal((await t.request.get('/api/products?ids=not-a-uuid')).status, 400)
  })

  test('product detail includes finishes, specs, related and combos', async () => {
    const r = await t.request.get('/api/products/aria-3-seater-sofa')
    assert.equal(r.body.finishes.length, 4)
    assert.equal(r.body.finishes[0].name, 'Original')
    assert.ok(r.body.specs.warranty)
    assert.ok(r.body.related.length > 0 && r.body.related.every((p) => p.slug !== 'aria-3-seater-sofa'))
    assert.ok(r.body.combos.some((c) => c.slug === 'the-living-room-suite'))
    assert.equal((await t.request.get('/api/products/nope')).status, 404)
  })

  test('combos mirror the storefront slots/options/default/qty', async () => {
    const c = await combo('the-dining-set')
    assert.equal(c.basePrice, 62400)
    const chairs = c.slots.find((s) => s.label === 'Chairs × 4')
    assert.equal(chairs.qty, 4)
    assert.equal(chairs.default, P['torcello-dining-chair'])
    assert.equal(chairs.options.length, 3)
  })
})

describe('combo swap pricing: base + sum((chosen - default) x qty)', () => {
  test('default picks cost the base price', async () => {
    const r = await t.request.post('/api/combos/the-living-room-suite/quote').send({ picks: {} })
    assert.equal(r.status, 200)
    assert.equal(r.body.originalPrice, 51500)
    assert.equal(r.body.finalPrice, 51500)
    assert.equal(r.body.delta, 0)
  })

  test('swap UP (sofa -> Milano, table -> Marlo)', async () => {
    const c = await combo('the-living-room-suite')
    const r = await t.request.post('/api/combos/the-living-room-suite/quote').send({ picks: { [slotId(c, 'Sofa')]: P['milano-l-shape-sofa'], [slotId(c, 'Coffee table')]: P['marlo-glass-coffee-table'] } })
    assert.equal(r.body.finalPrice, 51500 + (64900 - 38900) + (15600 - 11800))
    const sofa = r.body.lines.find((l) => l.label === 'Sofa')
    assert.deepEqual([sofa.delta, sofa.changed], [26000, true])
  })

  test('swap DOWN gives a negative delta', async () => {
    const c = await combo('the-living-room-suite')
    const r = await t.request.post('/api/combos/the-living-room-suite/quote').send({ picks: { [slotId(c, 'Sofa')]: P['verona-accent-sofa'] } })
    assert.equal(r.body.finalPrice, 51500 - (38900 - 27500))
    assert.equal(r.body.lines.find((l) => l.label === 'Sofa').delta, -11400)
  })

  test('slot quantity multiplies the delta (chairs x4)', async () => {
    const c = await combo('the-dining-set')
    const r = await t.request.post('/api/combos/the-dining-set/quote').send({ picks: { [slotId(c, 'Chairs × 4')]: P['cora-accent-chair'] } })
    assert.equal(r.body.finalPrice, 62400 + (9800 - 5900) * 4)
  })

  test('rejects ineligible option, unknown slot and out-of-stock option', async () => {
    const c = await combo('the-living-room-suite')
    const bad = await t.request.post('/api/combos/the-living-room-suite/quote').send({ picks: { [slotId(c, 'Floor lamp')]: P['kyoto-king-bed'] } })
    assert.equal(bad.status, 422)
    assert.equal(bad.body.error.code, 'INVALID_PICK')
    const unk = await t.request.post('/api/combos/the-living-room-suite/quote').send({ picks: { '3fa85f64-5717-4562-b3fc-2c963f66afa6': P['milano-l-shape-sofa'] } })
    assert.equal(unk.status, 422)
    const d = await combo('the-dining-set')
    const oos = await t.request.post('/api/combos/the-dining-set/quote').send({ picks: { [slotId(d, 'Chairs × 4')]: P['ember-lounge-chair'] } })
    assert.equal(oos.status, 409)
    assert.equal(oos.body.error.code, 'OUT_OF_STOCK')
  })
})

describe('cart quote', () => {
  const line = (id, qty = 1) => ({ type: 'product', productId: id, qty })

  test('free delivery above the threshold, flat charge below', async () => {
    const big = await t.request.post('/api/cart/quote').send({ items: [line(P['aria-3-seater-sofa'])] })
    assert.deepEqual([big.body.subtotal, big.body.shipping, big.body.total, big.body.delivery.free], [38900, 0, 38900, true])
    const small = await t.request.post('/api/cart/quote').send({ items: [line(P['halo-floor-lamp'])] })
    assert.deepEqual([small.body.subtotal, small.body.shipping, small.body.total], [6800, 1500, 8300])
  })

  test('outside the radius: delivery is to-be-confirmed (null) and not in the total', async () => {
    const r = await t.request.post('/api/cart/quote').send({ items: [line(P['halo-floor-lamp'])], zone: 'out' })
    assert.equal(r.body.shipping, null)
    assert.equal(r.body.delivery.toBeConfirmed, true)
    assert.equal(r.body.total, 6800)
  })

  test('pincode mapping beats the client zone; unmapped pincode counts as outside', async () => {
    await q(`insert into delivery_zone_pincodes (pincode, zone_id) select '500001', id from delivery_zones where zone_type = 'within'`)
    const mapped = await t.request.post('/api/cart/quote').send({ items: [line(P['halo-floor-lamp'])], pincode: '500001', zone: 'out' })
    assert.equal(mapped.body.delivery.zone, 'within')
    assert.equal(mapped.body.delivery.zoneSource, 'pincode')
    const unmapped = await t.request.post('/api/cart/quote').send({ items: [line(P['halo-floor-lamp'])], pincode: '110001' })
    assert.equal(unmapped.body.delivery.zone, 'outside')
    const check = await t.request.get('/api/delivery/check?pincode=500001')
    assert.deepEqual([check.body.zone, check.body.charge, check.body.freeAbove], ['within', 1500, 25000])
  })

  test('VIDEM10: 10% above Rs 20,000, refused below', async () => {
    const ok = await t.request.post('/api/cart/quote').send({ items: [line(P['aria-3-seater-sofa'])], couponCode: 'videm10' })
    assert.deepEqual([ok.body.coupon.applied, ok.body.discount, ok.body.total], [true, 3890, 35010])
    const low = await t.request.post('/api/cart/quote').send({ items: [line(P['halo-floor-lamp'])], couponCode: 'VIDEM10' })
    assert.equal(low.body.coupon.applied, false)
    assert.equal(low.body.coupon.reason, 'min_subtotal')
    assert.equal(low.body.discount, 0)
    assert.match(low.body.coupon.message, /13,200/)
  })

  test('COMBO15: flat Rs 15,000 above Rs 90,000', async () => {
    const r = await t.request.post('/api/cart/quote').send({ items: [line(P['kyoto-king-bed'], 2)], couponCode: 'COMBO15' })
    assert.deepEqual([r.body.subtotal, r.body.discount, r.body.total], [93000, 15000, 78000])
    const no = await t.request.post('/api/cart/quote').send({ items: [line(P['kyoto-king-bed'], 1)], couponCode: 'COMBO15' })
    assert.equal(no.body.coupon.applied, false)
  })

  test('FIRST5: first order only (needs the phone to verify), unknown code rejected', async () => {
    const tentative = await t.request.post('/api/cart/quote').send({ items: [line(P['aria-3-seater-sofa'])], couponCode: 'FIRST5' })
    assert.deepEqual([tentative.body.coupon.applied, tentative.body.discount, tentative.body.coupon.requiresPhoneCheck], [true, 1945, true])
    const fresh = await t.request.post('/api/cart/quote').send({ items: [line(P['aria-3-seater-sofa'])], couponCode: 'FIRST5', phone: '9000000001' })
    assert.equal(fresh.body.coupon.applied, true)
    assert.equal(fresh.body.coupon.requiresPhoneCheck, false)
    await q(`insert into orders (order_no, customer_name, phone, address_line1, city, state, pincode, subtotal_paise, total_paise, status) values ('VG-20250101-TEST','x','9000000002','a','c','s','500001',1,1,'confirmed')`)
    const repeat = await t.request.post('/api/cart/quote').send({ items: [line(P['aria-3-seater-sofa'])], couponCode: 'FIRST5', phone: '9000000002' })
    assert.equal(repeat.body.coupon.applied, false)
    assert.equal(repeat.body.coupon.reason, 'first_order_only')
    const unknown = await t.request.post('/api/coupons/validate').send({ items: [line(P['aria-3-seater-sofa'])], couponCode: 'NOPE' })
    assert.equal(unknown.body.applied, false)
  })

  test('coupon window, usage limits, max discount and scoped rules', async () => {
    const mk = (code, extra) => q(`insert into coupons (code, discount_type, value, ${Object.keys(extra).join(',')}) values ($1,'percent',10,${Object.keys(extra).map((_, i) => `$${i + 2}`).join(',')})`, [code, ...Object.values(extra)])
    await mk('EXPIRED', { ends_at: new Date(Date.now() - 86400000).toISOString(), starts_at: new Date(Date.now() - 2 * 86400000).toISOString() })
    await mk('FUTURE', { starts_at: new Date(Date.now() + 86400000).toISOString() })
    await mk('SPENT', { usage_limit_total: 1, used_count: 1 })
    await mk('CAPPED', { max_discount_paise: 100000 })
    await mk('ONCEEACH', { usage_limit_per_customer: 1 })
    await mk('SOFAONLY', { rules: JSON.stringify({ categories: ['sofas'] }) })
    const body = (code, extra = {}) => ({ items: [line(P['aria-3-seater-sofa']), line(P['halo-floor-lamp'])], couponCode: code, ...extra })
    const r = async (code, extra) => (await t.request.post('/api/cart/quote').send(body(code, extra))).body
    assert.equal((await r('EXPIRED')).coupon.reason, 'expired')
    assert.equal((await r('FUTURE')).coupon.reason, 'not_started')
    assert.equal((await r('SPENT')).coupon.reason, 'usage_limit')
    assert.equal((await r('CAPPED')).discount, 1000) // 10% of 45,700 capped at Rs 1,000
    assert.equal((await r('SOFAONLY')).discount, 3890) // only the sofa line counts
    await q(`insert into coupon_redemptions (coupon_id, order_id, phone, discount_paise) select c.id, o.id, '9000000002', 1 from coupons c, orders o where c.code = 'ONCEEACH' and o.order_no = 'VG-20250101-TEST'`)
    assert.equal((await r('ONCEEACH', { phone: '9000000002' })).coupon.reason, 'per_customer_limit')
    assert.equal((await r('ONCEEACH', { phone: '9000000003' })).coupon.applied, true)
  })

  test('combo lines are priced server-side and stock problems are reported', async () => {
    const c = await combo('the-living-room-suite')
    const r = await t.request.post('/api/cart/quote').send({ items: [{ type: 'combo', comboSlug: 'the-living-room-suite', picks: { [slotId(c, 'Sofa')]: P['milano-l-shape-sofa'] }, qty: 2 }] })
    assert.equal(r.body.lines[0].unitPrice, 77500)
    assert.equal(r.body.subtotal, 155000)
    assert.equal(r.body.lines[0].config.find((x) => x.slot === 'Sofa').delta, 26000)
    const oos = await t.request.post('/api/cart/quote').send({ items: [line(P['ember-lounge-chair'])] })
    assert.equal(oos.body.ok, false)
    assert.equal(oos.body.stockProblems[0].available, 0)
  })

  test('finish selection must exist; unknown product is reported as a problem', async () => {
    const r = await t.request.post('/api/cart/quote').send({ items: [{ ...line(P['aria-3-seater-sofa']), finish: 'Neon' }, line('3fa85f64-5717-4562-b3fc-2c963f66afa6')] })
    assert.deepEqual(r.body.problems.map((p) => p.code), ['INVALID_FINISH', 'PRODUCT_UNAVAILABLE'])
  })
})
