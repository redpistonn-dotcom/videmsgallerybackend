// Phase 3 mail + WhatsApp templates + integrations status, with fake transports only (nothing leaves the process):
// nodemailer is replaced by an in-memory transport, Twilio by a fake globalThis.fetch.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

process.env.TEST_ALLOW_INTEGRATIONS = '1'
for (const k of ['JUSPAY_MERCHANT_ID', 'JUSPAY_API_KEY', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) delete process.env[k]
process.env.SMTP_HOST = 'smtp.example.test'
process.env.SMTP_PORT = '587'
process.env.SMTP_USER = 'mailer'
process.env.SMTP_PASS = 'smtp-pass-not-real'
process.env.MAIL_FROM = "Videm's Gallery <no-reply@example.test>"
process.env.MAIL_REPLY_TO = 'hello@example.test'
process.env.ORDER_ALERT_EMAIL = 'shop@example.test, owner@example.test'
process.env.TWILIO_ACCOUNT_SID = 'ACtestfake'
process.env.TWILIO_AUTH_TOKEN = 'test-twilio-token-not-real'
process.env.TWILIO_WHATSAPP_FROM = 'whatsapp:+14155238886'
process.env.TWILIO_OTP_CONTENT_SID = 'HX' + 'a'.repeat(32)
process.env.TWILIO_ORDER_CONTENT_SID = 'HX' + 'b'.repeat(32)
process.env.STOREFRONT_URL = 'https://shop.example.test'
process.env.PUBLIC_BASE_URL = 'https://shop.example.test'
const { bearer, createAdmin, customer, ids, login, setup } = await import('./helpers.js')
const { signUp } = await import('./customer-helpers.js')

let t, P, tok, mailer
const sent = []
const twilio = []
const realFetch = globalThis.fetch
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 20)) } return false }

before(async () => {
  t = await setup()
  mailer = await import('../src/services/mailer.js')
  mailer.setTransport({ sendMail: async (m) => { if (String(m.to).includes('fail@')) throw Object.assign(new Error('550 <fail@example.com> rejected'), { code: 'EENVELOPE', responseCode: 550 }); sent.push(m); return { messageId: `<m${sent.length}@test>` } } })
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.twilio.com/')) return realFetch(url, init)
    twilio.push(Object.fromEntries(new URLSearchParams(String(init.body))))
    return new Response(JSON.stringify({ sid: `SM${twilio.length}` }), { status: 201, headers: { 'Content-Type': 'application/json' } })
  }
  P = await ids(api(), 'halo-floor-lamp')
  await createAdmin(t.db, { role: 'owner' })
  tok = await login(api(), { email: 'owner@test.dev', password: 'correct-horse-battery' })
})
after(async () => { globalThis.fetch = realFetch; mailer.setTransport(null); await t.db.close() })

