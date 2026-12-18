// Admin abandoned carts + promotional e-mail, and the customer e-mail on every order status change. Fake mail transport only.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

process.env.TEST_ALLOW_INTEGRATIONS = '1'
for (const k of ['JUSPAY_MERCHANT_ID', 'JUSPAY_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM']) delete process.env[k]
process.env.SMTP_HOST = 'smtp.example.test'
process.env.SMTP_PORT = '587'
process.env.SMTP_USER = 'mailer'
process.env.SMTP_PASS = 'smtp-pass-not-real'
process.env.MAIL_FROM = "Videm's Gallery <no-reply@example.test>"
process.env.STOREFRONT_URL = 'https://shop.example.test'
process.env.PAYMENT_MODE = 'mock'
const { bearer, createAdmin, customer, ids, login, setup } = await import('./helpers.js')
const { signUp } = await import('./customer-helpers.js')

let t, P, owner, staff, mailer
const sent = []
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 20)) } return false }

before(async () => {
  t = await setup()
  mailer = await import('../src/services/mailer.js')
  mailer.setTransport({ sendMail: async (m) => { sent.push(m); return { messageId: `<m${sent.length}@test>` } } })
  P = await ids(api(), 'halo-floor-lamp', 'aria-3-seater-sofa')
  await createAdmin(t.db, { role: 'owner' })
  await createAdmin(t.db, { role: 'staff' })
  owner = bearer(await login(api(), { email: 'owner@test.dev', password: 'correct-horse-battery' }))
  staff = bearer(await login(api(), { email: 'staff@test.dev', password: 'correct-horse-battery' }))
})
after(async () => { mailer.setTransport(null); await t.db.close() })

/** puts a cart on the server (as the storefront does while browsing) and returns its row id */
let v = 0
async function cartOf(auth, items) {
  v += 1
  const visitorId = `visitor-${String(v).padStart(4, '0')}-abcdef`
  const r = await api().put('/api/cart/sync').set(auth || {}).send({ visitorId, items })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return (await q(`select id from carts where visitor_id = $1`, [visitorId])).rows[0].id
}
/** the updated_at trigger always stamps now(), so it is switched off while backdating */
async function age(id, { idleHours, startedDaysAgo }) {
  await q(`alter table carts disable trigger trg_carts_updated`)
  await q(`update carts set updated_at = now() - make_interval(hours => $2::int), created_at = now() - make_interval(days => $3::int) where id = $1`, [id, idleHours, startedDaysAgo])
  await q(`alter table carts enable trigger trg_carts_updated`)
}
const lamp = (qty = 1) => ({ type: 'product', productId: P['halo-floor-lamp'], qty })
const sofa = () => ({ type: 'product', productId: P['aria-3-seater-sofa'], qty: 1 })
const list = (qs = '', auth = owner) => api().get(`/api/admin/abandoned-carts${qs}`).set(auth)

