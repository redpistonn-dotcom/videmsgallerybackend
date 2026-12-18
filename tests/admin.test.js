import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'

process.env.GOOGLE_CLIENT_ID = 'admin-test-client.apps.googleusercontent.com'
process.env.JWT_EXPIRES_IN = '15m'
process.env.ADMIN_REFRESH_TTL_DAYS = '7'
process.env.ADMIN_ORIGINS = 'http://localhost:5174'

let t, owner, staff, adminU, tok, P
let google
const googleCredentials = new Map()
const q = (sql, params) => t.db.query(sql, params)
const H = (k) => bearer(tok[k])
const adminRefreshCookie = (r) => {
  const c = [].concat(r.headers['set-cookie'] || []).find((x) => x.startsWith('vg_admin_rt='))
  return c ? c.slice('vg_admin_rt='.length).split(';')[0] : null
}
const withAdminRefresh = (req, token) => req.set('Cookie', `vg_admin_rt=${token}`).set('X-VG-Client', 'admin')

before(async () => {
  t = await setup()
  owner = await createAdmin(t.db, { role: 'owner' })
  staff = await createAdmin(t.db, { role: 'staff' })
  adminU = await createAdmin(t.db, { role: 'admin' })
  tok = { owner: await login(t.request, owner), staff: await login(t.request, staff), admin: await login(t.request, adminU) }
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp', 'luna-coffee-table', 'milano-l-shape-sofa')
  google = await import('../src/services/googleIdentity.js')
  google.setGoogleTokenVerifierForTests(async (credential, audience) => {
    assert.equal(audience, process.env.GOOGLE_CLIENT_ID)
    if (!googleCredentials.has(credential)) throw new Error('invalid fake credential')
    return googleCredentials.get(credential)
  })
})
after(async () => {
  google?.setGoogleTokenVerifierForTests(null)
  await t.db.close()
})

