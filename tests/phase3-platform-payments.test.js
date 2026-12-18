// Juspay HyperCheckout against a local fake Juspay HTTP server (127.0.0.1, no network): session API, return URL, Basic-auth
// webhook, Order Status API outcomes (CHARGED / PENDING / FAILED / amount mismatch / provider down), idempotent replays.
// Replaces the phase 2 HMAC-stub tests (payments.test.js), whose contract no longer exists.
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

// ---------- fake Juspay ----------
const KEY = 'test-juspay-key-not-real'
const fake = { calls: [], status: new Map(), down: false }
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const call = { method: req.method, path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null }
    fake.calls.push(call)
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (fake.down) return send(503, { error: 'maintenance' })
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`${KEY}:`).toString('base64') || req.headers['x-merchantid'] !== 'test-merchant') {
      return send(401, { status: 'error', error_code: 'access_denied' })
    }
    if (req.method === 'POST' && req.url === '/session') {
      const id = `ordeh_${call.body.order_id}`
      return send(200, {
        status: 'NEW', id, order_id: call.body.order_id,
        payment_links: { web: `https://sandbox.juspay.in/orders/${id}/payment-page`, expiry: '2026-12-06T10:00:00Z' },
        sdk_payload: { requestId: 'r1', service: 'in.juspay.hyperpay', payload: { clientAuthToken: 'tkn_fake_never_forwarded' } },
      })
    }
    const m = /^\/orders\/([^/?]+)$/.exec(req.url)
    if (req.method === 'GET' && m) {
      const id = decodeURIComponent(m[1])
      const s = fake.status.get(id)
      if (!s) return send(404, { status: 'NOT_FOUND', error_code: 'not_found' })
      return send(200, { order_id: id, id: `ordeh_${id}`, currency: 'INR', customer_email: 'x@example.com', ...s })
    }
    send(404, { error: 'unknown route' })
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

process.env.TEST_ALLOW_INTEGRATIONS = '1'
process.env.PAYMENT_MODE = 'mock'
process.env.JUSPAY_BASE_URL = `http://127.0.0.1:${server.address().port}`
process.env.JUSPAY_MERCHANT_ID = 'test-merchant'
process.env.JUSPAY_API_KEY = KEY
process.env.JUSPAY_PAYMENT_PAGE_CLIENT_ID = 'test-client'
process.env.JUSPAY_WEBHOOK_USERNAME = 'hook-user'
process.env.JUSPAY_WEBHOOK_PASSWORD = 'hook-pass-not-real'
for (const k of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'SMTP_HOST', 'MAIL_FROM', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'STOREFRONT_URL', 'PUBLIC_BASE_URL']) delete process.env[k]
const { bearer, customer, ids, setup } = await import('./helpers.js')
const { signUp } = await import('./customer-helpers.js')

let t, P, shop, apiBase
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const PRODUCT = 'nord-tv-unit'
const stock = async () => (await q(`select i.qty_on_hand, i.qty_reserved from inventory i join products p on p.id = i.product_id where p.slug = $1`, [PRODUCT])).rows[0]
const place = async (phone, qty = 1, auth) => {
  const r = api().post('/api/orders').send({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P[PRODUCT], qty }] })
  const res = await (auth ? r.set(auth) : r)
  assert.equal(res.status, 201)
  return res.body
}
const orderRow = async (no) => (await q(`select status, payment_status from orders where order_no = $1`, [no])).rows[0]
const payments = async (no) => (await q(`select p.status, p.provider_txn_id, p.amount_paise, p.method, p.raw from payments p join orders o on o.id = p.order_id where o.order_no = $1 order by p.created_at`, [no])).rows
const charged = (o, over = {}) => ({ status: 'CHARGED', status_id: 21, amount: o.totals.total, txn_id: `txn-${o.orderNo}-1`, txn_uuid: 'eulfake1', payment_method_type: 'UPI', payment_method: 'UPI_COLLECT', ...over })
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64')
const hook = (orderNo, auth = basic('hook-user', 'hook-pass-not-real'), extra = {}) => {
  const r = api().post('/api/payments/juspay/webhook').send({ id: 'evt_1', event_name: 'ORDER_SUCCEEDED', date_created: '2026-12-05T10:00:00Z', content: { order: { order_id: orderNo, status: 'CHARGED', amount: 1, ...extra } } })
  return auth ? r.set('Authorization', auth) : r
}
const returnTo = (no, qs = '') => api().get(`/api/payments/juspay/return?order_id=${no}&status_id=21&status=CHARGED&signature=forged&signature_algorithm=HMAC-SHA256${qs}`)
const statusCalls = () => fake.calls.filter((c) => c.method === 'GET').length