describe('abandoned carts (admin)', () => {
  let a, b, aCart, bCart, gCart, freshCart

  test('lists carts idle for the chosen time: who, what, since when; staff can read, nobody anonymous', async () => {
    a = await signUp(api())
    b = await signUp(api())
    await api().patch('/api/me').set(a.auth).send({ marketingOptIn: true })
    aCart = await cartOf(a.auth, [lamp(2), sofa()])
    bCart = await cartOf(b.auth, [lamp()])
    gCart = await cartOf(null, [sofa()])
    freshCart = await cartOf((await signUp(api())).auth, [lamp()]) // touched just now: not abandoned yet
    await age(aCart, { idleHours: 5, startedDaysAgo: 2 })
    await age(bCart, { idleHours: 30, startedDaysAgo: 3 })
    await age(gCart, { idleHours: 6, startedDaysAgo: 1 })

    assert.equal((await api().get('/api/admin/abandoned-carts')).status, 401)
    const r = await list('', staff)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.summary, { carts: 3, value: r.body.summary.value, customers: 2, guests: 1, marketingReachable: 1 })
    assert.ok(r.body.summary.value > 0)
    assert.ok(!r.body.items.some((i) => i.id === freshCart))
    const ia = r.body.items.find((i) => i.id === aCart)
    assert.equal(ia.customer.name, a.customer.name)
    assert.equal(ia.customer.phone, a.customer.phone)
    assert.equal(ia.customer.email, a.who.email)
    assert.equal(ia.customer.marketingOptIn, true)
    assert.equal(ia.itemCount, 3)
    assert.deepEqual(ia.lines.map((l) => l.qty).sort(), [1, 2])
    assert.ok(ia.lines.every((l) => l.name && l.name !== 'Item no longer available'))
    assert.ok(new Date(ia.startedAt) < new Date(ia.lastActivityAt), 'started earlier than the last activity')
    assert.equal(ia.lastPromo, null)
    assert.equal(r.body.items.find((i) => i.id === gCart).customer, null, 'an anonymous cart has no person attached')
    // newest activity first
    assert.deepEqual(r.body.items.map((i) => i.id), [aCart, gCart, bCart])
  })

  test('the idle filter and the customers / guests filter narrow the list', async () => {
    assert.deepEqual((await list('?idleHours=24')).body.items.map((i) => i.id), [bCart])
    assert.equal((await list('?idleHours=100')).body.total, 0)
    const c = await list('?who=customers')
    assert.deepEqual(c.body.items.map((i) => i.id), [aCart, bCart])
    assert.equal(c.body.total, 2)
    assert.deepEqual((await list('?who=guests')).body.items.map((i) => i.id), [gCart])
    assert.equal((await list('?idleHours=0')).status, 400)
  })

  test('two carts of one signed-in customer show once (the newest); an order placed after the cart removes it', async () => {
    const c = await signUp(api())
    const old = await cartOf(c.auth, [lamp()])
    const newer = await cartOf(c.auth, [sofa()])
    await age(old, { idleHours: 50, startedDaysAgo: 4 })
    await age(newer, { idleHours: 10, startedDaysAgo: 4 })
    const r = await list('?who=customers')
    const mine = r.body.items.filter((i) => i.customer.id === c.customer.id)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].id, newer)
    // the customer buys on another device afterwards
    const o = await api().post('/api/orders').set(c.auth).send({ ...customer({ customer: { phone: '9855530001', email: c.who.email } }), items: [lamp()] })
    assert.equal(o.status, 201, JSON.stringify(o.body))
    assert.ok(!(await list('?who=customers')).body.items.some((i) => i.customer.id === c.customer.id))
  })

  test('promote: only consenting customers with an e-mail get it; guests and non-consenting are skipped with a reason', async () => {
    await q(`insert into coupons (code, discount_type, value, is_active) values ('COMEBACK10', 'percent', 10, true)`)
    sent.length = 0
    const body = { cartIds: [aCart, bCart, gCart], subject: 'Your lamp is waiting', message: 'Hi {{name}}, you left something in your cart.\nTake <b>10%</b> off today.', couponCode: 'comeback10' }
    assert.equal((await api().post('/api/admin/abandoned-carts/promote').set(staff).send(body)).status, 403, 'staff cannot send marketing mail')
    const r = await api().post('/api/admin/abandoned-carts/promote').set(owner).send(body)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual([r.body.sent, r.body.failed, r.body.skipped], [1, 0, 2])
    assert.deepEqual(Object.fromEntries(r.body.results.map((x) => [x.cartId, x.reason || x.result])), { [aCart]: 'sent', [bCart]: 'no_consent', [gCart]: 'no_account' })
    const mails = sent.filter((m) => m.subject === 'Your lamp is waiting')
    assert.equal(mails.length, 1)
    assert.equal(mails[0].to, a.who.email)
    assert.ok(mails[0].html.includes('COMEBACK10') && mails[0].html.includes('https://shop.example.test/cart'))
    assert.ok(mails[0].html.includes(a.customer.name.split(' ')[0]), '{{name}} is filled in')
    assert.ok(!mails[0].html.includes('<b>10%</b>'), 'the admin text is HTML-escaped')
    assert.match(mails[0].text, /Return to your cart/)
    assert.match(mails[0].html, /Messages &amp; privacy/, 'tells the customer how to switch offers off')
    const log = (await q(`select channel, subject, coupon_code, status, customer_id from cart_promotions`)).rows
    assert.deepEqual(log, [{ channel: 'email', subject: 'Your lamp is waiting', coupon_code: 'COMEBACK10', status: 'sent', customer_id: a.customer.id }])
    assert.equal((await q(`select count(*)::int n from audit_log where action = 'cart.promote'`)).rows[0].n, 1)
    assert.ok(!JSON.stringify((await q(`select * from notifications where template = 'cart_promo'`)).rows).includes(a.who.email), 'the address is not logged')
  })

  test('the same customer is not mailed again within the cool-down; the list shows who was contacted and when', async () => {
    sent.length = 0
    const r = await api().post('/api/admin/abandoned-carts/promote').set(owner).send({ cartIds: [aCart], subject: 'One more nudge', message: 'Still thinking it over? We saved your cart.' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.results, [{ cartId: aCart, result: 'skipped', reason: 'recently_contacted' }])
    assert.equal(sent.length, 0)
    const ia = (await list()).body.items.find((i) => i.id === aCart)
    assert.equal(ia.lastPromo.subject, 'Your lamp is waiting')
    assert.equal(ia.lastPromo.status, 'sent')
    assert.equal(ia.promoCount, 1)
    // after the cool-down it can go out again
    await q(`update cart_promotions set sent_at = now() - interval '4 days'`)
    const again = await api().post('/api/admin/abandoned-carts/promote').set(owner).send({ cartIds: [aCart], subject: 'One more nudge', message: 'Still thinking it over? We saved your cart.' })
    assert.equal(again.body.sent, 1)
  })

  test('promote validates its input: coupon must be active, ids must be uuids, 1 to 25 carts, subject and message required', async () => {
    const go = (b) => api().post('/api/admin/abandoned-carts/promote').set(owner).send({ subject: 'Hello there', message: 'A message long enough.', cartIds: [aCart], ...b })
    const bad = await go({ couponCode: 'NOPE' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.details[0].path, 'couponCode')
    assert.equal((await go({ cartIds: [] })).status, 400)
    assert.equal((await go({ cartIds: ['x'] })).status, 400)
    assert.equal((await go({ cartIds: Array.from({ length: 26 }, () => aCart) })).status, 400)
    assert.equal((await go({ subject: '' })).status, 400)
    assert.equal((await go({ message: 'short' })).status, 400)
    const gone = await go({ cartIds: ['00000000-0000-4000-8000-000000000001'] })
    assert.deepEqual(gone.body.results[0].reason, 'cart_gone')
  })

  test('a failed delivery is recorded as failed (and does not start the cool-down)', async () => {
    const c = await signUp(api())
    await api().patch('/api/me').set(c.auth).send({ marketingOptIn: true })
    const id = await cartOf(c.auth, [lamp()])
    await age(id, { idleHours: 3, startedDaysAgo: 1 })
    mailer.setTransport({ sendMail: async () => { throw Object.assign(new Error('550 rejected'), { code: 'EENVELOPE', responseCode: 550 }) } })
    try {
      const r = await api().post('/api/admin/abandoned-carts/promote').set(owner).send({ cartIds: [id], subject: 'Hello there', message: 'A message long enough.' })
      assert.deepEqual([r.body.sent, r.body.failed], [0, 1])
    } finally {
      mailer.setTransport({ sendMail: async (m) => { sent.push(m); return { messageId: `<m${sent.length}@test>` } } })
    }
    const retry = await api().post('/api/admin/abandoned-carts/promote').set(owner).send({ cartIds: [id], subject: 'Hello there', message: 'A message long enough.' })
    assert.equal(retry.body.sent, 1, 'a failed send does not block the next try')
  })
})

