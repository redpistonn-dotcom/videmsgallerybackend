// Regression tests for the bugs found in the 18 Dec 2026 QA round (admin tester B).
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { bearer, createAdmin, customer, login, setup } from './helpers.js'

let t, H, staffH, catId, uploadDir
const q = (sql, params) => t.db.query(sql, params)
let n = 0
const product = async (over = {}) => {
  n++
  const r = await t.request.post('/api/admin/products').set(H).send({ sku: `QA1-${n}-${Date.now().toString(36)}`, name: `QA piece ${n} ${Date.now().toString(36)}`, categoryId: catId, price: 1000, mrp: 1500, status: 'active', stock: 5, ...over })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return r.body
}
const orderId = async (no) => (await q(`select id from orders where order_no = $1`, [no])).rows[0].id
const csv = async (kind, text) => {
  const v = await t.request.post(`/api/admin/import/${kind}/validate`).set(H).attach('file', Buffer.from(text), `${kind}.csv`)
  const a = v.status === 201 ? await t.request.post(`/api/admin/import/${v.body.batchId}/apply`).set(H).send({}) : null
  return { v, a }
}

before(async () => {
  t = await setup()
  ;({ uploadDir } = await import('../src/services/storage.js'))
  H = bearer(await login(t.request, await createAdmin(t.db, { role: 'owner' })))
  staffH = bearer(await login(t.request, await createAdmin(t.db, { role: 'staff' })))
  catId = (await q(`select id from categories where slug = 'sofas'`)).rows[0].id
})
after(() => t.db.close())

describe('stock', () => {
  test('a backordered order can be confirmed (B-106)', async () => {
    const p = await product({ stock: 0 })
    await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ allowBackorder: true })
    const o = await t.request.post('/api/orders').send({ ...customer({ customer: { phone: '9876577701' } }), items: [{ type: 'product', productId: p.id, qty: 2 }] })
    assert.equal(o.status, 201)
    const r = await t.request.patch(`/api/admin/orders/${await orderId(o.body.orderNo)}/status`).set(H).send({ status: 'confirmed' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const inv = (await q(`select qty_on_hand, qty_reserved from inventory where product_id = $1`, [p.id])).rows[0]
    assert.deepEqual([inv.qty_on_hand, inv.qty_reserved], [0, 0])
  })

  test('a stock CSV may lower stock and list one row per finish (B-257, B-256)', async () => {
    const p = await product({ stock: 12 })
    let r = await csv('stock', `sku,stock\n${p.sku},8\n`)
    assert.equal(r.a.status, 200, JSON.stringify(r.a.body))
    assert.equal((await q(`select qty_on_hand from inventory where product_id = $1`, [p.id])).rows[0].qty_on_hand, 8)
    const mv = (await q(`select reason, delta from inventory_movements where product_id = $1 order by id desc limit 1`, [p.id])).rows[0]
    assert.deepEqual([mv.reason, mv.delta], ['adjustment', -4])
    await t.request.post(`/api/admin/products/${p.id}/finishes`).set(H).send({ name: 'Walnut', sortOrder: 0 })
    await t.request.post(`/api/admin/products/${p.id}/finishes`).set(H).send({ name: 'Natural', sortOrder: 1 })
    await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: true })
    r = await csv('stock', `sku,stock,low_stock_threshold,finish\n${p.sku},5,,walnut\n${p.sku},3,,Natural\n${p.sku},1,,walnut\n`)
    assert.equal(r.v.body.okRows, 2)
    assert.match(r.v.body.errors[0].message, /Duplicate SKU and finish/)
    assert.equal(r.a.status, 200, JSON.stringify(r.a.body))
    const f = Object.fromEntries((await q(`select name, qty_on_hand from product_variants where product_id = $1`, [p.id])).rows.map((x) => [x.name, x.qty_on_hand]))
    assert.deepEqual(f, { Walnut: 5, Natural: 3 })
    assert.equal((await q(`select qty_on_hand from inventory where product_id = $1`, [p.id])).rows[0].qty_on_hand, 8)
  })

  test('staff can adjust quantities but not change stock rules (B-273)', async () => {
    const p = await product()
    assert.equal((await t.request.post(`/api/admin/inventory/${p.id}/adjust`).set(staffH).send({ delta: 1, reason: 'restock' })).status, 200)
    assert.equal((await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(staffH).send({ allowBackorder: true })).status, 403)
  })
})