before(async () => {
  t = await setup()
  P = await ids(api(), PRODUCT)
  const { config } = await import('../src/config.js')
  shop = config.storefrontUrl
  apiBase = config.apiBaseUrl
})
after(async () => { await t.db.close(); server.close() })

describe('Juspay session (POST /payments/juspay/session)', () => {
  test('returns only the payment page link; sends the documented fields; the phone must match', async () => {
    const o = await place('9855510001')
    assert.equal((await api().post('/api/payments/juspay/session').send({ orderNo: o.orderNo, phone: '9855510009' })).status, 404)
    const r = await api().post('/api/payments/juspay/session').send({ orderNo: o.orderNo.toLowerCase(), phone: '9855510001' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { paymentUrl: `https://sandbox.juspay.in/orders/ordeh_${o.orderNo}/payment-page` }, 'never forwards sdk_payload / client auth tokens')
    const call = fake.calls.findLast((c) => c.path === '/session')
    assert.equal(call.headers['content-type'], 'application/json')
    assert.equal(call.headers['x-routing-id'], o.orderNo)
    assert.deepEqual(call.body, {
      order_id: o.orderNo, amount: o.totals.total.toFixed(2), currency: 'INR', customer_id: '', customer_phone: '9855510001', customer_email: 'asha@example.com',
      payment_page_client_id: 'test-client', action: 'paymentPage', return_url: `${apiBase}/api/payments/juspay/return`, description: `Order ${o.orderNo}`,
    })

    assert.ok(!call.body.return_url.includes('?'), 'Juspay wants a return URL without query parameters')
  })

  test('customer_id is sent only when the order owner is signed in (saved payment methods never attach to a typed phone)', async () => {
    const s = await signUp(api())
    const o = await place('9855510002', 1, s.auth)
    assert.equal((await api().post('/api/payments/juspay/session').set(s.auth).send({ orderNo: o.orderNo, phone: '9855510002' })).status, 200)
    assert.equal(fake.calls.findLast((c) => c.path === '/session').body.customer_id, s.customer.id)
    assert.equal((await api().post('/api/payments/juspay/session').send({ orderNo: o.orderNo, phone: '9855510002' })).status, 200)
    assert.equal(fake.calls.findLast((c) => c.path === '/session').body.customer_id, '')
    const other = await signUp(api())
    await api().post('/api/payments/juspay/session').set(other.auth).send({ orderNo: o.orderNo, phone: '9855510002' })
    assert.equal(fake.calls.findLast((c) => c.path === '/session').body.customer_id, '', 'someone else signed in: still no customer id')
  })

  test('a paid / confirmed order is not payable again (409); provider down -> 502 without details', async () => {
    const o = await place('9855510003')
    fake.status.set(o.orderNo, charged(o))
    await returnTo(o.orderNo)
    const again = await api().post('/api/payments/juspay/session').send({ orderNo: o.orderNo, phone: '9855510003' })
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'ORDER_NOT_PAYABLE')
    const o2 = await place('9855510004')
    fake.down = true
    try {
      const down = await api().post('/api/payments/juspay/session').send({ orderNo: o2.orderNo, phone: '9855510004' })
      assert.equal(down.status, 502)
      assert.equal(down.body.error.code, 'PAYMENT_PROVIDER_ERROR')
    } finally { fake.down = false }
  })
})

