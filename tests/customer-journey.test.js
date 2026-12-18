// End to end: one customer's whole life on the shop, in order, through the public API only (plus the admin API for the staff side).
// guest browse -> guest checkout -> register -> login -> merge local wishlist -> wishlist edits -> default address -> quote -> order
// as account -> /me/orders -> admin sees customer + order -> admin changes status -> notification queued -> claim the earlier guest
// order through a verified phone (fake OTP sender) -> refresh rotation + reuse detection -> logout -> token isolation.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'
import { PASSWORD, address, installFakeSenders, lastEmailCode, logoutReq, refreshCookieOf, refreshReq, verifyReq } from './customer-helpers.js'

let t, fake, P, adminTok
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request

const PHONE = '9855500001' // the shopper's number: used by the guest order first, later verified by OTP
const EMAIL = 'journey@example.com'
const S = {} // state carried between steps

before(async () => {
  t = await setup()
  fake = await installFakeSenders()
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp', 'luna-coffee-table', 'torcello-dining-chair', 'nord-tv-unit')
  adminTok = await login(t.request, await createAdmin(t.db, { role: 'admin' }))
})
after(() => t.db.close())

describe('the customer journey', () => {
  test('1 · a guest browses: catalogue, product page, combos, delivery check, cart quote (no login anywhere)', async () => {
    assert.ok((await api().get('/api/categories')).body.items.length >= 8)
    const list = await api().get('/api/products?sort=low&limit=5')
    assert.equal(list.status, 200)
    assert.equal(list.body.items.length, 5)
    const p = await api().get('/api/products/aria-3-seater-sofa')
    assert.equal(p.body.id, P['aria-3-seater-sofa'])
    assert.ok(p.body.seo.title)
    assert.ok((await api().get('/api/combos')).body.items.length >= 5)
    assert.equal((await api().get('/api/delivery/check?pincode=500001')).status, 200)
    const quote = await api().post('/api/cart/quote').send({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], zone: 'in' })
    assert.equal(quote.body.ok, true)
  })

  test('2 · guest checkout still works without an account and creates a guest customer row', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { name: 'Journey Guest', phone: PHONE, email: EMAIL } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(r.status, 201)
    S.guestOrder = r.body.orderNo
    const row = (await q(`select o.customer_id, c.account_status from orders o join customers c on c.id = o.customer_id where o.order_no = $1`, [S.guestOrder])).rows[0]
    assert.equal(row.account_status, 'guest')
    S.guestCustomerId = row.customer_id
    // it is visible through the old phone lookup, and NOT to an unauthenticated /me
    assert.equal((await api().get(`/api/orders/${S.guestOrder}?phone=${PHONE}`)).status, 200)
    assert.equal((await api().get('/api/me/orders')).status, 401)
  })

  test('3 · register (202, no session yet), enter the e-mailed code; the new account does not see the guest order', async () => {
    const reg = await api().post('/api/auth/register').send({ name: 'Journey Shopper', email: EMAIL, phone: PHONE, password: PASSWORD, marketingOptIn: true })
    assert.equal(reg.status, 202)
    assert.equal((await api().post('/api/auth/login').send({ email: EMAIL, password: PASSWORD })).status, 401, 'no account until the code is entered')
    const l = await verifyReq(api(), EMAIL, lastEmailCode(EMAIL))
    assert.equal(l.status, 201)
    S.access = l.body.accessToken
    S.refresh = refreshCookieOf(l) // HttpOnly cookie vg_rt (phase 3)
    S.id = l.body.customer.id
    S.auth = bearer(S.access)
    assert.notEqual(S.id, S.guestCustomerId, 'registered and guest rows are separate: registering never adopts a phone\'s order history')
    assert.equal((await api().get('/api/me/orders').set(S.auth)).body.total, 0)
    assert.equal((await api().get('/api/me').set(S.auth)).body.consent.marketingOptIn, true)
  })

  test('4 · the browser\'s local wishlist is merged after login, then edited on the server', async () => {
    const merge = await api().post('/api/me/wishlist/merge').set(S.auth).send({ productIds: [P['aria-3-seater-sofa'], P['luna-coffee-table'], '00000000-0000-4000-8000-0000000000aa'] })
    assert.deepEqual([merge.body.added, merge.body.ignored, merge.body.count], [2, 1, 2])
    assert.equal((await api().put(`/api/me/wishlist/${P['nord-tv-unit']}`).set(S.auth)).body.count, 3)
    assert.equal((await api().delete(`/api/me/wishlist/${P['luna-coffee-table']}`).set(S.auth)).body.count, 2)
    const wl = await api().get('/api/me/wishlist').set(S.auth)
    assert.deepEqual(wl.body.items.map((i) => i.product.slug).sort(), ['aria-3-seater-sofa', 'nord-tv-unit'])
  })

  test('5 · a default address is added and edited', async () => {
    const a = await api().post('/api/me/addresses').set(S.auth).send(address({ phone: PHONE }))
    assert.equal(a.status, 201)
    assert.equal(a.body.isDefault, true)
    S.addressId = a.body.id
    const e = await api().patch(`/api/me/addresses/${a.body.id}`).set(S.auth).send({ landmark: 'Opp. Metro station', line1: '12 MG Road, Flat 5' })
    assert.equal(e.body.landmark, 'Opp. Metro station')
    assert.equal(e.body.line1, '12 MG Road, Flat 5')
  })

  test('6 · cart quote and order as the logged-in customer: linked to the account, prefilled from the default address', async () => {
    const items = [{ type: 'product', productId: P['torcello-dining-chair'], qty: 4 }, { type: 'product', productId: P['halo-floor-lamp'], qty: 1 }]
    assert.equal((await api().put('/api/cart/sync').set(S.auth).send({ visitorId: 'journey-visitor-1', items })).status, 200)
    const first = await api().post('/api/cart/quote').set(S.auth).send({ items, couponCode: 'FIRST5', zone: 'in' })
    assert.equal(first.body.coupon.reason, 'first_order_only', 'same person: their earlier guest order (same phone) counts, a new account is no loophole')
    const quote = await api().post('/api/cart/quote').set(S.auth).send({ items, couponCode: 'VIDEM10', zone: 'in' })
    assert.equal(quote.body.ok, true)
    assert.equal(quote.body.coupon.applied, true)
    const o = await api().post('/api/orders').set(S.auth).send({ items, couponCode: 'VIDEM10', visitorId: 'journey-visitor-1', zone: 'in', notes: 'Call before arriving' })
    assert.equal(o.status, 201)
    S.order = o.body.orderNo
    assert.equal(o.body.totals.total, quote.body.total, 'the order total equals the quote the customer saw')
    const row = (await q(`select customer_id, address_line1, landmark, phone from orders where order_no = $1`, [S.order])).rows[0]
    assert.deepEqual([row.customer_id, row.address_line1, row.landmark, row.phone], [S.id, '12 MG Road, Flat 5', 'Opp. Metro station', PHONE])
    assert.equal((await q(`select status from carts where visitor_id = 'journey-visitor-1'`)).rows[0].status, 'converted')
  })

  test('7 · the order appears in /me/orders with its lines; the cart endpoint no longer has it', async () => {
    const mine = await api().get('/api/me/orders').set(S.auth)
    assert.equal(mine.body.total, 1)
    assert.equal(mine.body.items[0].orderNo, S.order)
    assert.equal(mine.body.items[0].status, 'pending_payment')
    assert.equal(mine.body.items[0].itemCount, 5)
    const d = await api().get(`/api/me/orders/${S.order}`).set(S.auth)
    assert.equal(d.body.items.length, 2)
    assert.equal(d.body.address.pincode, '500001')
    assert.equal(d.body.timeline[0].to, 'pending_payment')
    assert.equal((await api().get('/api/me/cart').set(S.auth)).body.itemCount, 0)
  })

  test('8 · staff see the customer (profile, address, order, wishlist size, consent) and the order; staff change its status', async () => {
    const list = await api().get(`/api/admin/customers?q=${encodeURIComponent('Journey Shopper')}`).set(bearer(adminTok))
    assert.equal(list.body.total, 1)
    assert.equal(list.body.items[0].id, S.id)
    const d = await api().get(`/api/admin/customers/${S.id}`).set(bearer(adminTok))
    assert.deepEqual([d.body.wishlistSize, d.body.addressCount, d.body.orderList.length, d.body.consent.marketingOptIn], [2, 1, 1, true])
    assert.equal(d.body.orderList[0].orderNo, S.order)
    const ao = await api().get(`/api/admin/orders/${S.order}`).set(bearer(adminTok))
    assert.equal(ao.status, 200)
    assert.equal(ao.body.customer.phone, PHONE)
    const st = await api().patch(`/api/admin/orders/${S.order}/status`).set(bearer(adminTok)).send({ status: 'confirmed', paymentStatus: 'paid' })
    assert.equal(st.status, 200)
    assert.equal((await api().get(`/api/me/orders/${S.order}`).set(S.auth)).body.status, 'confirmed')
  })

  test('9 · the status change queued a WhatsApp notification (consent default on); live lifetime value shows in admin', async () => {
    const n = (await q(`select n.template, n.status, n.to_phone from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [S.order])).rows
    assert.deepEqual(n, [{ template: 'order_confirmed', status: 'queued', to_phone: PHONE }])
    const d = await api().get(`/api/admin/customers/${S.id}`).set(bearer(adminTok))
    assert.equal(d.body.orders.sold, 1)
    assert.ok(d.body.orders.lifetimeValue > 0)
  })

  test('10 · claiming the earlier guest order: the e-mail verified at sign-up matches it, so it moves (and only it); the phone then joins as a login method', async () => {
    // the guest order was placed with this same e-mail, which the sign-up code has now proven
    const claimed = await api().post('/api/me/orders/claim').set(S.auth).send({})
    assert.equal(claimed.status, 200)
    assert.deepEqual(claimed.body, { claimed: 1, orderNos: [S.guestOrder] })
    assert.deepEqual((await api().post('/api/me/orders/claim').set(S.auth).send({})).body, { claimed: 0, orderNos: [] }, 'idempotent')
    const req = await api().post('/api/auth/otp/request').set(S.auth).send({ phone: PHONE, purpose: 'verify_phone' })
    assert.equal(req.status, 202)
    assert.ok(!JSON.stringify(req.body).match(/\d{6}/), 'the code never appears in a response')
    const ver = await api().post('/api/auth/otp/verify').set(S.auth).send({ phone: PHONE, purpose: 'verify_phone', code: fake.lastCode(PHONE) })
    assert.deepEqual(ver.body, { verified: true, phone: PHONE })
    const mine = await api().get('/api/me/orders').set(S.auth)
    assert.deepEqual(mine.body.items.map((o) => o.orderNo).sort(), [S.guestOrder, S.order].sort())
    assert.equal((await q(`select count(*)::int n from customer_security_events where customer_id = $1 and event = 'orders_claimed'`, [S.id])).rows[0].n, 1)
    // the number is now also a login method: sign in by OTP lands in the SAME account
    await api().post('/api/auth/otp/request').send({ phone: PHONE })
    const viaOtp = await api().post('/api/auth/otp/verify').send({ phone: PHONE, code: fake.lastCode(PHONE) })
    assert.equal(viaOtp.body.customer.id, S.id)
    assert.equal(viaOtp.body.isNewAccount, false)
  })

  test('11 · refresh rotates; replaying a used refresh token ends the login', async () => {
    const r1 = await refreshReq(api(), S.refresh)
    assert.equal(r1.status, 200)
    assert.equal((await api().get('/api/me').set(bearer(r1.body.accessToken))).status, 200)
    assert.equal((await refreshReq(api(), S.refresh)).status, 401, 'replay')
    assert.equal((await refreshReq(api(), refreshCookieOf(r1))).status, 401, 'family revoked')
    assert.equal((await api().get('/api/me').set(bearer(r1.body.accessToken))).status, 401)
  })

  test('12 · logout revokes access and refresh; customer and admin tokens never cross', async () => {
    const l = await api().post('/api/auth/login').send({ email: EMAIL, password: PASSWORD })
    const auth = bearer(l.body.accessToken)
    assert.equal((await api().get('/api/admin/orders').set(auth)).status, 401, 'customer token on admin')
    assert.equal((await api().get('/api/me').set(bearer(adminTok))).status, 401, 'admin token on /me')
    assert.equal((await logoutReq(api(), refreshCookieOf(l))).status, 200)
    assert.equal((await api().get('/api/me').set(auth)).status, 401)
    assert.equal((await refreshReq(api(), refreshCookieOf(l))).status, 401)
  })

  test('13 · guests keep working after all of this', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855500002' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(r.status, 201)
  })
})
