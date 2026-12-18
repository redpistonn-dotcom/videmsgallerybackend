// Phase 3 images: sharp pipeline (sniffing, auto-rotate, metadata stripped, WebP 480/960/1600 without upscaling),
// multi-upload with partial success, public `media` objects with srcset, file cleanup on delete, ZIP import (dry run / apply,
// SKU matching, junk / unmatched / rejected entries, zip-slip, entry and size limits, audit).
import { existsSync } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { bearer, createAdmin, login, setup } from './helpers.js'

let t, tok, staffTok, uploadDir
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const H = () => bearer(tok)
const product = async (slug) => (await q(`select id, sku, slug from products where slug = $1`, [slug])).rows[0]
const fileOf = (url) => path.join(uploadDir, url.replace(/^\/uploads\//, ''))

// test images (generated, nothing from disk)
const jpeg = (w, h, opts = {}) => {
  let img = sharp({ create: { width: w, height: h, channels: 3, background: '#6b1f2a' } }).jpeg({ quality: 70 })
  if (opts.orientation) img = img.withMetadata({ orientation: opts.orientation })
  if (opts.exif) img = img.withExif({ IFD0: { Artist: 'Secret Photographer', Copyright: 'private' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '17/1 23/1 0/1' } })
  return img.toBuffer()
}
const png = (w, h) => sharp({ create: { width: w, height: h, channels: 4, background: '#f3e3c3' } }).png().toBuffer()
const webp = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#3e4c59' } }).webp().toBuffer()

// minimal ZIP writer (stored or deflated entries). `declaredSize` lets a test lie about the uncompressed size.
function zipOf(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data = Buffer.alloc(0), deflate = false, declaredSize } of entries) {
    const n = Buffer.from(name, 'utf8')
    const body = deflate ? zlib.deflateRawSync(data) : data
    const size = declaredSize ?? data.length
    const crc = zlib.crc32(data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(deflate ? 8 : 0, 8)
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18)
    lh.writeUInt32LE(size, 22); lh.writeUInt16LE(n.length, 26); lh.writeUInt16LE(0, 28)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(deflate ? 8 : 0, 10)
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(size, 24)
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42)
    locals.push(lh, n, body)
    centrals.push(ch, n)
    offset += 30 + n.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}
const importZip = (buf, qs = '', auth = H()) => api().post(`/api/admin/import/images${qs}`).set(auth).attach('archive', buf, 'photos.zip')

// every uploaded image is deleted through the API at the end, which also removes its files
async function cleanup() {
  const rows = (await q(`select product_id, id from product_images where url like '/uploads/%'`)).rows
  for (const r of rows) await api().delete(`/api/admin/products/${r.product_id}/images/${r.id}`).set(H())
}

before(async () => {
  t = await setup()
  uploadDir = (await import('../src/services/storage.js')).uploadDir
  await createAdmin(t.db, { role: 'owner' })
  await createAdmin(t.db, { role: 'staff' })
  tok = await login(api(), { email: 'owner@test.dev', password: 'correct-horse-battery' })
  staffTok = await login(api(), { email: 'staff@test.dev', password: 'correct-horse-battery' })
})
after(async () => { await cleanup(); await t.db.close() })