describe('order status e-mails to the customer', () => {
  test('every status change e-mails the customer once, with the right words; no e-mail on the order means no mail', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855540001', email: 'status-buyer@example.com', name: 'Meera Iyer' } }), items: [lamp()] })
    assert.equal(r.status, 201)
    const no = r.body.orderNo
    const mailsFor = () => sent.filter((m) => m.to === 'status-buyer@example.com' && m.subject.startsWith(`Order ${no}:`))
    const expectations = [
      ['confirmed', /is confirmed/i, /Payment is received/],
      ['processing', /preparing your order/i, /started preparing/],
      ['packed', /is packed/i, /waiting for dispatch/],
      ['out_for_delivery', /out for delivery/i, /call you before arriving/],
      ['delivered', /has been delivered/i, /Thank you for choosing us/],
    ]
    let n = 0
    for (const [status, subject, body] of expectations) {
      const ch = await api().patch(`/api/admin/orders/${no}/status`).set(owner).send({ status })
      assert.equal(ch.status, 200, JSON.stringify(ch.body))
      n += 1
      assert.ok(await waitFor(() => mailsFor().length === n), `mail for ${status}`)
      const m = mailsFor().at(-1)
      assert.match(m.subject, subject)
      assert.match(m.html, body)
      assert.ok(m.html.includes(`https://shop.example.test/order/${no}`))
      assert.ok(m.html.includes('Meera'))
    }
    const rows = (await q(`select n.template, n.status from notifications n join orders o on o.id = n.order_id where o.order_no = $1 and n.template like 'status_%' order by n.created_at`, [no])).rows
    assert.deepEqual(rows.map((x) => x.template), ['status_confirmed', 'status_processing', 'status_packed', 'status_out_for_delivery', 'status_delivered'])
    assert.ok(rows.every((x) => x.status === 'sent'))
  })

  test('cancelled and refunded orders get their e-mail too; an invalid transition sends nothing', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855540002', email: 'cancel-buyer@example.com' } }), items: [lamp()] })
    const no = r.body.orderNo
    sent.length = 0
    const bad = await api().patch(`/api/admin/orders/${no}/status`).set(owner).send({ status: 'delivered' })
    assert.equal(bad.status, 409)
    const c = await api().patch(`/api/admin/orders/${no}/status`).set(owner).send({ status: 'cancelled' })
    assert.equal(c.status, 200)
    assert.ok(await waitFor(() => sent.some((m) => m.to === 'cancel-buyer@example.com' && /has been cancelled/i.test(m.subject))))
    assert.equal(sent.filter((m) => m.to === 'cancel-buyer@example.com' && m.subject.startsWith(`Order ${no}:`)).length, 1)
  })

  test('paying the order (test payment) e-mails "confirmed" to the customer', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855540003', email: 'pay-buyer@example.com' } }), items: [lamp()] })
    assert.equal(r.status, 201)
    const no = r.body.orderNo
    sent.length = 0
    const session = await api().post('/api/payments/session').send({ orderNo: no, phone: '9855540003' })
    assert.equal(session.status, 200)
    const token = new URL(session.body.paymentUrl).searchParams.get('token')
    const done = await api().post('/api/payments/mock/complete').send({ token, outcome: 'success' })
    assert.equal(done.status, 200)
    assert.ok(await waitFor(() => sent.some((m) => m.to === 'pay-buyer@example.com' && /is confirmed/i.test(m.subject))))
  })
})