describe('prices', () => {
  test('a partial finish update keeps the fields it does not send (B-097)', async () => {
    const p = await product()
    const f = (await t.request.post(`/api/admin/products/${p.id}/finishes`).set(H).send({ name: 'Brass', tone: '#445566', priceDelta: 300, sortOrder: 7, isActive: false })).body.finishes[0]
    const r = await t.request.put(`/api/admin/products/${p.id}/finishes/${f.id}`).set(H).send({ name: 'Brass 2' })
    const g = r.body.finishes.find((x) => x.id === f.id)
    assert.deepEqual([g.name, g.priceDelta, g.sortOrder, g.isActive, g.tone], ['Brass 2', 300, 7, false, '#445566'])
  })

  test('a finish cannot make the price negative, and the cart refuses such a line (B-098)', async () => {
    const p = await product({ price: 1000, mrp: 1000 })
    const bad = await t.request.post(`/api/admin/products/${p.id}/finishes`).set(H).send({ name: 'Giveaway', priceDelta: -5000 })
    assert.deepEqual([bad.status, bad.body.error.code], [422, 'INVALID_PRICE'])
    const ok = await t.request.post(`/api/admin/products/${p.id}/finishes`).set(H).send({ name: 'Plain', priceDelta: -400 })
    assert.equal(ok.status, 201)
    await q(`update products set price_paise = 20000, mrp_paise = 20000 where id = $1`, [p.id]) // later price cut below the discount
    const quote = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: p.id, finish: 'Plain', qty: 1 }] })
    assert.equal(quote.body.problems[0].code, 'INVALID_PRICE')
  })

  test('a draft product is not offered or sellable through a combo (B-121)', async () => {
    const combo = (await t.request.get('/api/combos/the-living-room-suite')).body
    const slot = combo.slots.find((s) => (s.options || []).length > 1)
    const optionId = slot.options.find((o) => (o.id || o) !== slot.default)
    const pid = optionId.id || optionId
    await q(`update products set status = 'draft' where id = $1`, [pid])
    const again = (await t.request.get('/api/combos/the-living-room-suite')).body
    const ids = again.slots.find((s) => s.id === slot.id).options.map((o) => o.id || o)
    assert.ok(!ids.includes(pid), 'draft option hidden')
    const quote = await t.request.post('/api/cart/quote').send({ items: [{ type: 'combo', comboSlug: 'the-living-room-suite', picks: { [slot.id]: pid }, qty: 1 }] })
    assert.ok(quote.body.problems.some((x) => x.code === 'INVALID_PICK'))
    await q(`update products set status = 'active' where id = $1`, [pid])
  })

  test('coupons: changing only the type is refused, fractional percent is refused (B-160, B-148)', async () => {
    const c = (await t.request.post('/api/admin/coupons').set(H).send({ code: 'QA1PCT', discountType: 'percent', value: 10 })).body
    const r = await t.request.put(`/api/admin/coupons/${c.id}`).set(H).send({ discountType: 'fixed' })
    assert.equal(r.status, 422)
    const frac = await t.request.post('/api/admin/coupons').set(H).send({ code: 'QA1FRAC', discountType: 'percent', value: 12.5 })
    assert.equal(frac.status, 422)
    assert.equal((await t.request.put(`/api/admin/coupons/${c.id}`).set(H).send({ discountType: 'fixed', value: 300 })).status, 200)
  })
})

describe('input safety', () => {
  test('photo delete ignores odd spellings of an in-use address (B-074)', async () => {
    const p = await product()
    const jpg = await sharp({ create: { width: 200, height: 150, channels: 3, background: '#333333' } }).jpeg().toBuffer()
    const url = (await t.request.post(`/api/admin/products/${p.id}/images`).set(H).attach('images', jpg, 'a.jpg')).body.images[0].url
    const name = url.split('/uploads/')[1]
    for (const odd of [`/uploads/x/uploads/${name}`, `/uploads/../uploads/${name}`]) {
      assert.equal((await t.request.delete('/api/admin/media/images').set(H).send({ url: odd })).status, 200)
      assert.ok(fs.existsSync(path.join(uploadDir, name)), `kept after ${odd}`)
    }
  })

  test('impossible calendar dates are a 400 (B-185)', async () => {
    for (const qs of ['from=2026-13-01', 'to=2026-02-31']) assert.equal((await t.request.get(`/api/admin/orders?${qs}`).set(H)).status, 400, qs)
    assert.equal((await t.request.get('/api/admin/analytics/overview?from=2026-13-01').set(H)).status, 400)
  })
})