describe('test payment simulator', () => {
  test('simulates failure, permits a retry, confirms success once, and records the provider as mock', async () => {
    const callsBefore = fake.calls.length
    const o = await place('9855510101')
    const session = await api().post('/api/payments/session').send({ orderNo: o.orderNo, phone: '9855510101' })
    assert.equal(session.status, 200)
    assert.equal(session.body.mode, 'mock')
    const token = new URL(session.body.paymentUrl).searchParams.get('token')
    assert.ok(token)
    assert.deepEqual((await api().get('/api/payments/mock/session').query({ token })).body, {
      orderNo: o.orderNo, status: 'pending_payment', paymentStatus: 'pending', total: o.totals.total,
    })

    const failed = await api().post('/api/payments/mock/complete').send({ token, outcome: 'failed' })
    assert.equal(failed.body.paymentStatus, 'failed')
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'failed' })
    assert.equal((await api().post('/api/payments/mock/complete').send({ token, outcome: 'success' })).body.outcome, 'failed')
    assert.equal((await payments(o.orderNo)).length, 1)

    const retry = await api().post('/api/payments/session').send({ orderNo: o.orderNo, phone: '9855510101' })
    const retryToken = new URL(retry.body.paymentUrl).searchParams.get('token')
    const paid = await api().post('/api/payments/mock/complete').send({ token: retryToken, outcome: 'success' })
    assert.equal(paid.body.outcome, 'success')
    assert.deepEqual(await orderRow(o.orderNo), { status: 'confirmed', payment_status: 'paid' })
    assert.equal((await payments(o.orderNo)).length, 2)
    assert.ok((await payments(o.orderNo)).every((p) => p.raw.simulated === true))
    const detail = await api().get(`/api/orders/${o.orderNo}`).query({ phone: '9855510101' })
    assert.equal(detail.body.paymentProvider, 'mock')

    const replay = await api().post('/api/payments/mock/complete').send({ token: retryToken, outcome: 'success' })
    assert.equal(replay.body.outcome, 'already_paid')
    assert.equal((await payments(o.orderNo)).length, 2)
    assert.equal(fake.calls.length, callsBefore, 'the simulator does not call Juspay')
  })

  test('rejects invalid payment sessions and prevents choosing mock mode in production', async () => {
    const o = await place('9855510102')
    assert.equal((await api().post('/api/payments/session').send({ orderNo: o.orderNo, phone: '9855510199' })).status, 404)
    assert.equal((await api().get('/api/payments/mock/session').query({ token: 'not-a-token' })).status, 401)

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', "import('./src/config.js')"], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, NODE_ENV: 'production', PAYMENT_MODE: 'mock' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /PAYMENT_MODE=mock is only available outside production/)
  })
})