describe('admin authentication', () => {
  test('login returns a token; me works; no/invalid token is 401', async () => {
    const r = await t.request.post('/api/admin/auth/login').send(owner)
    assert.equal(r.status, 200)
    assert.equal(r.body.admin.role, 'owner')
    assert.equal(r.body.admin.password_hash, undefined)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(r.body.token))).body.admin.email, owner.email)
    assert.equal((await t.request.get('/api/admin/auth/me')).status, 401)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer('x.y.z'))).status, 401)
    assert.equal((await t.request.get('/api/admin/products')).status, 401)
  })

  test('refresh rotates its HttpOnly cookie; replay revokes the whole admin session family', async () => {
    const user = await createAdmin(t.db, { role: 'admin', email: 'refresh-admin@test.dev' })
    const signedIn = await t.request.post('/api/admin/auth/login').send(user)
    assert.equal(signedIn.status, 200)
    const firstCookie = adminRefreshCookie(signedIn)
    assert.ok(firstCookie)
    assert.equal(signedIn.body.refreshToken, undefined)
    assert.match(signedIn.headers['set-cookie'][0], /HttpOnly/i)
    assert.match(signedIn.headers['set-cookie'][0], /Path=\/api\/admin\/auth/i)
    assert.match(signedIn.headers['set-cookie'][0], /Max-Age=604800/i)
    const claims = JSON.parse(Buffer.from(signedIn.body.token.split('.')[1], 'base64url').toString())
    assert.equal(claims.exp - claims.iat, 15 * 60)

    const storefrontOrigin = await withAdminRefresh(t.request.post('/api/admin/auth/refresh'), firstCookie)
      .set('Origin', 'http://localhost:5173').send({})
    assert.equal(storefrontOrigin.status, 403)
    const rotated = await withAdminRefresh(t.request.post('/api/admin/auth/refresh'), firstCookie)
      .set('Origin', 'http://localhost:5174').send({})
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body))
    const secondCookie = adminRefreshCookie(rotated)
    assert.ok(secondCookie)
    assert.notEqual(secondCookie, firstCookie)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(signedIn.body.token))).status, 200)

    const replay = await withAdminRefresh(t.request.post('/api/admin/auth/refresh'), firstCookie).send({})
    assert.equal(replay.status, 401)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(rotated.body.token))).status, 401)
  })

  test('logout revokes the refresh family and its outstanding access token', async () => {
    const user = await createAdmin(t.db, { role: 'staff', email: 'logout-admin@test.dev' })
    const signedIn = await t.request.post('/api/admin/auth/login').send(user)
    const cookie = adminRefreshCookie(signedIn)
    const denied = await t.request.post('/api/admin/auth/logout').send({})
    assert.equal(denied.status, 403)
    const loggedOut = await withAdminRefresh(t.request.post('/api/admin/auth/logout'), cookie).send({})
    assert.equal(loggedOut.status, 200)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(signedIn.body.token))).status, 401)
  })

  test('wrong password and unknown email give the same generic 401 (no user enumeration)', async () => {
    const a = await t.request.post('/api/admin/auth/login').send({ email: owner.email, password: 'wrong-password-1' })
    const b = await t.request.post('/api/admin/auth/login').send({ email: 'nobody@test.dev', password: 'wrong-password-1' })
    assert.equal(a.status, 401)
    assert.deepEqual(a.body, b.body)
    assert.equal(a.body.error.message, 'Invalid email or password')
  })

  test('locks the account for 15 minutes after 5 failures (still generic), unlocks afterwards', async () => {
    const lu = await createAdmin(t.db, { role: 'staff', email: 'lock@test.dev', password: 'lockout-password-1' })
    for (let i = 0; i < 5; i++) assert.equal((await t.request.post('/api/admin/auth/login').send({ email: lu.email, password: 'nope-nope-nope' })).status, 401)
    const row = (await q(`select locked_until from admin_users where email = $1`, [lu.email])).rows[0]
    assert.ok(new Date(row.locked_until) > new Date(Date.now() + 14 * 60_000))
    const locked = await t.request.post('/api/admin/auth/login').send(lu) // correct password, but locked
    assert.equal(locked.status, 401)
    assert.equal(locked.body.error.message, 'Invalid email or password')
    await q(`update admin_users set locked_until = now() - interval '1 minute' where email = $1`, [lu.email])
    assert.equal((await t.request.post('/api/admin/auth/login').send(lu)).status, 200)
    assert.equal((await q(`select failed_logins from admin_users where email = $1`, [lu.email])).rows[0].failed_logins, 0)
  })

  test('change-password verifies the current one, enforces length and revokes old tokens', async () => {
    const u = await createAdmin(t.db, { role: 'admin', email: 'pw@test.dev', password: 'first-password-123' })
    const old = await login(t.request, u)
    const bad = await t.request.post('/api/admin/auth/change-password').set(bearer(old)).send({ currentPassword: 'wrong-wrong-wrong', newPassword: 'second-password-456' })
    assert.equal(bad.status, 401)
    const short = await t.request.post('/api/admin/auth/change-password').set(bearer(old)).send({ currentPassword: u.password, newPassword: 'short' })
    assert.equal(short.status, 400)
    const ok = await t.request.post('/api/admin/auth/change-password').set(bearer(old)).send({ currentPassword: u.password, newPassword: 'second-password-456' })
    assert.equal(ok.status, 200)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(old))).status, 401)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(ok.body.token))).status, 200)
    assert.equal((await t.request.post('/api/admin/auth/login').send({ email: u.email, password: 'second-password-456' })).status, 200)
  })

  test('a deactivated admin loses access immediately', async () => {
    const u = await createAdmin(t.db, { role: 'staff', email: 'off@test.dev' })
    const k = await login(t.request, u)
    await q(`update admin_users set is_active = false where email = $1`, [u.email])
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(k))).status, 401)
  })

  test('Google signs in only existing active admins with verified matching email', async () => {
    const config = await t.request.get('/api/admin/auth/google/config')
    assert.equal(config.status, 200)
    assert.deepEqual(config.body, { configured: true, clientId: process.env.GOOGLE_CLIENT_ID })

    const googleAdmin = await createAdmin(t.db, { role: 'staff', email: 'google-staff@test.dev' })
    googleCredentials.set('google-staff', { sub: 'google-staff-sub', email: 'GOOGLE-STAFF@test.dev', email_verified: true, name: 'Google Staff' })
    googleCredentials.set('google-unknown', { sub: 'google-unknown-sub', email: 'unknown-staff@test.dev', email_verified: true })
    googleCredentials.set('google-unverified', { sub: 'google-unverified-sub', email: 'google-staff@test.dev', email_verified: false })

    const signedIn = await t.request.post('/api/admin/auth/google').send({ credential: 'google-staff' })
    assert.equal(signedIn.status, 200)
    assert.equal(signedIn.body.admin.role, 'staff')
    assert.equal(signedIn.body.admin.password_hash, undefined)
    assert.equal((await t.request.get('/api/admin/auth/me').set(bearer(signedIn.body.token))).status, 200)
    assert.ok((await q(`select last_login_at from admin_users where email = $1`, [googleAdmin.email])).rows[0].last_login_at)

    const countBefore = (await q(`select count(*)::int as count from admin_users`)).rows[0].count
    const unknown = await t.request.post('/api/admin/auth/google').send({ credential: 'google-unknown' })
    assert.equal(unknown.status, 401)
    assert.equal(unknown.body.error.message, 'Invalid email or password')
    assert.equal((await q(`select count(*)::int as count from admin_users`)).rows[0].count, countBefore)

    const unverified = await t.request.post('/api/admin/auth/google').send({ credential: 'google-unverified' })
    assert.equal(unverified.status, 401)
    assert.equal(unverified.body.error.code, 'INVALID_GOOGLE_CREDENTIAL')

    await q(`update admin_users set is_active = false where email = $1`, [googleAdmin.email])
    const inactive = await t.request.post('/api/admin/auth/google').send({ credential: 'google-staff' })
    assert.equal(inactive.status, 401)
    assert.equal(inactive.body.error.message, 'Invalid email or password')
  })
})

