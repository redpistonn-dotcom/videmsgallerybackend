// Images added by web address are copied into our storage (admin "add by URL" and CSV image_urls), with SSRF guards.
import './env-imagecopy.js'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { bearer, createAdmin, login, setup } from './helpers.js'

let t, H, rimg, uploadDir, catId
const png = () => sharp({ create: { width: 1200, height: 900, channels: 3, background: '#445566' } }).png().toBuffer()
const fileOf = (url) => path.join(uploadDir, url.split('/uploads/')[1])

before(async () => {
  t = await setup()
  rimg = await import('../src/services/remoteImage.js')
  ;({ uploadDir } = await import('../src/services/storage.js'))
  H = bearer(await login(t.request, await createAdmin(t.db, { role: 'owner' })))
  catId = (await t.db.query(`select id from categories where slug = 'sofas'`)).rows[0].id
})
after(() => { rimg.setRemoteImageFetcher(); return t.db.close() })

describe('address safety', () => {
  test('non-public addresses are refused', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1'])
      assert.equal(rimg.isBlockedAddress(ip), true, ip)
    for (const ip of ['8.8.8.8', '151.101.1.69', '2606:4700::6810:84e5']) assert.equal(rimg.isBlockedAddress(ip), false, ip)
  })

  test('the real downloader refuses internal hosts, odd ports and credentials before sending anything', async () => {
    rimg.setRemoteImageFetcher()
    for (const url of ['http://127.0.0.1/x.jpg', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/x.png', 'https://example.com:8443/x.jpg', 'https://user:pw@example.com/x.jpg', 'ftp://example.com/x.jpg'])
      await assert.rejects(() => rimg.copyRemoteImage(url), (e) => e.code === 'IMAGE_DOWNLOAD_FAILED', url)
    // a name that resolves to loopback is caught at connect time
    await assert.rejects(() => rimg.copyRemoteImage('http://localhost/x.jpg'), (e) => e.code === 'IMAGE_DOWNLOAD_FAILED' && /public internet/.test(e.message))
  })
})

describe('copying', () => {
  test('add by URL stores resized copies; a failed download is a clear 422 and adds nothing', async () => {
    const seen = []
    rimg.setRemoteImageFetcher(async (url) => { seen.push(url); if (url.includes('missing')) throw Object.assign(new Error('x'), {}); return png() })
    const p = (await t.request.post('/api/admin/products').set(H).send({ sku: 'RI-1', name: 'Remote one', categoryId: catId, price: 10, mrp: 10 })).body
    const r = await t.request.post(`/api/admin/products/${p.id}/images/url`).set(H).send({ url: 'https://images.example.com/sofa.png', alt: 'sofa' })
    assert.equal(r.status, 201)
    assert.equal(r.body.copied, true)
    const img = r.body.images[0]
    assert.match(img.url, /^\/uploads\/[0-9a-f-]{36}-1200\.webp$/)
    assert.deepEqual(Object.keys(img.variants), ['480', '960', '1200'])
    assert.ok(fs.existsSync(fileOf(img.url)))
    const bad = await t.request.post(`/api/admin/products/${p.id}/images/url`).set(H).send({ url: 'https://images.example.com/missing.png' })
    assert.deepEqual([bad.status, bad.body.error.code], [422, 'IMAGE_DOWNLOAD_FAILED'])
    rimg.setRemoteImageFetcher(async () => Buffer.from('<html>not an image</html>'))
    const junk = await t.request.post(`/api/admin/products/${p.id}/images/url`).set(H).send({ url: 'https://images.example.com/page.html' })
    assert.equal(junk.status, 400)
    assert.equal((await t.request.get(`/api/admin/products/${p.id}`).set(H)).body.images.length, 1)
    assert.deepEqual(seen, ['https://images.example.com/sofa.png', 'https://images.example.com/missing.png'])
  })

  test('CSV image_urls are copied; one that fails is linked as-is and reported; replaced photos are cleaned up', async () => {
    rimg.setRemoteImageFetcher(async (url) => { if (url.includes('broken')) throw rimgError(); return png() })
    const csv = (urls) => `sku,name,category,price,mrp,image_urls\nRI-CSV,Remote csv,sofas,100,120,${urls}\n`
    const run = async (text) => {
      const v = await t.request.post('/api/admin/import/products/validate').set(H).attach('file', Buffer.from(text), 'p.csv')
      return t.request.post(`/api/admin/import/${v.body.batchId}/apply`).set(H).send({})
    }
    let a = await run(csv('https://cdn.example.com/a.png|https://cdn.example.com/broken.png'))
    assert.equal(a.status, 200)
    assert.deepEqual([a.body.imagesCopied, a.body.imagesLinked], [1, 1])
    assert.equal(a.body.imageWarnings[0].url, 'https://cdn.example.com/broken.png')
    const pid = (await t.db.query(`select id from products where sku = 'RI-CSV'`)).rows[0].id
    let imgs = (await t.request.get(`/api/admin/products/${pid}`).set(H)).body.images
    assert.match(imgs[0].url, /^\/uploads\//)
    assert.ok(imgs[0].isPrimary)
    assert.equal(imgs[1].url, 'https://cdn.example.com/broken.png')
    const old = imgs[0]
    a = await run(csv('https://cdn.example.com/c.png'))
    assert.equal(a.body.imagesCopied, 1)
    imgs = (await t.request.get(`/api/admin/products/${pid}`).set(H)).body.images
    assert.equal(imgs.length, 1)
    for (const u of Object.values(old.variants)) assert.ok(!fs.existsSync(fileOf(u)), 'replaced photo removed')
  })
})

function rimgError() {
  return Object.assign(new Error('nope'), { status: 422, code: 'IMAGE_DOWNLOAD_FAILED' })
}

describe('unsafe addresses in a CSV', () => {
  test('an internal address is dropped, never stored as the photo (B-259)', async () => {
    rimg.setRemoteImageFetcher(async () => png())
    const text = `sku,name,category,price,mrp,image_urls\nRI-UNSAFE,Unsafe test,sofas,100,120,http://169.254.169.254/latest/meta-data/x.jpg|https://cdn.example.com/ok.png\n`
    const v = await t.request.post('/api/admin/import/products/validate').set(H).attach('file', Buffer.from(text), 'p.csv')
    const a = await t.request.post(`/api/admin/import/${v.body.batchId}/apply`).set(H).send({})
    assert.equal(a.status, 200)
    assert.deepEqual([a.body.imagesCopied, a.body.imagesDropped, a.body.imagesLinked], [1, 1, 0])
    const pid = (await t.db.query(`select id from products where sku = 'RI-UNSAFE'`)).rows[0].id
    const imgs = (await t.request.get(`/api/admin/products/${pid}`).set(H)).body.images
    assert.equal(imgs.length, 1)
    assert.ok(!imgs.some((i) => i.url.includes('169.254')))
    assert.ok(imgs[0].isPrimary)
  })
})