describe('upload pipeline (POST /admin/products/:id/images)', () => {
  test('several files in "images": WebP renditions at real widths, metadata stripped, partial success reported', async () => {
    const p = await product('aria-3-seater-sofa')
    const r = await api().post(`/api/admin/products/${p.id}/images`).set(H())
      .attach('images', await jpeg(2000, 1000, { exif: true }), 'big photo.jpg')
      .attach('images', await png(700, 500), 'small.png')
      .attach('images', Buffer.from('MZ not an image'), 'evil.jpg')
      .field('alt', 'Aria sofa in burgundy')
    assert.equal(r.status, 201)
    assert.equal(r.body.uploaded.length, 2)
    assert.deepEqual(r.body.rejected.map((x) => [x.file, x.code]), [['evil.jpg', 'INVALID_FILE_TYPE']])
    const mine = r.body.images.filter((i) => r.body.uploaded.some((u) => u.imageId === i.id))
    const big = mine.find((i) => i.width === 1600)
    const small = mine.find((i) => i.width === 700)
    assert.deepEqual(Object.keys(big.variants), ['480', '960', '1600'])
    assert.deepEqual([big.width, big.height], [1600, 800])
    assert.equal(big.url, big.variants['1600'])
    assert.equal(big.srcset, `${big.variants['480']} 480w, ${big.variants['960']} 960w, ${big.variants['1600']} 1600w`)
    assert.deepEqual(Object.keys(small.variants), ['480', '700'], 'no upscaling: the 700 px original tops out at 700')
    assert.equal(big.alt, 'Aria sofa in burgundy')
    for (const [w, url] of Object.entries(big.variants)) {
      assert.match(url, /^\/uploads\/[0-9a-f-]{36}-\d+\.webp$/)
      const got = await api().get(url).buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))) })
      assert.equal(got.status, 200)
      assert.equal(got.headers['content-type'], 'image/webp')
      const meta = await sharp(got.body).metadata()
      assert.equal(meta.format, 'webp')
      assert.equal(meta.width, Number(w))
      assert.equal(meta.exif, undefined, 'EXIF / GPS stripped')
      assert.ok(!got.body.includes(Buffer.from('Secret Photographer')))
    }
  })

  test('EXIF orientation is applied (portrait photo stays portrait), width/height describe the stored image', async () => {
    const p = await product('milano-l-shape-sofa')
    const r = await api().post(`/api/admin/products/${p.id}/images`).set(H()).attach('images', await jpeg(600, 400, { orientation: 6 }), 'phone.jpg')
    assert.equal(r.status, 201)
    const img = r.body.images.find((i) => i.id === r.body.uploaded[0].imageId)
    assert.deepEqual([img.width, img.height], [400, 600])
    assert.deepEqual(Object.keys(img.variants), ['400'])
  })

  test('nothing usable -> 400 with the reason; corrupt image -> INVALID_IMAGE; empty request -> FILE_REQUIRED', async () => {
    const p = await product('verona-accent-sofa')
    const one = await api().post(`/api/admin/products/${p.id}/images`).set(H()).attach('images', Buffer.from('%PDF-1.7 nope'), 'doc.jpg')
    assert.deepEqual([one.status, one.body.error.code], [400, 'INVALID_FILE_TYPE'])
    const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)])
    const two = await api().post(`/api/admin/products/${p.id}/images`).set(H()).attach('images', corrupt, 'a.jpg').attach('images', Buffer.from('x'.repeat(20)), 'b.png')
    assert.deepEqual([two.status, two.body.error.code], [400, 'NO_VALID_IMAGES'])
    assert.deepEqual(two.body.error.details.rejected.map((x) => x.code), ['INVALID_IMAGE', 'INVALID_FILE_TYPE'])
    const none = await api().post(`/api/admin/products/${p.id}/images`).set(H()).field('alt', 'x')
    assert.deepEqual([none.status, none.body.error.code], [400, 'FILE_REQUIRED'])
    assert.equal((await q(`select count(*)::int n from product_images where product_id = $1`, [p.id])).rows[0].n, 0)
    assert.equal((await api().post(`/api/admin/products/${p.id}/images`).set(bearer(staffTok)).attach('images', await png(20, 20), 'x.png')).status, 403)
  })

  test('public product JSON: images[] unchanged (string URLs), media[] objects with srcset; primary via isPrimary; delete removes files', async () => {
    const p = await product('aria-3-seater-sofa')
    const pub = (await api().get(`/api/products/${p.slug}`)).body
    assert.ok(pub.images.every((u) => typeof u === 'string'))
    assert.equal(pub.media.length, pub.images.length)
    assert.deepEqual(pub.media.map((m) => m.url), pub.images)
    const m = pub.media.find((x) => x.width === 1600)
    assert.ok(m && m.srcset.endsWith(' 1600w') && m.height === 800 && m.alt === 'Aria sofa in burgundy')
    const admin = (await api().get(`/api/admin/products/${p.id}`).set(H())).body
    const target = admin.images.find((i) => i.width === 700)
    const patched = await api().patch(`/api/admin/products/${p.id}/images/${target.id}`).set(H()).send({ isPrimary: true })
    assert.equal(patched.status, 200)
    assert.equal((await api().get(`/api/products/${p.slug}`)).body.media[0].url, target.url, 'primary first')
    const files = Object.values(target.variants).map(fileOf)
    assert.ok(files.every((f) => existsSync(f)))
    assert.equal((await api().delete(`/api/admin/products/${p.id}/images/${target.id}`).set(H())).status, 200)
    assert.ok(files.every((f) => !existsSync(f)), 'every rendition is deleted with the image')
    assert.equal((await api().get(target.variants['480'])).status, 404)
  })
})

