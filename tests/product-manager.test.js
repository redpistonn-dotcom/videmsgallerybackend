// Product manager additions: category/combo photos, bulk status, duplicate, permanent delete, and stock per finish.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'

let t, H, staffH, P, uploadDir, catId
const q = (sql, params) => t.db.query(sql, params)
const jpg = () => sharp({ create: { width: 640, height: 480, channels: 3, background: '#8a5a3c' } }).jpeg().toBuffer()
const fileOf = (url) => path.join(uploadDir, url.split('/uploads/')[1])
let n = 0
const newProduct = async (over = {}) => {
  n++
  const r = await t.request.post('/api/admin/products').set(H).send({ sku: `PM-${n}-${Date.now().toString(36)}`, name: `Test piece ${n}`, categoryId: catId, price: 1000, mrp: 1500, status: 'active', stock: 10, ...over })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return r.body
}
const addFinish = (pid, name, sortOrder = 0) => t.request.post(`/api/admin/products/${pid}/finishes`).set(H).send({ name, tone: '#5a3b2a', sortOrder })
const place = (items, phone = '9876511111') => t.request.post('/api/orders').send({ ...customer({ customer: { phone } }), items })
const orderId = async (no) => (await q(`select id from orders where order_no = $1`, [no])).rows[0].id
const setStatus = async (no, status) => t.request.patch(`/api/admin/orders/${await orderId(no)}/status`).set(H).send({ status })
const fin = async (pid) => Object.fromEntries((await q(`select name, qty_on_hand, qty_reserved from product_variants where product_id = $1`, [pid])).rows.map((r) => [r.name, [r.qty_on_hand, r.qty_reserved]]))
const inv = async (pid) => { const r = (await q(`select qty_on_hand, qty_reserved from inventory where product_id = $1`, [pid])).rows[0]; return [r.qty_on_hand, r.qty_reserved] }

before(async () => {
  t = await setup()
  ;({ uploadDir } = await import('../src/services/storage.js'))
  H = bearer(await login(t.request, await createAdmin(t.db, { role: 'owner' })))
  staffH = bearer(await login(t.request, await createAdmin(t.db, { role: 'staff' })))
  P = await ids(t.request, 'aria-3-seater-sofa')
  catId = (await q(`select id from categories where slug = 'sofas'`)).rows[0].id
})
after(() => t.db.close())

describe('category and combo photos', () => {
  test('upload returns a resized photo; staff cannot upload; junk is refused', async () => {
    const r = await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'room.jpg')
    assert.equal(r.status, 201)
    assert.match(r.body.url, /\/uploads\/[0-9a-f-]{36}-640\.webp$/)
    assert.equal(r.body.variants, undefined, 'one address only')
    assert.ok(fs.existsSync(fileOf(r.body.url)))
    assert.ok(!fs.existsSync(fileOf(r.body.url.replace('-640.webp', '-480.webp'))), 'unused smaller rendition removed')
    const bad = await t.request.post('/api/admin/media/images').set(H).attach('image', Buffer.from('not an image at all here'), 'x.jpg')
    assert.equal(bad.status, 400)
    assert.equal((await t.request.post('/api/admin/media/images').set(staffH).attach('image', await jpg(), 'x.jpg')).status, 403)
  })

  test('discard removes an unsaved upload but never one a category uses', async () => {
    const a = (await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'a.jpg')).body
    const b = (await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'b.jpg')).body
    const cat = (await t.request.post('/api/admin/categories').set(H).send({ name: 'Photo test category', imageUrl: a.url })).body
    assert.equal((await t.request.delete('/api/admin/media/images').set(H).send({ url: a.url })).status, 200)
    assert.ok(fs.existsSync(fileOf(a.url)), 'used by the category, kept')
    await t.request.delete('/api/admin/media/images').set(H).send({ url: b.url })
    assert.ok(!fs.existsSync(fileOf(b.url)), 'unsaved upload removed')
    // replacing the category photo removes the old file
    const c = (await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'c.jpg')).body
    const put = await t.request.put(`/api/admin/categories/${cat.id}`).set(H).send({ imageUrl: c.url })
    assert.equal(put.status, 200)
    assert.ok(!fs.existsSync(fileOf(a.url)), 'replaced photo removed')
    assert.ok(fs.existsSync(fileOf(c.url)))
  })

  test('a combo photo can be replaced, and the old one is removed', async () => {
    const combo = (await q(`select id from combos where slug = 'the-living-room-suite'`)).rows[0]
    const a = (await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'a.jpg')).body
    assert.equal((await t.request.put(`/api/admin/combos/${combo.id}`).set(H).send({ imageUrl: a.url })).body.imageUrl, a.url)
    const b = (await t.request.post('/api/admin/media/images').set(H).attach('image', await jpg(), 'b.jpg')).body
    await t.request.put(`/api/admin/combos/${combo.id}`).set(H).send({ imageUrl: b.url })
    assert.ok(!fs.existsSync(fileOf(a.url)))
    assert.ok(fs.existsSync(fileOf(b.url)))
  })
})

