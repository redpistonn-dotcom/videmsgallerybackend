import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, login, setup } from './helpers.js'

let t, H
const q = (sql, params) => t.db.query(sql, params)
const HEAD = 'sku,name,slug,category,price,mrp,material,description,tag,kind,tone,status,stock,low_stock_threshold,image_urls'
const upload = (csv, kind = 'products', name = 'import.csv') => t.request.post(`/api/admin/import/${kind}/validate`).set(H).attach('file', Buffer.from(csv), name)
const apply = (id, body = {}) => t.request.post(`/api/admin/import/${id}/apply`).set(H).send(body)
const count = async (where, params = []) => (await q(`select count(*)::int n from products where ${where}`, params)).rows[0].n

before(async () => {
  t = await setup()
  H = bearer(await login(t.request, await createAdmin(t.db, { role: 'admin' })))
})
after(() => t.db.close())

describe('import validation', () => {
  test('template and column docs are available', async () => {
    const r = await t.request.get('/api/admin/import/template.csv').set(H)
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /text\/csv/)
    assert.ok(r.text.startsWith(HEAD))
    assert.ok((await t.request.get('/api/admin/import/template.csv?kind=stock').set(H)).text.startsWith('sku,stock'))
    assert.ok((await t.request.get('/api/admin/import/columns').set(H)).body.columns.products.includes('image_urls'))
  })

  test('reports per-row errors with field and message, and counts', async () => {
    const csv = [
      HEAD,
      'OK-1,Good One,good-one,sofas,1000,1500,Teak,,,,,active,5,2,https://cdn.example.com/a.jpg|https://cdn.example.com/b.jpg', // ok (row 2)
      'OK-1,Dup Sku,dup-sku,sofas,1000,1500,,,,,,,,,', // duplicate SKU in file (row 3)
      'BAD-2,Bad Price,bad-price,sofas,abc,1500,,,,,,,,,', // price not numeric (row 4)
      'BAD-3,MRP Low,mrp-low,sofas,2000,1500,,,,,,,,,', // mrp < price (row 5)
      'BAD-4,No Cat,no-cat,nope,1000,1500,,,,,,,,,', // unknown category (row 6)
      'BAD-5,Bad Img,bad-img,sofas,1000,1500,,,,,,,,,ftp://x/a.jpg', // row 7
      'BAD-6,Same Slug,good-one,sofas,1000,1500,,,,,,,,,', // duplicate slug in file (row 8)
      'BAD-7,,,sofas,1000,1500,,,,,,,,,', // missing name (row 9)
      'BAD-8,Neg Stock,neg-stock,sofas,1000,1500,,,,,,,-3,,', // row 10
      'VG-0001,,,,38900,52900,,,,,,,,,', // existing SKU: price update only (row 11) ok
      'BAD-9,Slug Taken,aria-3-seater-sofa,sofas,1000,1500,,,,,,,,,', // slug used by a DB product (row 12)
      'BAD-10,Tone,bad-tone,sofas,1000,1500,,,,,red,,,,', // row 13
    ].join('\n')
    const r = await upload(csv)
    assert.equal(r.status, 201)
    assert.deepEqual([r.body.totalRows, r.body.okRows, r.body.errorRows], [12, 2, 10])
    const by = Object.fromEntries(r.body.errors.map((e) => [e.row, e]))
    assert.deepEqual([by[3].field, by[4].field, by[5].field, by[6].field, by[7].field, by[8].field, by[9].field, by[10].field, by[12].field, by[13].field],
      ['sku', 'price', 'mrp', 'category', 'image_urls', 'slug', 'name', 'stock', 'slug', 'tone'])
    assert.match(by[3].message, /Duplicate SKU in file \(first seen on row 2\)/)
    assert.match(by[12].message, /already used by SKU VG-0001/)
    assert.ok(r.body.batchId)
    const b = await t.request.get(`/api/admin/import/${r.body.batchId}`).set(H)
    assert.equal(b.body.status, 'validated')
    assert.equal(b.body.summary.rows, undefined)
  })

  test('rejects missing file, wrong type, missing columns, empty file', async () => {
    assert.equal((await t.request.post('/api/admin/import/products/validate').set(H)).status, 400)
    assert.equal((await upload('a,b\n1,2', 'products', 'x.exe')).status, 400)
    const miss = await upload('sku,name\nA1,x')
    assert.equal(miss.status, 400)
    assert.match(miss.body.error.message, /Missing required column/)
    assert.equal((await upload(HEAD + '\n')).status, 400)
    assert.equal((await upload('sku,price\nA,1', 'nonsense')).status, 400)
  })
})

