import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'

let t, P, token, staffToken
const q = (sql, params) => t.db.query(sql, params)
const stock = async (slug) => (await q(`select i.qty_on_hand, i.qty_reserved from inventory i join products p on p.id = i.product_id where p.slug = $1`, [slug])).rows[0]
const place = (body) => t.request.post('/api/orders').send(body)

before(async () => {
  t = await setup()
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp', 'luna-coffee-table', 'verona-accent-sofa', 'torcello-dining-chair', 'nord-tv-unit', 'ember-lounge-chair')
  token = await login(t.request, await createAdmin(t.db, { role: 'owner' }))
  staffToken = await login(t.request, await createAdmin(t.db, { role: 'staff' }))
})
after(() => t.db.close())

describe('order creation', () => {
  test('creates a pending_payment order, re-prices on the server and reserves stock', async () => {
    const before = await stock('aria-3-seater-sofa')
    const r = await place({ ...customer(), items: [{ type: 'product', productId: P['aria-3-seater-sofa'], qty: 2 }], couponCode: 'VIDEM10', visitorId: 'visitor-abc-123' })
    assert.equal(r.status, 201)
    assert.match(r.body.orderNo, /^VG-\d{8}-[A-Z0-9]{4}$/)
    assert.deepEqual([r.body.status, r.body.paymentStatus], ['pending_payment', 'pending'])
    assert.deepEqual(r.body.totals, { subtotal: 77800, discount: 7780, coupon: 'VIDEM10', shipping: 0, shippingToBeConfirmed: false, total: 70020 })
    const after = await stock('aria-3-seater-sofa')
    assert.equal(after.qty_reserved - before.qty_reserved, 2)
    assert.equal(after.qty_on_hand, before.qty_on_hand)
    const mv = await q(`select reason, delta from inventory_movements m join orders o on o.id = m.order_id where o.order_no = $1`, [r.body.orderNo])
    assert.deepEqual(mv.rows, [{ reason: 'reserve', delta: 2 }])
    const hist = await q(`select to_status from order_status_history h join orders o on o.id = h.order_id where o.order_no = $1`, [r.body.orderNo])
    assert.deepEqual(hist.rows.map((x) => x.to_status), ['pending_payment'])
    const red = await q(`select count(*)::int n from coupon_redemptions r join orders o on o.id = r.order_id where o.order_no = $1`, [r.body.orderNo])
    assert.equal(red.rows[0].n, 1)
  })

  test('IGNORES client-forged prices, totals, discounts and shipping', async () => {
    const r = await place({
      ...customer({ customer: { phone: '9876500001' } }),
      items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1, price: 1, unitPrice: 1, lineTotal: 1 }],
      price: 1, total: 1, subtotal: 1, discount: 99999, shipping: 0, totals: { total: 1 },
    })
    assert.equal(r.status, 201)
    assert.deepEqual([r.body.totals.subtotal, r.body.totals.shipping, r.body.totals.total], [6800, 1500, 8300])
    const row = (await q(`select subtotal_paise, discount_paise, shipping_paise, total_paise from orders where order_no = $1`, [r.body.orderNo])).rows[0]
    assert.deepEqual(row, { subtotal_paise: 680000, discount_paise: 0, shipping_paise: 150000, total_paise: 830000 })
  })

  test('combo orders snapshot the configuration and reserve every slot product', async () => {
    const combo = (await t.request.get('/api/combos/the-media-lounge')).body
    const sofaSlot = combo.slots.find((s) => s.label === 'Sofa')
    const before = await stock('verona-accent-sofa')
    const r = await place({ ...customer({ customer: { phone: '9876500002' } }), items: [{ type: 'combo', comboSlug: 'the-media-lounge', picks: { [sofaSlot.id]: P['verona-accent-sofa'] }, qty: 1 }] })
    assert.equal(r.status, 201)
    assert.equal(r.body.totals.subtotal, 59900 + (27500 - 29900))
    const item = (await q(`select config, unit_price_paise from order_items i join orders o on o.id = i.order_id where o.order_no = $1`, [r.body.orderNo])).rows[0]
    assert.equal(item.config.length, 3)
    assert.equal(item.config.find((c) => c.slot === 'Sofa').deltaPaise, -240000)
    assert.equal((await stock('verona-accent-sofa')).qty_reserved - before.qty_reserved, 1)
  })

  test('outside zone: shipping stored as null (to be confirmed) and excluded from the total', async () => {
    const r = await place({ ...customer({ customer: { phone: '9876500003' }, address: { pincode: '110001' } }), zone: 'out', items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(r.status, 201)
    assert.deepEqual([r.body.totals.shipping, r.body.totals.shippingToBeConfirmed, r.body.totals.total], [null, true, 6800])
  })

  test('validates input (phone, pincode, state, quantities, unknown ids)', async () => {
    const item = [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }]
    for (const body of [
      { ...customer({ customer: { phone: '12345' } }), items: item },
      { ...customer({ address: { pincode: '012345' } }), items: item },
      { ...customer({ address: { state: 'Atlantis' } }), items: item },
      { ...customer(), items: [] },
      { ...customer(), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 0 }] },
      { ...customer(), items: [{ type: 'product', productId: 'not-a-uuid', qty: 1 }] },
    ]) {
      const r = await place(body)
      assert.equal(r.status, 400)
      assert.equal(r.body.error.code, 'VALIDATION_ERROR')
      assert.ok(Array.isArray(r.body.error.details))
    }
    const gone = await place({ ...customer(), items: [{ type: 'product', productId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', qty: 1 }] })
    assert.equal(gone.status, 422)
    assert.equal(gone.body.error.code, 'CART_INVALID')
  })

  test('an invalid coupon refuses the order instead of silently dropping the discount', async () => {
    const r = await place({ ...customer({ customer: { phone: '9876500004' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], couponCode: 'VIDEM10' })
    assert.equal(r.status, 422)
    assert.equal(r.body.error.code, 'COUPON_INVALID')
  })

  test('FIRST5 works once per phone number', async () => {
    const body = (phone) => ({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], couponCode: 'FIRST5' })
    assert.equal((await place(body('9876500005'))).status, 201)
    const again = await place(body('9876500005'))
    assert.equal(again.status, 422)
    assert.equal(again.body.error.details.reason, 'first_order_only')
  })

  test('the visitor cart is marked converted', async () => {
    await t.request.put('/api/cart/sync').send({ visitorId: 'visitor-conv-001', items: [{ type: 'product', productId: P['nord-tv-unit'], qty: 1 }] })
    assert.equal((await q(`select status from carts where visitor_id = 'visitor-conv-001'`)).rows[0].status, 'active')
    const r = await place({ ...customer({ customer: { phone: '9876500006' } }), items: [{ type: 'product', productId: P['nord-tv-unit'], qty: 1 }], visitorId: 'visitor-conv-001' })
    assert.equal(r.status, 201)
    assert.equal((await q(`select status from carts where visitor_id = 'visitor-conv-001'`)).rows[0].status, 'converted')
  })
})

describe('stock safety', () => {
  test('refuses an out-of-stock product', async () => {
    const r = await place({ ...customer(), items: [{ type: 'product', productId: P['ember-lounge-chair'], qty: 1 }] })
    assert.equal(r.status, 409)
    assert.equal(r.body.error.code, 'INSUFFICIENT_STOCK')
  })

  test('two parallel orders for the LAST unit: exactly one succeeds', async () => {
    await q(`update inventory set qty_on_hand = 1, qty_reserved = 0 where product_id = $1`, [P['luna-coffee-table']])
    const mk = (phone) => place({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['luna-coffee-table'], qty: 1 }] })
    const results = await Promise.all([mk('9811100001'), mk('9811100002'), mk('9811100003'), mk('9811100004')])
    const codes = results.map((r) => r.status).sort()
    assert.deepEqual(codes, [201, 409, 409, 409])
    assert.equal(results.find((r) => r.status === 409).body.error.code, 'INSUFFICIENT_STOCK')
    assert.deepEqual(await stock('luna-coffee-table'), { qty_on_hand: 1, qty_reserved: 1 })
  })

  test('the same cart cannot exceed stock through duplicate lines', async () => {
    await q(`update inventory set qty_on_hand = 2, qty_reserved = 0 where product_id = $1`, [P['torcello-dining-chair']])
    const line = { type: 'product', productId: P['torcello-dining-chair'], qty: 2 }
    const r = await place({ ...customer(), items: [line, line] })
    assert.equal(r.status, 409)
    assert.deepEqual(await stock('torcello-dining-chair'), { qty_on_hand: 2, qty_reserved: 0 })
  })
})