describe('ZIP import (POST /admin/import/images)', () => {
  test('dry run by default: matches SKUs (any folder, -n / _n positions), lists unmatched and rejected, writes nothing', async () => {
    const [a, b] = [await product('aria-3-seater-sofa'), await product('milano-l-shape-sofa')]
    const zip = zipOf([
      { name: `shoot/${a.sku}.jpg`, data: await jpeg(1200, 800) },
      { name: `shoot/${a.sku}-2.png`, data: await png(500, 500), deflate: true },
      { name: `${b.sku.toLowerCase()}_3.webp`, data: await webp(300, 200) },
      { name: 'shoot/', data: Buffer.alloc(0) },
      { name: '__MACOSX/shoot/._x.jpg', data: Buffer.from('junk') },
      { name: 'unknown-sku.jpg', data: await jpeg(50, 50) },
      { name: `${b.sku}.txt`, data: Buffer.from('notes') },
      { name: `${b.sku}.jpg`, data: Buffer.from('not really a jpeg at all') },
      { name: `copy/${a.sku}.JPG`, data: await jpeg(60, 60) },
    ])
    const before = (await q(`select count(*)::int n from product_images`)).rows[0].n
    const r = await importZip(zip)
    assert.equal(r.status, 200)
    assert.equal(r.body.dryRun, true)
    assert.equal(r.body.applied, 0)
    assert.deepEqual(r.body.matched.map((m) => [m.file, m.sku, m.position]), [[`shoot/${a.sku}.jpg`, a.sku, 1], [`shoot/${a.sku}-2.png`, a.sku, 2], [`${b.sku.toLowerCase()}_3.webp`, b.sku, 3]])
    assert.equal(r.body.matched[0].productId, a.id)
    assert.ok(r.body.matched[0].productName)
    assert.deepEqual(r.body.unmatched, ['unknown-sku.jpg'])
    assert.deepEqual(r.body.rejected.map((x) => x.file).sort(), [`${b.sku}.jpg`, `${b.sku}.txt`, `copy/${a.sku}.JPG`].sort())
    assert.equal((await q(`select count(*)::int n from product_images`)).rows[0].n, before)
    assert.equal((await q(`select count(*)::int n from audit_log where action = 'product.images.import'`)).rows[0].n, 0)
  })

  test('apply: images appended, <SKU>.jpg becomes primary, audited once', async () => {
    const a = await product('verona-accent-sofa')
    const had = (await q(`select count(*)::int n from product_images where product_id = $1`, [a.id])).rows[0].n
    await api().post(`/api/admin/products/${a.id}/images/url`).set(H()).send({ url: 'https://cdn.example.com/verona.jpg' })
    const zip = zipOf([{ name: `${a.sku}-2.jpg`, data: await jpeg(900, 600) }, { name: `${a.sku}.jpg`, data: await jpeg(1000, 700) }])
    const r = await importZip(zip, '?dryRun=false')
    assert.equal(r.status, 200)
    assert.deepEqual([r.body.dryRun, r.body.applied, r.body.rejected.length], [false, 2, 0])
    const imgs = (await api().get(`/api/admin/products/${a.id}`).set(H())).body.images
    assert.equal(imgs.length, had + 3)
    const primary = imgs.find((i) => i.isPrimary)
    assert.deepEqual([primary.width, primary.height], [1000, 700])
    assert.ok(primary.variants && primary.url.endsWith('-1000.webp'))
    const audit = (await q(`select diff from audit_log where action = 'product.images.import'`)).rows
    assert.equal(audit.length, 1)
    assert.equal(audit[0].diff.applied, 2)
    assert.equal((await api().get(`/api/products/${a.slug}`)).body.media[0].url, primary.url)
  })

  test('unsafe names (zip-slip, absolute paths) are refused before anything is read', async () => {
    for (const name of ['../evil.jpg', 'shoot/../../evil.jpg', '/etc/evil.jpg', 'C:\\evil.jpg']) {
      const r = await importZip(zipOf([{ name, data: await jpeg(20, 20) }]), '?dryRun=false')
      assert.equal(r.status, 400, name)
      assert.equal(r.body.error.code, 'UNSAFE_ARCHIVE', name)
    }
    assert.ok(!existsSync(path.join(uploadDir, '..', 'evil.jpg')))
  })

  test('limits: not a zip, more than 500 entries, oversized entry, oversized total; staff cannot import', async () => {
    const notZip = await importZip(Buffer.from('this is not a zip file at all'))
    assert.deepEqual([notZip.status, notZip.body.error.code], [400, 'INVALID_ARCHIVE'])
    const many = await importZip(zipOf(Array.from({ length: 501 }, (_, i) => ({ name: `f${i}.jpg`, data: Buffer.from('x') }))))
    assert.deepEqual([many.status, many.body.error.code], [413, 'TOO_MANY_ENTRIES'])
    const a = await product('aria-3-seater-sofa')
    const big = await importZip(zipOf([{ name: `${a.sku}-5.jpg`, data: Buffer.alloc(200, 1), deflate: true, declaredSize: 16 * 1024 * 1024 }]))
    assert.equal(big.status, 200)
    assert.deepEqual(big.body.rejected, [{ file: `${a.sku}-5.jpg`, reason: 'Larger than 15 MB' }])
    const huge = await importZip(zipOf([
      { name: 'a.jpg', data: Buffer.alloc(100), deflate: true, declaredSize: 300 * 1024 * 1024 },
      { name: 'b.jpg', data: Buffer.alloc(100), deflate: true, declaredSize: 300 * 1024 * 1024 },
    ]))
    assert.deepEqual([huge.status, huge.body.error.code], [413, 'ARCHIVE_TOO_LARGE'])
    assert.equal((await importZip(zipOf([{ name: 'x.jpg', data: await jpeg(10, 10) }]), '', bearer(staffTok))).status, 403)
    const missing = await api().post('/api/admin/import/images').set(H()).field('x', '1')
    assert.deepEqual([missing.status, missing.body.error.code], [400, 'FILE_REQUIRED'])
  })
})
