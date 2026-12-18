import './env-twilio.js'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'

let t, P, tok
const calls = []
let respond = () => ({ ok: true, status: 201, json: async () => ({ sid: 'SMfake123' }) })
const realFetch = globalThis.fetch
const q = (sql, params) => t.db.query(sql, params)
const settle = () => new Promise((r) => setTimeout(r, 50))

before(async () => {
  // No real network access: Twilio's REST API is replaced by this stub.
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return respond() }
  t = await setup()
  P = await ids(t.request, 'halo-floor-lamp')
  tok = await login(t.request, await createAdmin(t.db, { role: 'admin' }))
})
after(async () => { globalThis.fetch = realFetch; await t.db.close() })

const newOrder = async (phone) => (await t.request.post('/api/orders').send({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })).body
const setStatus = (no, status) => t.request.patch(`/api/admin/orders/${no}/status`).set(bearer(tok)).send({ status })

describe('twilio WhatsApp (stubbed transport)', () => {
  test('status change queues a notification and sends it through Twilio, recording the sid', async () => {
    const o = await newOrder('9866600001')
    assert.equal(calls.length, 0) // order creation itself sends nothing
    assert.equal((await setStatus(o.orderNo, 'confirmed')).status, 200)
    await settle()
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /api\.twilio\.com\/2010-04-01\/Accounts\/ACtestfake\/Messages\.json$/)
    const body = new URLSearchParams(calls[0].init.body)
    assert.equal(body.get('To'), 'whatsapp:+919866600001')
    assert.equal(body.get('From'), 'whatsapp:+14155238886')
    assert.match(body.get('Body'), new RegExp(o.orderNo))
    assert.match(calls[0].init.headers.Authorization, /^Basic /)
    const n = (await q(`select n.status, n.provider_sid, n.error, n.attempts from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [o.orderNo])).rows[0]
    assert.deepEqual(n, { status: 'sent', provider_sid: 'SMfake123', error: null, attempts: 1 })
  })

  test('a Twilio failure is recorded without leaking secrets and does not break the status change', async () => {
    respond = () => ({ ok: false, status: 400, json: async () => ({ code: 63016, message: 'Template required' }) })
    const o = await newOrder('9866600002')
    assert.equal((await setStatus(o.orderNo, 'cancelled')).status, 200)
    await settle()
    const n = (await q(`select n.status, n.error from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [o.orderNo])).rows[0]
    assert.equal(n.status, 'failed')
    assert.match(n.error, /twilio 400/)
    assert.ok(!n.error.includes('test-twilio-token-not-real'))
    respond = () => ({ ok: true, status: 201, json: async () => ({ sid: 'SMfake123' }) })
  })

  test('status callback requires a valid X-Twilio-Signature and updates the notification', async () => {
    const o = await newOrder('9866600003')
    await setStatus(o.orderNo, 'confirmed')
    await settle()
    const params = { MessageSid: 'SMfake123', MessageStatus: 'delivered' }
    const url = process.env.TWILIO_WEBHOOK_URL
    const sig = crypto.createHmac('sha1', process.env.TWILIO_AUTH_TOKEN).update(url + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64')
    assert.equal((await t.request.post('/api/webhooks/twilio/status').type('form').send(params)).status, 401)
    assert.equal((await t.request.post('/api/webhooks/twilio/status').set('X-Twilio-Signature', 'bad').type('form').send(params)).status, 401)
    const ok = await t.request.post('/api/webhooks/twilio/status').set('X-Twilio-Signature', sig).type('form').send(params)
    assert.equal(ok.status, 200)
    assert.ok(ok.body.updated >= 1)
    assert.equal((await q(`select status from notifications where provider_sid = 'SMfake123' limit 1`)).rows[0].status, 'delivered')
  })
})
