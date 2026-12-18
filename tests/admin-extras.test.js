// Small additive admin endpoints used by the admin website: abandoned carts, import history, product stock filter/sort.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, ids, login, setup } from './helpers.js'

let t, H, staffH, P
before(async () => {
  t = await setup()
  H = bearer(await login(t.request, await createAdmin(t.db, { role: 'owner' })))
  staffH = bearer(await login(t.request, await createAdmin(t.db, { role: 'staff' })))
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp')
})
after(() => t.db.close())

describe('admin extras', () => {
  test('abandoned carts list idle carts only', async () => {
    await t.request.put('/api/cart/sync').send({ visitorId: 'vis-abandon-1', items: [{ type: 'product', productId: P['aria-3-seater-sofa'], qty: 2 }] })
    await t.request.put('/api/cart/sync').send({ visitorId: 'vis-fresh-001', items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    await t.db.query(`alter table carts disable trigger trg_carts_updated`)
    await t.db.query(`update carts set updated_at = now() - interval '3 hours' where visitor_id = 'vis-abandon-1'`)
    await t.db.query(`alter table carts enable trigger trg_carts_updated`)
    const r = await t.request.get('/api/admin/analytics/abandoned-carts').set(staffH)
    assert.equal(r.status, 200)
    assert.equal(r.body.items.length, 1)
    assert.equal(r.body.items[0].visitorId, 'vis-abandon-1')
    assert.equal(r.body.items[0].itemCount, 2)
    assert.equal(r.body.items[0].subtotal, 77800)
    assert.equal((await t.request.get('/api/admin/analytics/abandoned-carts?limit=0').set(H)).status, 400)
    assert.equal((await t.request.get('/api/admin/analytics/abandoned-carts')).status, 401)
  })

  test('import history lists batches (admin only) without row payloads', async () => {
    const v = await t.request.post('/api/admin/import/stock/validate').set(H).attach('file', Buffer.from('sku,stock\nNOPE-1,5\n'), 'h.csv')
    assert.equal(v.status, 201)
    const r = await t.request.get('/api/admin/import').set(H)
    assert.equal(r.status, 200)
    assert.equal(r.body.items[0].id, v.body.batchId)
    assert.equal(r.body.items[0].errorRows, 1)
    assert.equal(r.body.items[0].summary, undefined)
    assert.equal((await t.request.get('/api/admin/import').set(staffH)).status, 403)
  })

  test('admin product list: stock filter and sort', async () => {
    const all = (await t.request.get('/api/admin/products?limit=100').set(H)).body
    await t.request.post(`/api/admin/inventory/${P['halo-floor-lamp']}/adjust`).set(H).send({ setTo: 0, reason: 'adjustment' })
    const out = (await t.request.get('/api/admin/products?stock=out&limit=100').set(H)).body
    assert.ok(out.items.some((p) => p.id === P['halo-floor-lamp']))
    assert.ok(out.items.every((p) => p.stock.available === 0))
    const inn = (await t.request.get('/api/admin/products?stock=in&limit=100').set(H)).body
    assert.ok(inn.items.every((p) => p.stock.available > p.stock.lowStockThreshold))
    assert.ok(inn.total + out.total <= all.total)
    const asc = (await t.request.get('/api/admin/products?sort=price_asc&limit=100').set(H)).body.items.map((p) => p.price)
    assert.deepEqual(asc, [...asc].sort((a, b) => a - b))
    assert.equal((await t.request.get('/api/admin/products?sort=bogus').set(H)).status, 400)
  })
})