describe('import apply', () => {
  test('creates and updates by SKU, maps images (first = primary), sets stock + ledger, and cannot be applied twice', async () => {
    const csv = [
      HEAD,
      'IMP-1,Import Chair,,chairs,5000,6500,Oak,A chair,New,chair,#334455,active,12,4,https://cdn.example.com/c1.jpg|https://cdn.example.com/c2.jpg',
      'IMP-2,Import Lamp,import-lamp-custom,lighting,2500.50,3000,,,,,,draft,0,,',
      'VG-0001,,,,39900,52900,,,,,,,30,,https://cdn.example.com/aria.jpg', // update price + stock + image
    ].join('\n')
    const v = await upload(csv)
    assert.deepEqual([v.body.okRows, v.body.errorRows], [3, 0])
    const a = await apply(v.body.batchId)
    assert.equal(a.status, 200)
    assert.deepEqual([a.body.created, a.body.updated, a.body.imagesSet], [2, 1, 2])
    const chair = (await t.request.get('/api/products/import-chair')).body
    assert.deepEqual([chair.price, chair.mrp, chair.category, chair.stock, chair.images], [5000, 6500, 'chairs', 'in', ['https://cdn.example.com/c1.jpg', 'https://cdn.example.com/c2.jpg']])
    assert.equal((await t.request.get('/api/products/import-lamp-custom')).status, 404) // draft stays hidden
    const aria = (await t.request.get('/api/products/aria-3-seater-sofa')).body
    assert.deepEqual([aria.price, aria.mrp, aria.images], [39900, 52900, ['https://cdn.example.com/aria.jpg']])
    const inv = (await q(`select qty_on_hand from inventory i join products p on p.id = i.product_id where p.sku = 'VG-0001'`)).rows[0]
    assert.equal(inv.qty_on_hand, 30)
    assert.ok((await q(`select 1 from inventory_movements m join products p on p.id = m.product_id where p.sku = 'VG-0001' and m.reason = 'import' and m.delta = 5`)).rowCount === 1)
    assert.equal((await q(`select price_paise from products where sku = 'IMP-2'`)).rows[0].price_paise, 250050)
    const again = await apply(v.body.batchId)
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'BATCH_NOT_APPLICABLE')
    assert.equal((await t.request.get(`/api/admin/import/${v.body.batchId}`).set(H)).body.status, 'applied')
  })

  test('requireClean refuses a file that still has invalid rows; otherwise valid rows apply and bad rows are skipped', async () => {
    const csv = [HEAD, 'PART-1,Part One,,sofas,1000,1500,,,,,,active,1,,', 'PART-2,Part Two,,sofas,x,1500,,,,,,,,,'].join('\n')
    const v = await upload(csv)
    assert.equal((await apply(v.body.batchId, { requireClean: true })).status, 409)
    const a = await apply(v.body.batchId)
    assert.equal(a.status, 200)
    assert.deepEqual([a.body.created, a.body.skippedInvalidRows], [1, 1])
    assert.equal(await count(`sku in ('PART-1','PART-2')`), 1)
  })

  test('ATOMIC: a failure while applying rolls back every row of the batch', async () => {
    const csv = [HEAD, 'ATM-1,Atomic One,,sofas,1000,1500,,,,,,active,3,,', 'ATM-2,Atomic Two,race-slug,sofas,1000,1500,,,,,,active,3,,https://cdn.example.com/x.jpg', 'ATM-3,Atomic Three,,sofas,1000,1500,,,,,,active,3,,'].join('\n')
    const v = await upload(csv)
    assert.equal(v.body.okRows, 3)
    // someone else takes the slug between validation and apply
    await q(`insert into products (sku, slug, name, category_id, price_paise, mrp_paise) select 'RACE-1','race-slug','Racer', id, 100, 200 from categories limit 1`)
    const stockBefore = (await q(`select count(*)::int n from inventory_movements`)).rows[0].n
    const a = await apply(v.body.batchId)
    assert.equal(a.status, 422)
    assert.equal(a.body.error.code, 'IMPORT_FAILED')
    assert.equal(await count(`sku like 'ATM-%'`), 0)
    assert.equal((await q(`select count(*)::int n from inventory_movements`)).rows[0].n, stockBefore)
    assert.equal((await q(`select count(*)::int n from product_images where url like '%/x.jpg'`)).rows[0].n, 0)
    const b = await t.request.get(`/api/admin/import/${v.body.batchId}`).set(H)
    assert.equal(b.body.status, 'failed')
    assert.ok(b.body.summary.applyError)
  })

  test('stock-only and price-only imports', async () => {
    const s = await upload('sku,stock,low_stock_threshold\nVG-0002,40,6\nNOPE-1,5,\nVG-0003,-1,', 'stock')
    assert.deepEqual([s.body.okRows, s.body.errorRows], [1, 2])
    assert.equal((await apply(s.body.batchId)).status, 200)
    const inv = (await q(`select qty_on_hand, low_stock_threshold from inventory i join products p on p.id = i.product_id where p.sku = 'VG-0002'`)).rows[0]
    assert.deepEqual(inv, { qty_on_hand: 40, low_stock_threshold: 6 })
    const p = await upload('sku,price,mrp\nVG-0002,60000,\nVG-0003,99999999999,\nVG-0004,50000,40000', 'prices')
    assert.deepEqual([p.body.okRows, p.body.errorRows], [1, 2])
    assert.equal((await apply(p.body.batchId)).status, 200)
    const row = (await q(`select price_paise, mrp_paise from products where sku = 'VG-0002'`)).rows[0]
    assert.deepEqual(row, { price_paise: 6000000, mrp_paise: 8200000 })
  })

  test('stock cannot be set below units reserved by open orders (validation)', async () => {
    await q(`update inventory set qty_reserved = 4 where product_id = (select id from products where sku = 'VG-0005')`)
    const s = await upload('sku,stock\nVG-0005,2', 'stock')
    assert.equal(s.body.errorRows, 1)
    assert.match(s.body.errors[0].message, /reserved/)
  })
})