describe('order lookup', () => {
  test('requires the matching phone, otherwise 404', async () => {
    const o = await place({ ...customer({ customer: { phone: '9822200001' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    const ok = await t.request.get(`/api/orders/${o.body.orderNo}?phone=9822200001`)
    assert.equal(ok.status, 200)
    assert.equal(ok.body.totals.total, 8300)
    assert.equal(ok.body.items[0].name, 'Halo Arc Floor Lamp')
    assert.equal((await t.request.get(`/api/orders/${o.body.orderNo}?phone=9822200002`)).status, 404)
    assert.equal((await t.request.get(`/api/orders/${o.body.orderNo}`)).status, 400)
    assert.equal((await t.request.get(`/api/orders/VG-20250101-ZZZZ?phone=9822200001`)).status, 404)
    assert.equal((await t.request.get(`/api/orders/${o.body.orderNo.toLowerCase()}?phone=%2B919822200001`)).status, 200)
  })
})

describe('admin status transitions and stock effects', () => {
  const orderIdOf = async (no) => (await q(`select id from orders where order_no = $1`, [no])).rows[0].id
  const setStatus = (id, status, tok = token) => t.request.patch(`/api/admin/orders/${id}/status`).set(bearer(tok)).send({ status })

  test('confirm converts the reservation to a sale; delivered stamps delivered_at; notifications are queued', async () => {
    const o = await place({ ...customer({ customer: { phone: '9833300001' } }), items: [{ type: 'product', productId: P['aria-3-seater-sofa'], qty: 1 }] })
    const id = await orderIdOf(o.body.orderNo)
    const b = await stock('aria-3-seater-sofa')
    const c = await setStatus(id, 'confirmed')
    assert.equal(c.status, 200)
    const a = await stock('aria-3-seater-sofa')
    assert.deepEqual([b.qty_on_hand - a.qty_on_hand, b.qty_reserved - a.qty_reserved], [1, 1])
    assert.ok((await q(`select 1 from inventory_movements where order_id = $1 and reason = 'sale'`, [id])).rowCount === 1)
    for (const s of ['processing', 'packed', 'out_for_delivery', 'delivered']) assert.equal((await setStatus(id, s)).status, 200)
    const d = (await t.request.get(`/api/admin/orders/${id}`).set(bearer(token))).body
    assert.equal(d.status, 'delivered')
    assert.ok(d.deliveredAt)
    assert.deepEqual(d.notifications.map((n) => n.template).sort(), ['delivered', 'order_confirmed', 'out_for_delivery'])
    assert.ok(d.notifications.every((n) => n.status === 'queued'))
    assert.equal(d.history.length, 6)
  })

  test('invalid transitions are rejected with 409', async () => {
    const o = await place({ ...customer({ customer: { phone: '9833300002' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    const id = await orderIdOf(o.body.orderNo)
    const bad = await setStatus(id, 'delivered')
    assert.equal(bad.status, 409)
    assert.equal(bad.body.error.code, 'INVALID_TRANSITION')
    assert.deepEqual(bad.body.error.details.allowed, ['confirmed', 'cancelled'])
  })

  test('cancelling an unpaid order releases the reservation and the coupon use', async () => {
    const b = await stock('halo-floor-lamp')
    const o = await place({ ...customer({ customer: { phone: '9833300003' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 3 }], couponCode: 'FIRST5' })
    assert.equal(o.status, 201)
    const used = (await q(`select used_count from coupons where code = 'FIRST5'`)).rows[0].used_count
    assert.equal((await stock('halo-floor-lamp')).qty_reserved, b.qty_reserved + 3)
    const id = await orderIdOf(o.body.orderNo)
    assert.equal((await setStatus(id, 'cancelled', staffToken)).status, 200)
    assert.deepEqual(await stock('halo-floor-lamp'), { qty_on_hand: b.qty_on_hand, qty_reserved: b.qty_reserved })
    assert.equal((await q(`select used_count from coupons where code = 'FIRST5'`)).rows[0].used_count, used - 1)
    assert.equal((await setStatus(id, 'confirmed')).status, 409)
  })

  test('cancelling a confirmed order returns the sold stock', async () => {
    const o = await place({ ...customer({ customer: { phone: '9833300004' } }), items: [{ type: 'product', productId: P['nord-tv-unit'], qty: 2 }] })
    const id = await orderIdOf(o.body.orderNo)
    const b = await stock('nord-tv-unit')
    await setStatus(id, 'confirmed')
    assert.equal((await stock('nord-tv-unit')).qty_on_hand, b.qty_on_hand - 2)
    await setStatus(id, 'processing')
    await setStatus(id, 'cancelled')
    assert.deepEqual(await stock('nord-tv-unit'), { qty_on_hand: b.qty_on_hand, qty_reserved: b.qty_reserved - 2 })
    assert.ok((await q(`select 1 from inventory_movements where order_id = $1 and reason = 'return'`, [id])).rowCount === 1)
  })

  test('delivery date/note update and every admin write is audit-logged', async () => {
    const o = await place({ ...customer({ customer: { phone: '9833300005' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    const r = await t.request.patch(`/api/admin/orders/${o.body.orderNo}/delivery`).set(bearer(staffToken)).send({ deliveryDate: '2026-12-20', deliveryNote: 'Call before arriving' })
    assert.equal(r.status, 200)
    assert.deepEqual([r.body.deliveryDate, r.body.deliveryNote], ['2026-12-20', 'Call before arriving'])
    const audit = await q(`select action from audit_log where entity = 'order' order by id desc limit 1`)
    assert.equal(audit.rows[0].action, 'order.delivery')
    const list = await t.request.get('/api/admin/orders?status=pending_payment&phone=9833300005').set(bearer(token))
    assert.equal(list.body.total, 1)
    assert.equal(list.body.items[0].orderNo, o.body.orderNo)
  })
})
