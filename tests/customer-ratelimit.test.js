import './env-customer-ratelimit.js'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { installFakeSenders } from './customer-helpers.js'

let t, fake
const q = (sql, params) => t.db.query(sql, params)
const otp = (phone) => t.request.post('/api/auth/otp/request').send({ phone })

before(async () => {
  t = await setup()
  fake = await installFakeSenders()
})
after(() => t.db.close())

describe('OTP throttling (per number, per hour, per IP)', () => {
  test('resend throttle per number, hourly cap per number, then the per-IP limiter (6 per window here)', async () => {
    const a = '9866600001'
    const backdate = () => q(`update customer_otp_challenges set created_at = now() - interval '2 minutes', expires_at = now() + interval '3 minutes' where phone = $1`, [a])
    assert.equal((await otp(a)).status, 202) // IP request 1
    const tooSoon = await otp(a) // 2
    assert.equal(tooSoon.status, 429)
    assert.equal(tooSoon.body.error.code, 'OTP_THROTTLED')
    assert.ok(tooSoon.body.error.details.retryAfterSeconds > 0 && tooSoon.body.error.details.retryAfterSeconds <= 60)
    await backdate()
    assert.equal((await otp(a)).status, 202) // 3
    await backdate()
    assert.equal((await otp(a)).status, 202) // 4  (3 codes in the last hour)
    await backdate()
    const capped = await otp(a) // 5
    assert.equal(capped.status, 429)
    assert.equal(capped.body.error.code, 'OTP_THROTTLED')
    assert.equal(fake.otps.filter((o) => o.phone === a).length, 3, 'a throttled request sends nothing')
    assert.equal((await otp('9866600002')).status, 202) // 6: another number is unaffected
    const ip = await otp('9866600003') // 7: the IP budget is spent
    assert.equal(ip.status, 429)
    assert.equal(ip.body.error.code, 'RATE_LIMITED')
    assert.ok(ip.headers['ratelimit'] || ip.headers['ratelimit-policy'])
  })
})

describe('sign-up e-mail code throttling (per address; called as the service so the per-IP limiter stays out of it)', () => {
  test('resend wait per address, then the hourly cap (3 here); a throttled call sends nothing', async () => {
    const { startSignup, resendSignupCode } = await import('../src/services/accounts.js')
    const { emailCodes } = await import('./customer-helpers.js')
    const email = 'throttle-me@example.com'
    const details = { name: 'Thr Ottle', email, phone: '9866600009', password: 'Teak-Wood-2024!' }
    const sent = () => emailCodes.filter((c) => c.email === email).length
    const backdate = () => q(`update customer_email_signups set last_sent_at = now() - interval '2 minutes' where email = $1`, [email])
    await startSignup(details, '10.0.0.1')
    assert.equal(sent(), 1)
    await assert.rejects(startSignup(details, '10.0.0.1'), (e) => e.code === 'OTP_THROTTLED' && e.details.retryAfterSeconds > 0 && e.details.retryAfterSeconds <= 60)
    await assert.rejects(resendSignupCode({ email }, '10.0.0.1'), (e) => e.code === 'OTP_THROTTLED')
    assert.equal(sent(), 1)
    await backdate(); await resendSignupCode({ email }, '10.0.0.1') // 2 codes this hour
    await backdate(); await resendSignupCode({ email }, '10.0.0.1') // 3 codes this hour
    await backdate()
    await assert.rejects(resendSignupCode({ email }, '10.0.0.1'), (e) => e.code === 'OTP_THROTTLED' && e.details.retryAfterSeconds === 3600)
    assert.equal(sent(), 3)
  })
})

describe('customer auth throttling (per IP)', () => {
  test('login attempts are limited per IP and answer 429 RATE_LIMITED (4 per window here)', async () => {
    const attempt = () => t.request.post('/api/auth/login').send({ email: 'x@example.com', password: 'Wrong-Password-1!' })
    for (let i = 0; i < 4; i++) assert.equal((await attempt()).status, 401)
    const r = await attempt()
    assert.equal(r.status, 429)
    assert.equal(r.body.error.code, 'RATE_LIMITED')
    // the same limiter protects registration, refresh and reset
    assert.equal((await t.request.post('/api/auth/refresh').send({ refreshToken: 'x'.repeat(40) })).status, 429)
  })
})