describe('return URL (GET /payments/juspay/return): the query is never trusted, Order Status API decides', () => {
  test('CHARGED with the right amount confirms the order, converts stock, queues WhatsApp; replays change nothing', async () => {
    const before = await stock()
    const o = await place('9855510011', 2)
    fake.status.set(o.orderNo, charged(o))
    const r = await returnTo(o.orderNo)
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, `${shop}/order/${o.orderNo}?payment=success`)
    assert.deepEqual(await orderRow(o.orderNo), { status: 'confirmed', payment_status: 'paid' })
    const after = await stock()
    assert.deepEqual([after.qty_on_hand, after.qty_reserved], [before.qty_on_hand - 2, before.qty_reserved])
    const pay = await payments(o.orderNo)
    assert.equal(pay.length, 1)
    assert.deepEqual([pay[0].status, pay[0].provider_txn_id, Number(pay[0].amount_paise), pay[0].method], ['success', `txn-${o.orderNo}-1`, Math.round(o.totals.total * 100), 'UPI:UPI_COLLECT'])
    assert.equal(pay[0].raw.customer_email, undefined, 'only payment fields are stored, never the provider body')
    const n = (await q(`select n.template, n.channel from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [o.orderNo])).rows
    assert.deepEqual(n, [{ template: 'order_confirmed', channel: 'whatsapp' }])
    // replay (browser back / refresh) and a webhook for the same transaction
    assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=success`)
    assert.equal((await hook(o.orderNo)).body.outcome, 'already_paid')
    assert.deepEqual(await stock(), after)
    assert.equal((await payments(o.orderNo)).length, 1)
    assert.equal((await q(`select count(*)::int n from order_status_history h join orders o on o.id = h.order_id where o.order_no = $1 and h.to_status = 'confirmed'`, [o.orderNo])).rows[0].n, 1)
    assert.equal((await q(`select count(*)::int n from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [o.orderNo])).rows[0].n, 1)
  })

  test('PENDING keeps the order waiting (payment=pending); a forged "CHARGED" in the query changes nothing', async () => {
    const o = await place('9855510012')
    fake.status.set(o.orderNo, { status: 'PENDING_VBV', status_id: 23, amount: o.totals.total, txn_id: `txn-${o.orderNo}-p` })
    const r = await returnTo(o.orderNo)
    assert.equal(r.headers.location, `${shop}/order/${o.orderNo}?payment=pending`)
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'pending' })
    assert.equal((await payments(o.orderNo))[0].status, 'pending')
  })

  test('FAILED marks the payment failed and keeps the reservation; a later CHARGED attempt still confirms', async () => {
    const before = await stock()
    const o = await place('9855510013')
    fake.status.set(o.orderNo, { status: 'AUTHENTICATION_FAILED', status_id: 26, amount: o.totals.total, txn_id: `txn-${o.orderNo}-f` })
    assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=failed`)
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'failed' })
    assert.equal((await stock()).qty_reserved, before.qty_reserved + 1)
    fake.status.set(o.orderNo, charged(o, { txn_id: `txn-${o.orderNo}-2` }))
    assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=success`)
    assert.deepEqual(await orderRow(o.orderNo), { status: 'confirmed', payment_status: 'paid' })
    assert.deepEqual((await payments(o.orderNo)).map((p) => p.status), ['failed', 'success'])
  })

  test('no transaction yet (NEW) -> payment=failed so the shopper can try again; provider down -> payment=pending', async () => {
    const o = await place('9855510014')
    fake.status.set(o.orderNo, { status: 'NEW', status_id: 10, amount: o.totals.total })
    assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=failed`)
    assert.equal((await payments(o.orderNo)).length, 0)
    fake.down = true
    try {
      assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=pending`)
    } finally { fake.down = false }
  })

  test('unknown or malformed order ids never reach Juspay', async () => {
    const n = statusCalls()
    assert.equal((await returnTo('VG-20250101-ZZZZ')).status, 404)
    assert.equal((await api().get('/api/payments/juspay/return?order_id=../../etc')).status, 400)
    assert.equal(statusCalls(), n)
  })
})

describe('webhook (POST /payments/juspay/webhook)', () => {
  test('Basic auth is required and checked; a rejected call never touches the order or Juspay', async () => {
    const o = await place('9855510021')
    fake.status.set(o.orderNo, charged(o))
    const n = statusCalls()
    for (const auth of [null, basic('hook-user', 'wrong'), basic('other', 'hook-pass-not-real'), 'Bearer abc', 'Basic !!!']) {
      const r = await hook(o.orderNo, auth)
      assert.equal(r.status, 401, String(auth))
      assert.equal(r.body.error.code, 'INVALID_WEBHOOK_AUTH')
    }
    assert.equal(statusCalls(), n)
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'pending' })
  })

  test('the body is only a hint: a "CHARGED" event for an unpaid order changes nothing', async () => {
    const o = await place('9855510022')
    fake.status.set(o.orderNo, { status: 'NEW', status_id: 10, amount: o.totals.total })
    const r = await hook(o.orderNo, undefined, { status: 'CHARGED', amount: o.totals.total, txn_id: 'forged' })
    assert.equal(r.status, 200)
    assert.equal(r.body.outcome, 'not_paid')
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'pending' })
  })

  test('CHARGED confirms once; duplicate deliveries answer already_paid', async () => {
    const o = await place('9855510023')
    fake.status.set(o.orderNo, charged(o))
    const r1 = await hook(o.orderNo)
    assert.deepEqual([r1.status, r1.body], [200, { ok: true, outcome: 'confirmed' }])
    const r2 = await hook(o.orderNo)
    assert.deepEqual([r2.status, r2.body], [200, { ok: true, outcome: 'already_paid' }])
    assert.equal((await payments(o.orderNo)).length, 1)
  })

  test('a charged amount different from the order total is not accepted (order stays unpaid, recorded for the shop)', async () => {
    const o = await place('9855510024')
    fake.status.set(o.orderNo, charged(o, { amount: o.totals.total - 1 }))
    const r = await hook(o.orderNo)
    assert.deepEqual([r.status, r.body.outcome], [200, 'amount_mismatch'])
    assert.deepEqual(await orderRow(o.orderNo), { status: 'pending_payment', payment_status: 'pending' })
    assert.equal((await payments(o.orderNo))[0].status, 'pending')
    assert.equal((await returnTo(o.orderNo)).headers.location, `${shop}/order/${o.orderNo}?payment=pending`)
    fake.status.set(o.orderNo, charged(o, { currency: 'USD' }))
    assert.equal((await hook(o.orderNo)).body.outcome, 'amount_mismatch', 'currency must be INR')
  })

  test('unknown order -> 200 unknown_order (no retries); event without an order -> ignored; provider down -> 502 (Juspay retries)', async () => {
    assert.deepEqual((await hook('VG-20250101-ZZZZ')).body, { ok: true, outcome: 'unknown_order' })
    const none = await api().post('/api/payments/juspay/webhook').set('Authorization', basic('hook-user', 'hook-pass-not-real')).send({ event_name: 'REFUND_SUCCEEDED', content: {} })
    assert.deepEqual(none.body, { ok: true, outcome: 'ignored' })
    const o = await place('9855510025')
    fake.down = true
    try {
      const r = await hook(o.orderNo)
      assert.equal(r.status, 502)
      assert.equal(r.body.error.code, 'PAYMENT_PROVIDER_ERROR')
    } finally { fake.down = false }
  })
})