describe('bulk status, duplicate, permanent delete', () => {
  test('bulk publish / draft / archive; a product in an active combo is reported, the rest change', async () => {
    const a = await newProduct({ status: 'draft' })
    const b = await newProduct({ status: 'draft' })
    let r = await t.request.post('/api/admin/products/bulk').set(H).send({ ids: [a.id, b.id], action: 'activate' })
    assert.deepEqual([r.status, r.body.updated, r.body.failed], [200, 2, 0])
    r = await t.request.post('/api/admin/products/bulk').set(H).send({ ids: [a.id, P['aria-3-seater-sofa']], action: 'archive' })
    assert.deepEqual([r.body.updated, r.body.failed], [1, 1])
    assert.equal(r.body.results.find((x) => !x.ok).code, 'PRODUCT_IN_COMBO')
    assert.equal((await q(`select status from products where id = $1`, [P['aria-3-seater-sofa']])).rows[0].status, 'active')
    r = await t.request.post('/api/admin/products/bulk').set(H).send({ ids: [b.id], action: 'draft' })
    assert.equal(r.body.updated, 1)
    assert.equal((await t.request.post('/api/admin/products/bulk').set(staffH).send({ ids: [b.id], action: 'activate' })).status, 403)
    assert.equal((await t.request.post('/api/admin/products/bulk').set(H).send({ ids: [], action: 'activate' })).status, 400)
  })

  test('duplicate makes a draft copy with finishes and shared photos, no stock; deleting the copy photo keeps the original', async () => {
    const src = await newProduct({ specs: { Width: '120 cm' } })
    await addFinish(src.id, 'Teak')
    const up = await t.request.post(`/api/admin/products/${src.id}/images`).set(H).attach('images', await jpg(), 'p.jpg')
    const photo = up.body.images[0]
    const r = await t.request.post(`/api/admin/products/${src.id}/duplicate`).set(H).send({})
    assert.equal(r.status, 201)
    assert.equal(r.body.sku, `${src.sku}-COPY`)
    assert.equal(r.body.name, `${src.name} (copy)`)
    assert.equal(r.body.status, 'draft')
    assert.equal(r.body.stock.onHand, 0)
    assert.deepEqual(r.body.specs, { Width: '120 cm' })
    assert.deepEqual(r.body.finishes.map((f) => f.name), ['Teak'])
    assert.equal(r.body.images[0].url, photo.url)
    const again = await t.request.post(`/api/admin/products/${src.id}/duplicate`).set(H).send({})
    assert.equal(again.body.sku, `${src.sku}-COPY-2`)
    assert.equal((await t.request.post(`/api/admin/products/${src.id}/duplicate`).set(H).send({ sku: src.sku })).status, 409)
    await t.request.delete(`/api/admin/products/${r.body.id}/images/${r.body.images[0].id}`).set(H)
    assert.ok(fs.existsSync(fileOf(photo.url)), 'the original still uses this photo')
  })

  test('permanent delete: only archived, never-ordered products outside combos; removes their photos', async () => {
    const sold = await newProduct()
    const o = await place([{ type: 'product', productId: sold.id, qty: 1 }], '9876522222')
    assert.equal(o.status, 201)
    await setStatus(o.body.orderNo, 'cancelled')
    await t.request.delete(`/api/admin/products/${sold.id}`).set(H)
    let r = await t.request.delete(`/api/admin/products/${sold.id}/permanent`).set(H)
    assert.deepEqual([r.status, r.body.error.code], [409, 'PRODUCT_HAS_ORDERS'])
    const p = await newProduct()
    const up = await t.request.post(`/api/admin/products/${p.id}/images`).set(H).attach('images', await jpg(), 'p.jpg')
    const url = up.body.images[0].url
    r = await t.request.delete(`/api/admin/products/${p.id}/permanent`).set(H)
    assert.deepEqual([r.status, r.body.error.code], [409, 'NOT_ARCHIVED'])
    await t.request.delete(`/api/admin/products/${p.id}`).set(H)
    assert.equal((await t.request.delete(`/api/admin/products/${p.id}/permanent`).set(staffH)).status, 403)
    r = await t.request.delete(`/api/admin/products/${p.id}/permanent`).set(H)
    assert.equal(r.status, 200)
    assert.equal((await q(`select count(*)::int n from products where id = $1`, [p.id])).rows[0].n, 0)
    assert.ok(!fs.existsSync(fileOf(url)))
    const archivedInCombo = P['aria-3-seater-sofa']
    await q(`update products set status = 'archived' where id = $1`, [archivedInCombo])
    r = await t.request.delete(`/api/admin/products/${archivedInCombo}/permanent`).set(H)
    assert.equal(r.body.error.code, 'PRODUCT_IN_COMBO')
    await q(`update products set status = 'active' where id = $1`, [archivedInCombo])
  })
})