describe('role checks', () => {
  test('staff can read but not write the catalogue, coupons, settings or import', async () => {
    assert.equal((await t.request.get('/api/admin/products').set(H('staff'))).status, 200)
    assert.equal((await t.request.post('/api/admin/categories').set(H('staff')).send({ name: 'X Cat' })).status, 403)
    assert.equal((await t.request.put('/api/admin/settings').set(H('staff')).send({ settings: { foo: 1 } })).status, 403)
    assert.equal((await t.request.post('/api/admin/coupons').set(H('staff')).send({ code: 'STAFF1', discountType: 'percent', value: 5 })).status, 403)
    assert.equal((await t.request.get('/api/admin/import/template.csv').set(H('staff'))).status, 403)
  })

  test('staff can adjust inventory and read analytics; admin and owner can write the catalogue', async () => {
    const adj = await t.request.post(`/api/admin/inventory/${P['halo-floor-lamp']}/adjust`).set(H('staff')).send({ delta: 5, reason: 'restock' })
    assert.equal(adj.status, 200)
    assert.equal((await t.request.get('/api/admin/dashboard').set(H('staff'))).status, 200)
    assert.equal((await t.request.get('/api/admin/analytics/overview').set(H('staff'))).status, 200)
    assert.equal((await t.request.post('/api/admin/categories').set(H('admin')).send({ name: 'Admin Cat' })).status, 201)
    assert.equal((await t.request.post('/api/admin/categories').set(H('owner')).send({ name: 'Owner Cat' })).status, 201)
  })
})