describe('e-mail (SMTP via nodemailer; fake transport here)', () => {
  test('order placed: confirmation to the customer + alert to the shop, after the order committed; logged without addresses', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855520001', email: 'buyer@example.com', name: 'Ravi <b>Kumar</b>' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(r.status, 201)
    assert.ok(await waitFor(() => sent.filter((m) => m.subject.includes(r.body.orderNo)).length === 2))
    const mine = sent.filter((m) => m.subject.includes(r.body.orderNo))
    const conf = mine.find((m) => m.to === 'buyer@example.com')
    const alert = mine.find((m) => Array.isArray(m.to))
    assert.equal(conf.from, "Videm's Gallery <no-reply@example.test>")
    assert.equal(conf.replyTo, 'hello@example.test')
    assert.match(conf.html, /Ravi/)
    assert.ok(!conf.html.includes('<b>Kumar</b>') && !alert.html.includes('<b>Kumar</b>'), 'names are HTML-escaped')
    assert.ok(conf.html.includes(`https://shop.example.test/order/${r.body.orderNo}`))
    assert.match(conf.text, /Total: ₹/)
    assert.deepEqual(alert.to, ['shop@example.test', 'owner@example.test'])
    assert.ok(alert.html.includes(`https://shop.example.test/admin/orders/${r.body.orderNo}`))
    assert.ok(await waitFor(async () => (await q(`select count(*)::int n from notifications n join orders o on o.id = n.order_id where o.order_no = $1 and n.status = 'sent'`, [r.body.orderNo])).rows[0].n === 2))
    const rows = (await q(`select n.channel, n.template, n.to_phone, n.payload, n.provider_sid from notifications n join orders o on o.id = n.order_id where o.order_no = $1 order by n.template`, [r.body.orderNo])).rows
    assert.deepEqual(rows.map((x) => [x.channel, x.template, x.to_phone]), [['email', 'order_alert', null], ['email', 'order_placed', null]])
    assert.ok(!JSON.stringify(rows).includes('@example.com'))
  })

  test('no customer e-mail -> only the shop alert; a refused address is recorded as failed (code only) and the order still succeeds', async () => {
    const before = sent.length
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855520002', email: '' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(r.status, 201)
    assert.ok(await waitFor(() => sent.length === before + 1))
    assert.ok(Array.isArray(sent.at(-1).to))
    const f = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855520003', email: 'fail@example.com' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(f.status, 201)
    assert.ok(await waitFor(async () => (await q(`select count(*)::int n from notifications n join orders o on o.id = n.order_id where o.order_no = $1 and n.status = 'failed'`, [f.body.orderNo])).rows[0].n === 1))
    const err = (await q(`select n.error from notifications n join orders o on o.id = n.order_id where o.order_no = $1 and n.status = 'failed'`, [f.body.orderNo])).rows[0].error
    assert.equal(err, 'smtp EENVELOPE 550')
  })

  test('password reset goes out by e-mail (registered at boot): branded, 6-digit code, expiry, no link', async () => {
    const s = await signUp(api())
    const r = await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    assert.equal(r.status, 202)
    assert.ok(await waitFor(() => sent.some((m) => m.to === s.who.email)))
    const m = sent.find((x) => x.to === s.who.email)
    assert.match(m.subject, /^\d{6} is your .* password reset code$/)
    assert.match(m.html, />\d{6}</)
    assert.ok(!/reset-password/.test(m.html), 'a code, not a link')
    assert.match(m.html, /expires in 30 minutes/)
    const row = (await q(`select channel, template, to_phone, order_id, status from notifications where template = 'password_reset'`)).rows
    assert.deepEqual(row, [{ channel: 'email', template: 'password_reset', to_phone: null, order_id: null, status: 'sent' }])
  })
})

describe('WhatsApp Content Templates (Twilio)', () => {
  test('order updates use TWILIO_ORDER_CONTENT_SID with ContentVariables (no free-form Body)', async () => {
    const r = await api().post('/api/orders').send({ ...customer({ customer: { phone: '9855520010', name: 'Meera Iyer' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    const ch = await api().patch(`/api/admin/orders/${r.body.orderNo}/status`).set(bearer(tok)).send({ status: 'confirmed' })
    assert.equal(ch.status, 200)
    assert.ok(await waitFor(() => twilio.some((m) => m.To === 'whatsapp:+919855520010')))
    const m = twilio.find((x) => x.To === 'whatsapp:+919855520010')
    assert.equal(m.ContentSid, 'HX' + 'b'.repeat(32))
    assert.equal(m.Body, undefined)
    const v = JSON.parse(m.ContentVariables)
    assert.equal(v['1'], 'Meera')
    assert.equal(v['2'], r.body.orderNo)
    assert.match(v['3'], /^is confirmed \(total ₹[\d,]+\)/)
  })

  test('OTP uses TWILIO_OTP_CONTENT_SID with the code as {{1}}', async () => {
    const r = await api().post('/api/auth/otp/request').send({ phone: '9855520011' })
    assert.equal(r.status, 202)
    const m = twilio.findLast((x) => x.To === 'whatsapp:+919855520011')
    assert.equal(m.ContentSid, 'HX' + 'a'.repeat(32))
    assert.match(JSON.parse(m.ContentVariables)['1'], /^\d{6}$/)
    assert.equal(m.Body, undefined)
  })
})

describe('GET /admin/integrations/status', () => {
  test('booleans and public values only, never secrets', async () => {
    const r = await api().get('/api/admin/integrations/status').set(bearer(tok))
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, {
      payments: { provider: 'juspay', configured: false, mode: null },
      whatsapp: { configured: true, otpTemplate: true, orderTemplate: true },
      email: { configured: true, from: "Videm's Gallery <no-reply@example.test>" },
      storage: { driver: 'local' },
      publicBaseUrl: 'https://shop.example.test',
    })
    for (const secret of ['smtp-pass-not-real', 'test-twilio-token-not-real', 'ACtestfake']) assert.ok(!JSON.stringify(r.body).includes(secret))
    assert.equal((await api().get('/api/admin/integrations/status')).status, 401)
  })
})