describe('stock per finish', () => {
  test('switching on needs a finish and puts all stock on the first one; adjusting needs a finish', async () => {
    const p = await newProduct({ stock: 7 })
    let r = await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: true })
    assert.equal(r.body.error.code, 'NO_FINISHES')
    await addFinish(p.id, 'Teak', 0)
    await addFinish(p.id, 'Walnut', 1)
    r = await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: true })
    assert.equal(r.status, 200)
    assert.equal(r.body.stockByFinish, true)
    assert.deepEqual(r.body.finishes.map((f) => [f.name, f.onHand]), [['Teak', 7], ['Walnut', 0]])
    r = await t.request.post(`/api/admin/inventory/${p.id}/adjust`).set(H).send({ delta: 2, reason: 'restock' })
    assert.equal(r.body.error.code, 'FINISH_REQUIRED')
    const walnut = (await q(`select id from product_variants where product_id = $1 and name = 'Walnut'`, [p.id])).rows[0].id
    r = await t.request.post(`/api/admin/inventory/${p.id}/adjust`).set(H).send({ setTo: 3, reason: 'restock', finishId: walnut })
    assert.equal(r.status, 200)
    assert.deepEqual([r.body.onHand, r.body.finishes.find((f) => f.name === 'Walnut').onHand], [10, 3])
    const mv = await t.request.get(`/api/admin/inventory/${p.id}/movements`).set(H)
    assert.equal(mv.body.items[0].finish, 'Walnut')
    const detail = await t.request.get(`/api/admin/products/${p.id}`).set(H)
    assert.deepEqual(detail.body.finishes.map((f) => f.stock.onHand), [7, 3])
  })

  test('orders reserve, sell and release per finish; a sold-out finish blocks checkout even with other stock', async () => {
    const p = await newProduct({ stock: 4 })
    await addFinish(p.id, 'Oak', 0)
    await addFinish(p.id, 'Ebony', 1)
    await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: true })
    const ebony = (await q(`select id from product_variants where product_id = $1 and name = 'Ebony'`, [p.id])).rows[0].id
    await t.request.post(`/api/admin/inventory/${p.id}/adjust`).set(H).send({ setTo: 1, reason: 'restock', finishId: ebony })
    // product total 5, Ebony only 1
    let o = await place([{ type: 'product', productId: p.id, finish: 'Ebony', qty: 2 }], '9876533331')
    assert.deepEqual([o.status, o.body.error.code], [409, 'INSUFFICIENT_STOCK'])
    assert.equal(o.body.error.details[0].finish, 'Ebony')
    o = await place([{ type: 'product', productId: p.id, finish: 'Ebony', qty: 1 }], '9876533332')
    assert.equal(o.status, 201)
    assert.deepEqual(await fin(p.id), { Oak: [4, 0], Ebony: [1, 1] })
    assert.deepEqual(await inv(p.id), [5, 1])
    assert.equal((await q(`select variant_id from order_items oi join orders o on o.id = oi.order_id where o.order_no = $1`, [o.body.orderNo])).rows[0].variant_id, ebony)
    // the storefront marks Ebony sold out, Oak still in stock
    const pub = await t.request.get(`/api/products/${p.slug}`)
    assert.deepEqual(pub.body.finishes.map((f) => [f.name, f.stock]), [['Oak', 'in'], ['Ebony', 'out']])
    // renaming the finish does not break the release
    await q(`update product_variants set name = 'Ebony Black' where id = $1`, [ebony])
    await setStatus(o.body.orderNo, 'cancelled')
    assert.deepEqual(await fin(p.id), { Oak: [4, 0], 'Ebony Black': [1, 0] })
    assert.deepEqual(await inv(p.id), [5, 0])
    // a confirmed order turns reserved units of the finish into sold ones
    const o2 = await place([{ type: 'product', productId: p.id, finish: 'Oak', qty: 3 }], '9876533333')
    assert.equal((await setStatus(o2.body.orderNo, 'confirmed')).status, 200)
    assert.deepEqual(await fin(p.id), { Oak: [1, 0], 'Ebony Black': [1, 0] })
    assert.deepEqual(await inv(p.id), [2, 0])
    // switching back is refused while units are held, allowed otherwise
    const o3 = await place([{ type: 'product', productId: p.id, finish: 'Oak', qty: 1 }], '9876533334')
    let r = await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: false })
    assert.equal(r.body.error.code, 'STOCK_RESERVED')
    await setStatus(o3.body.orderNo, 'cancelled')
    r = await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: false })
    assert.deepEqual([r.status, r.body.stockByFinish, r.body.onHand], [200, false, 2])
  })

  test('a combo draws per-finish stock from the first finish; a finish with stock cannot be deleted', async () => {
    const sofa = P['aria-3-seater-sofa']
    await t.request.put(`/api/admin/inventory/${sofa}/settings`).set(H).send({ stockByFinish: true })
    const before = await fin(sofa)
    const combo = (await t.request.get('/api/combos/the-living-room-suite')).body
    const o = await place([{ type: 'combo', comboSlug: 'the-living-room-suite', picks: {}, qty: 1 }], '9876544441')
    assert.equal(o.status, 201, JSON.stringify(o.body))
    const after = await fin(sofa)
    assert.equal(after.Original[1] - before.Original[1], 1)
    const cfg = (await q(`select config from order_items oi join orders o on o.id = oi.order_id where o.order_no = $1`, [o.body.orderNo])).rows[0].config
    assert.ok(cfg.find((c) => c.productId === sofa).variantId)
    const orig = (await q(`select id from product_variants where product_id = $1 and name = 'Original'`, [sofa])).rows[0].id
    const del = await t.request.delete(`/api/admin/products/${sofa}/finishes/${orig}`).set(H)
    assert.deepEqual([del.status, del.body.error.code], [409, 'FINISH_HAS_STOCK'])
    await setStatus(o.body.orderNo, 'cancelled')
    assert.deepEqual(await fin(sofa), before)
    assert.ok(combo)
  })

  test('CSV stock import sets one finish; a finish is required for those products', async () => {
    const p = await newProduct({ stock: 2 })
    await addFinish(p.id, 'Ash', 0)
    await addFinish(p.id, 'Elm', 1)
    await t.request.put(`/api/admin/inventory/${p.id}/settings`).set(H).send({ stockByFinish: true })
    const csv = `sku,stock,finish\n${p.sku},6,Elm\n${p.sku},9,\n${p.sku},1,Birch\n`
    const v = await t.request.post('/api/admin/import/stock/validate').set(H).attach('file', Buffer.from(csv), 'stock.csv')
    assert.equal(v.status, 201)
    assert.equal(v.body.errorRows, 2)
    const a = await t.request.post(`/api/admin/import/${v.body.batchId}/apply`).set(H).send({})
    assert.equal(a.status, 200)
    assert.deepEqual(await fin(p.id), { Ash: [2, 0], Elm: [6, 0] })
    assert.deepEqual(await inv(p.id), [8, 0])
  })
})