describe('catalogue admin', () => {
  let cat, prod
  test('categories: CRUD, parent cycle protection, delete guard', async () => {
    const a = await t.request.post('/api/admin/categories').set(H('owner')).send({ name: 'Outdoor', tone: '#112233' })
    assert.equal(a.status, 201)
    assert.equal(a.body.slug, 'outdoor')
    cat = a.body
    const b = await t.request.post('/api/admin/categories').set(H('owner')).send({ name: 'Garden Sets', parentId: a.body.id })
    assert.equal(b.status, 201)
    const cyc = await t.request.put(`/api/admin/categories/${a.body.id}`).set(H('owner')).send({ parentId: b.body.id })
    assert.equal(cyc.status, 422)
    assert.equal(cyc.body.error.code, 'CATEGORY_CYCLE')
    assert.equal((await t.request.post('/api/admin/categories').set(H('owner')).send({ name: 'Outdoor 2', slug: 'outdoor' })).status, 409)
    assert.equal((await t.request.delete(`/api/admin/categories/${a.body.id}`).set(H('owner'))).status, 409)
    assert.equal((await t.request.delete(`/api/admin/categories/${b.body.id}`).set(H('owner'))).status, 200)
  })

  test('products: create with stock, uniqueness, price rules, update, public visibility, archive', async () => {
    const body = { sku: 'TST-001', name: 'Teak Bench', categoryId: cat.id, price: 9999, mrp: 12999, status: 'active', stock: 7, tone: '#445566', specs: { width: '120 cm' } }
    const c = await t.request.post('/api/admin/products').set(H('owner')).send(body)
    assert.equal(c.status, 201)
    prod = c.body
    assert.deepEqual([prod.slug, prod.price, prod.stock.available], ['teak-bench', 9999, 7])
    assert.equal((await t.request.post('/api/admin/products').set(H('owner')).send({ ...body, name: 'Other' })).status, 409) // duplicate SKU
    assert.equal((await t.request.post('/api/admin/products').set(H('owner')).send({ ...body, sku: 'TST-002' })).status, 409) // duplicate slug
    const badPrice = await t.request.post('/api/admin/products').set(H('owner')).send({ ...body, sku: 'TST-003', name: 'Cheap', mrp: 100 })
    assert.equal(badPrice.status, 422)
    assert.equal(badPrice.body.error.code, 'INVALID_PRICE')
    const u = await t.request.put(`/api/admin/products/${prod.id}`).set(H('admin')).send({ price: 8888 })
    assert.equal(u.body.price, 8888)
    assert.equal((await t.request.put(`/api/admin/products/${prod.id}`).set(H('admin')).send({ price: 99999 })).status, 422) // would exceed mrp
    assert.equal((await t.request.get('/api/products/teak-bench')).body.price, 8888)
    assert.equal((await t.request.delete(`/api/admin/products/${prod.id}`).set(H('admin'))).status, 200)
    assert.equal((await t.request.get('/api/products/teak-bench')).status, 404)
    assert.equal((await q(`select status from products where id = $1`, [prod.id])).rows[0].status, 'archived')
  })

  test('a product used by an active combo cannot be archived', async () => {
    const r = await t.request.delete(`/api/admin/products/${P['halo-floor-lamp']}`).set(H('owner'))
    assert.equal(r.status, 409)
    assert.equal(r.body.error.code, 'PRODUCT_IN_COMBO')
  })

  test('images: URL add, primary rule, reassign, delete promotes next; upload validates content', async () => {
    const id = P['luna-coffee-table']
    const a = await t.request.post(`/api/admin/products/${id}/images/url`).set(H('owner')).send({ url: 'https://cdn.example.com/a.jpg' })
    assert.equal(a.body.images[0].isPrimary, true)
    const b = await t.request.post(`/api/admin/products/${id}/images/url`).set(H('owner')).send({ url: 'https://cdn.example.com/b.jpg', primary: true })
    assert.equal(b.body.images.filter((i) => i.isPrimary).length, 1)
    assert.equal(b.body.images[0].url, 'https://cdn.example.com/b.jpg')
    const bad = await t.request.post(`/api/admin/products/${id}/images/url`).set(H('owner')).send({ url: 'javascript:alert(1)' })
    assert.equal(bad.status, 400)
    const del = await t.request.delete(`/api/admin/products/${id}/images/${b.body.images[0].id}`).set(H('owner'))
    assert.deepEqual(del.body.images.map((i) => [i.url, i.isPrimary]), [['https://cdn.example.com/a.jpg', true]])
    const fake = await t.request.post(`/api/admin/products/${id}/images`).set(H('owner')).attach('file', Buffer.from('<?php echo 1; ?> not an image at all'), 'evil.jpg')
    assert.equal(fake.status, 400)
    assert.equal(fake.body.error.code, 'INVALID_FILE_TYPE')
    // a PNG signature alone is no longer enough: the file must decode (phase 3 pipeline re-encodes every upload to WebP)
    const header = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)])
    assert.equal((await t.request.post(`/api/admin/products/${id}/images`).set(H('owner')).attach('file', header, 'x.png')).body.error.code, 'INVALID_IMAGE')
    const png = await (await import('sharp')).default({ create: { width: 40, height: 30, channels: 3, background: '#884422' } }).png().toBuffer()
    const up = await t.request.post(`/api/admin/products/${id}/images`).set(H('owner')).attach('file', png, 'x.png')
    assert.equal(up.status, 201)
    assert.match(up.body.images.at(-1).url, /\/uploads\/[0-9a-f-]{36}-40\.webp$/)
    const served = await t.request.get(up.body.images.at(-1).url)
    assert.equal(served.status, 200)
    assert.equal(served.headers['content-type'], 'image/webp')
    for (const im of up.body.images) await t.request.delete(`/api/admin/products/${id}/images/${im.id}`).set(H('owner'))
  })

  test('finishes: add with price delta is applied to cart pricing', async () => {
    const id = P['luna-coffee-table']
    const f = await t.request.post(`/api/admin/products/${id}/finishes`).set(H('owner')).send({ name: 'Marble Black', tone: '#111111', priceDelta: 1500 })
    assert.equal(f.status, 201)
    const quote = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: id, finish: 'marble black', qty: 1 }] })
    assert.equal(quote.body.lines[0].unitPrice, 11800 + 1500)
  })

  test('combos: validation (default in options, archived products) and CRUD', async () => {
    const mk = (over) => t.request.post('/api/admin/combos').set(H('owner')).send({ name: 'Test Combo', basePrice: 30000, mrp: 40000, status: 'active', slots: [{ label: 'Sofa', defaultProductId: P['aria-3-seater-sofa'], options: [P['aria-3-seater-sofa'], P['milano-l-shape-sofa']] }], ...over })
    const noDefault = await mk({ slots: [{ label: 'Sofa', defaultProductId: P['aria-3-seater-sofa'], options: [P['milano-l-shape-sofa']] }] })
    assert.equal(noDefault.status, 422)
    assert.equal(noDefault.body.error.details[0].message, 'Options must include the default product')
    const archived = await mk({ slots: [{ label: 'Gone', defaultProductId: prod.id, options: [prod.id] }] })
    assert.equal(archived.status, 422)
    assert.match(archived.body.error.details[0].message, /archived/)
    assert.equal((await mk({ mrp: 100 })).status, 422)
    const ok = await mk({})
    assert.equal(ok.status, 201)
    const quote = await t.request.post(`/api/combos/${ok.body.slug}/quote`).send({ picks: { [ok.body.slots[0].id]: P['milano-l-shape-sofa'] } })
    assert.equal(quote.body.finalPrice, 30000 + 26000)
    const upd = await t.request.put(`/api/admin/combos/${ok.body.id}`).set(H('admin')).send({ basePrice: 31000 })
    assert.equal(upd.body.basePrice, 31000)
    assert.equal((await t.request.delete(`/api/admin/combos/${ok.body.id}`).set(H('admin'))).status, 200)
    assert.equal((await t.request.get(`/api/combos/${ok.body.slug}`)).status, 404)
  })
})