describe('import at scale', () => {
  test('5,000 rows validate and apply in one transaction with set-based queries', async () => {
    const rows = [HEAD]
    for (let i = 1; i <= 5000; i++) rows.push(`BULK-${String(i).padStart(5, '0')},Bulk Product ${i},,${['sofas', 'beds', 'chairs'][i % 3]},${1000 + i},${1500 + i},Wood,,,,,active,${i % 50},3,https://cdn.example.com/bulk/${i}.jpg`)
    rows.push('BULK-00001,Duplicate,,sofas,1,2,,,,,,,,,') // duplicate SKU
    rows.push('BULK-BAD,Bad,,sofas,0,2,,,,,,,,,') // price must be > 0
    const t0 = Date.now()
    const v = await upload(rows.join('\n'))
    const tv = Date.now() - t0
    assert.deepEqual([v.body.totalRows, v.body.okRows, v.body.errorRows], [5002, 5000, 2])
    const t1 = Date.now()
    const a = await apply(v.body.batchId)
    const ta = Date.now() - t1
    assert.equal(a.status, 200)
    assert.deepEqual([a.body.created, a.body.imagesSet], [5000, 5000])
    assert.equal(await count(`sku like 'BULK-%'`), 5000)
    assert.equal((await q(`select count(*)::int n from product_images pi join products p on p.id = pi.product_id where p.sku like 'BULK-%' and pi.is_primary`)).rows[0].n, 5000)
    assert.equal((await q(`select count(*)::int n from inventory i join products p on p.id = i.product_id where p.sku like 'BULK-%'`)).rows[0].n, 5000)
    console.log(`      5,000 rows: validate ${tv} ms, apply ${ta} ms`)
    assert.ok(tv < 20_000 && ta < 60_000)
  })
})
