import './env-ratelimit.js'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { customer, ids, setup } from './helpers.js'

let t, P

before(async () => {
  t = await setup()
  P = await ids(t.request, 'halo-floor-lamp')
})
after(() => t.db.close())

describe('error shape and hardening', () => {
  test('errors use { error: { code, message } } and never leak stacks', async () => {
    const nf = await t.request.get('/api/nope')
    assert.equal(nf.status, 404)
    assert.deepEqual(Object.keys(nf.body.error).sort(), ['code', 'message'])
    const bad = await t.request.post('/api/cart/quote').send({ items: 'x' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR')
    assert.ok(!JSON.stringify(bad.body).includes('node_modules'))
    const json = await t.request.post('/api/cart/quote').set('Content-Type', 'application/json').send('{"items": [')
    assert.equal(json.status, 400)
    assert.equal(json.body.error.code, 'INVALID_JSON')
    const big = await t.request.post('/api/cart/quote').send({ items: [], pad: 'x'.repeat(300_000) })
    assert.equal(big.status, 413)
  })

  test('security headers, no x-powered-by, CORS allow-list', async () => {
    const r = await t.request.get('/api/health')
    assert.equal(r.status, 200)
    assert.equal(r.headers['x-powered-by'], undefined)
    assert.equal(r.headers['x-content-type-options'], 'nosniff')
    assert.ok(r.headers['strict-transport-security'])
    const ok = await t.request.get('/api/health').set('Origin', 'http://localhost:5173')
    assert.equal(ok.headers['access-control-allow-origin'], 'http://localhost:5173')
    const evil = await t.request.get('/api/health').set('Origin', 'https://evil.example')
    assert.equal(evil.headers['access-control-allow-origin'], undefined)
    const pre = await t.request.options('/api/orders').set('Origin', 'http://localhost:5174').set('Access-Control-Request-Method', 'POST')
    assert.equal(pre.headers['access-control-allow-origin'], 'http://localhost:5174')
  })

  test('SQL metacharacters in filters are just data (parameterised queries)', async () => {
    const r = await t.request.get(`/api/products?q=${encodeURIComponent("'; drop table products; --")}`)
    assert.equal(r.status, 200)
    assert.equal(r.body.total, 0)
    assert.equal((await t.request.get(`/api/products?q=${encodeURIComponent('100%_\\')}`)).status, 200)
    assert.equal((await t.request.get('/api/products?category=' + encodeURIComponent("sofas' or '1'='1"))).status, 400)
    assert.equal((await t.request.get('/api/products?limit=100000')).status, 400)
    assert.equal((await t.request.get('/api/products')).body.total, 19)
  })

  test('juspay and twilio endpoints report NOT_CONFIGURED instead of pretending', async () => {
    for (const [method, url] of [['post', '/api/payments/juspay/session'], ['post', '/api/payments/juspay/webhook'], ['post', '/api/webhooks/twilio/status']]) {
      const r = await t.request[method](url).send({})
      assert.equal(r.status, 501, url)
      assert.equal(r.body.error.code, 'NOT_CONFIGURED')
    }
  })
})

describe('rate limits', () => {
  test('admin login is limited (3 per window here) and answers 429 RATE_LIMITED', async () => {
    const attempt = () => t.request.post('/api/admin/auth/login').send({ email: 'x@test.dev', password: 'whatever-password' })
    assert.equal((await attempt()).status, 401)
    assert.equal((await attempt()).status, 401)
    assert.equal((await attempt()).status, 401)
    const r = await attempt()
    assert.equal(r.status, 429)
    assert.equal(r.body.error.code, 'RATE_LIMITED')
    assert.ok(r.headers['ratelimit'] || r.headers['ratelimit-policy'])
  })

  test('order placement and order lookup share a strict limiter', async () => {
    const body = { ...customer(), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }
    assert.equal((await t.request.post('/api/orders').send(body)).status, 201)
    assert.equal((await t.request.post('/api/orders').send(body)).status, 201)
    assert.equal((await t.request.post('/api/orders').send(body)).status, 429)
  })

  test('analytics ingestion is limited', async () => {
    const send = () => t.request.post('/api/analytics/events').send({ visitorId: 'rate-visitor-1', events: [{ type: 'page_view', path: '/' }] })
    assert.equal((await send()).status, 202)
    assert.equal((await send()).status, 202)
    assert.equal((await send()).status, 429)
  })
})