describe('inventory, coupons, delivery, settings', () => {
  test('inventory adjust writes movements, refuses below-reserved, low-stock filter and threshold', async () => {
    const id = P['aria-3-seater-sofa']
    await t.request.post('/api/orders').send({ ...customer({ customer: { phone: '9844400001' } }), items: [{ type: 'product', productId: id, qty: 3 }] })
    const below = await t.request.post(`/api/admin/inventory/${id}/adjust`).set(H('owner')).send({ setTo: 1, reason: 'adjustment' })
    assert.equal(below.status, 422)
    assert.equal(below.body.error.code, 'BELOW_RESERVED')
    const up = await t.request.post(`/api/admin/inventory/${id}/adjust`).set(H('owner')).send({ delta: 10, reason: 'restock', note: 'PO 42' })
    assert.equal(up.body.onHand, 35)
    assert.equal((await t.request.post(`/api/admin/inventory/${id}/adjust`).set(H('owner')).send({ delta: 1, setTo: 5, reason: 'restock' })).status, 400)
    const mv = await t.request.get(`/api/admin/inventory/${id}/movements`).set(H('owner'))
    assert.ok(mv.body.items.some((m) => m.reason === 'restock' && m.delta === 10 && m.note === 'PO 42'))
    await t.request.put(`/api/admin/inventory/${id}/settings`).set(H('owner')).send({ lowStockThreshold: 50 })
    const low = await t.request.get('/api/admin/inventory?low=true').set(H('owner'))
    assert.ok(low.body.items.some((i) => i.productId === id))
    assert.equal((await t.request.get('/api/admin/dashboard').set(H('owner'))).body.lowStockCount >= 1, true)
  })

  test('coupons: create (rupees), validate fields, behaves in quotes, deactivate', async () => {
    const c = await t.request.post('/api/admin/coupons').set(H('admin')).send({ code: 'flat500', discountType: 'fixed', value: 500, minSubtotal: 5000, usageLimitTotal: 5 })
    assert.equal(c.status, 201)
    assert.deepEqual([c.body.code, c.body.value, c.body.minSubtotal], ['FLAT500', 500, 5000])
    const quote = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], couponCode: 'FLAT500' })
    assert.equal(quote.body.discount, 500)
    assert.equal((await t.request.post('/api/admin/coupons').set(H('admin')).send({ code: 'FLAT500', discountType: 'fixed', value: 1 })).status, 409)
    assert.equal((await t.request.post('/api/admin/coupons').set(H('admin')).send({ code: 'BIGPCT', discountType: 'percent', value: 150 })).status, 422)
    assert.equal((await t.request.post('/api/admin/coupons').set(H('admin')).send({ code: 'BAD DATES', discountType: 'percent', value: 5 })).status, 400)
    await t.request.delete(`/api/admin/coupons/${c.body.id}`).set(H('admin'))
    const after = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], couponCode: 'FLAT500' })
    assert.equal(after.body.coupon.applied, false)
  })

  test('delivery: bulk pincodes map to zones and change the quote; zone update changes the charge', async () => {
    const zones = (await t.request.get('/api/admin/delivery/zones').set(H('owner'))).body.items
    const within = zones.find((z) => z.zoneType === 'within')
    const bulk = await t.request.post('/api/admin/delivery/pincodes/bulk').set(H('owner')).send({ zoneId: within.id, pincodes: ['560001', '560002', '560001', '560003'] })
    assert.deepEqual([bulk.body.unique, bulk.body.added], [3, 3])
    assert.equal((await t.request.post('/api/admin/delivery/pincodes/bulk').set(H('owner')).send({ zoneId: within.id, pincodes: ['12345'] })).status, 400)
    const chk = await t.request.get('/api/delivery/check?pincode=560002')
    assert.deepEqual([chk.body.zone, chk.body.zoneSource], ['within', 'pincode'])
    await t.request.put(`/api/admin/delivery/zones/${within.id}`).set(H('owner')).send({ charge: 2000 })
    const quote = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], pincode: '560001' })
    assert.equal(quote.body.shipping, 2000)
    await t.request.put(`/api/admin/delivery/zones/${within.id}`).set(H('owner')).send({ charge: 1500 })
    assert.equal((await t.request.delete('/api/admin/delivery/pincodes/560003').set(H('owner'))).status, 200)
  })

  test('strictPincode setting ignores the client zone for unmapped pincodes', async () => {
    const before = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], pincode: '700001', zone: 'in' })
    assert.equal(before.body.delivery.zone, 'within')
    const s = await t.request.put('/api/admin/settings').set(H('owner')).send({ settings: { delivery: { radiusKm: 200, strictPincode: true } } })
    assert.equal(s.body.settings.delivery.strictPincode, true)
    const after = await t.request.post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], pincode: '700001', zone: 'in' })
    assert.equal(after.body.delivery.zone, 'outside')
    assert.equal((await t.request.get('/api/admin/settings').set(H('owner'))).body.settings.delivery.strictPincode, true)
  })

  test('every admin write was audit-logged with the actor', async () => {
    const { rows } = await q(`select distinct action from audit_log`)
    const actions = rows.map((r) => r.action)
    for (const a of ['auth.login', 'category.create', 'product.create', 'product.update', 'product.archive', 'product.image.add', 'combo.create', 'inventory.adjust', 'coupon.create', 'delivery.pincodes.bulk', 'settings.update']) assert.ok(actions.includes(a), `missing audit action ${a}`)
    assert.equal((await q(`select count(*)::int n from audit_log where admin_id is null and action <> 'x'`)).rows[0].n, 0)
  })
})

describe('admin analytics', () => {
  test('ingests events (hashed IP, device, no PII) and reports overview, funnel, top lists', async () => {
    const ev = (type, extra = {}) => ({ type, ...extra })
    const post = (visitorId, events) => t.request.post('/api/analytics/events').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile').send({ visitorId, events, context: { referrer: 'https://google.com/search?q=sofa&email=a@b.c', utmSource: 'google' } })
    assert.equal((await post('vis-000001', [ev('page_view', { path: '/shop?phone=9999999999' }), ev('product_view', { productSlug: 'aria-3-seater-sofa' }), ev('product_click', { productSlug: 'aria-3-seater-sofa' }), ev('add_to_cart', { productSlug: 'aria-3-seater-sofa' }), ev('category_view', { categorySlug: 'sofas' })])).status, 202)
    assert.equal((await post('vis-000002', [ev('product_view', { productSlug: 'aria-3-seater-sofa' }), ev('product_view', { productSlug: 'halo-floor-lamp' })])).status, 202)
    const s = (await q(`select device, ip_hash, referrer, landing_path from analytics_sessions where visitor_id = 'vis-000001'`)).rows
    assert.equal(s.length, 1)
    assert.equal(s[0].device, 'mobile')
    assert.match(s[0].ip_hash, /^[0-9a-f]{32}$/)
    assert.equal(s[0].referrer, 'https://google.com/search')
    assert.equal(s[0].landing_path, '/shop')
    const pii = await t.request.post('/api/analytics/events').send({ visitorId: 'vis-000003', events: [{ type: 'search', props: { email: 'a@b.c' } }] })
    assert.equal(pii.status, 400)
    assert.equal((await t.request.post('/api/analytics/events').send({ visitorId: 'v', events: [{ type: 'page_view' }] })).status, 400)
    assert.equal((await t.request.post('/api/analytics/events').send({ visitorId: 'vis-000004', events: [{ type: 'hack' }] })).status, 400)

    await t.request.put('/api/cart/sync').send({ visitorId: 'vis-000001', items: [{ type: 'product', productId: P['aria-3-seater-sofa'], qty: 1 }] })
    await q(`alter table carts disable trigger trg_carts_updated`) // the updated_at trigger would otherwise reset the timestamp
    await q(`update carts set updated_at = now() - interval '3 hours' where visitor_id = 'vis-000001'`)
    await q(`alter table carts enable trigger trg_carts_updated`)

    const ov = (await t.request.get('/api/admin/analytics/overview').set(H('owner'))).body
    assert.equal(ov.visitors, 2)
    assert.equal(ov.visitorsWithoutOrder, 2)
    assert.deepEqual(ov.unfinishedCarts, { count: 1, value: 38900 })
    assert.ok(ov.totalOrders >= 1 && typeof ov.revenue === 'number')
    const tp = (await t.request.get('/api/admin/analytics/top-products?by=views').set(H('owner'))).body.items
    assert.deepEqual([tp[0].name, tp[0].count], ['Aria 3 Seater Sofa', 2])
    assert.equal((await t.request.get('/api/admin/analytics/top-products?by=adds').set(H('owner'))).body.items[0].count, 1)
    assert.ok((await t.request.get('/api/admin/analytics/top-products?by=orders').set(H('owner'))).body.items.length > 0)
    const fun = (await t.request.get('/api/admin/analytics/funnel').set(H('owner'))).body.steps
    assert.deepEqual(fun.map((x) => x.visitors).slice(0, 2), [2, 1])
    assert.ok((await t.request.get('/api/admin/analytics/top-categories').set(H('owner'))).body.items.find((c) => c.slug === 'sofas').categoryViews === 1)
    assert.ok(Array.isArray((await t.request.get('/api/admin/analytics/coupons').set(H('owner'))).body.items))
    const sales = await t.request.get('/api/admin/analytics/sales-over-time?granularity=week').set(H('owner'))
    assert.equal(sales.status, 200)
    assert.equal((await t.request.get('/api/admin/analytics/sales-over-time?granularity=hour').set(H('owner'))).status, 400)
  })

  test('dashboard summarises today and recent orders', async () => {
    const d = (await t.request.get('/api/admin/dashboard').set(H('owner'))).body
    assert.ok(d.todayOrders >= 1)
    assert.ok(d.pendingOrders >= 1)
    assert.ok(d.recentOrders.length >= 1)
  })
})
