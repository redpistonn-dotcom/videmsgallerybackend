// Sign-up must answer the same for new and registered addresses (no account discovery through the throttle), the
// "you already have an account" notice is throttled like a code, and a NUL character in text is a 400, never a 500.
import './env-signup-throttle.js'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { emailCodes, emailNotices, installEmailSender, installFakeSenders, lastEmailCode, newIdentity } from './customer-helpers.js'

let t
const register = (who) => t.request.post('/api/auth/register').set('X-VG-Client', 'web').send(who)
const backdate = (email) => t.db.query(`update customer_email_signups set last_sent_at = now() - interval '2 minutes' where email = $1`, [email])

before(async () => {
  t = await setup()
  await installFakeSenders()
  await installEmailSender()
})
after(() => t.db.close())

describe('sign-up does not reveal which addresses have accounts', () => {
  test('new and registered addresses get the same answers in the same order', async () => {
    const existing = newIdentity('known')
    assert.equal((await register(existing)).status, 202)
    const v = await t.request.post('/api/auth/register/verify').set('X-VG-Client', 'web').send({ email: existing.email, code: lastEmailCode(existing.email) })
    assert.equal(v.status, 201)
    await t.db.query(`delete from customer_email_signups where email = $1`, [existing.email]) // as a day later

    const fresh = newIdentity('fresh')
    const run = async (who) => {
      const out = []
      out.push((await register(who)).status) // first request
      out.push((await register(who)).status) // too soon
      for (let i = 0; i < 3; i++) { await backdate(who.email); out.push((await register(who)).status) } // hourly cap reached on the 4th send
      return out
    }
    const a = await run(fresh)
    const b = await run({ ...existing, name: 'Someone else' })
    assert.deepEqual(a, [202, 429, 202, 202, 429])
    assert.deepEqual(b, a, 'a registered address must look exactly like a new one')
  })

  test('the account-exists notice is capped like codes and never carries a code', async () => {
    const who = newIdentity('noticed')
    await register(who)
    await t.request.post('/api/auth/register/verify').set('X-VG-Client', 'web').send({ email: who.email, code: lastEmailCode(who.email) })
    await t.db.query(`delete from customer_email_signups where email = $1`, [who.email])
    const codesBefore = emailCodes.filter((c) => c.email === who.email).length
    for (let i = 0; i < 8; i++) { await backdate(who.email); await register(who) }
    assert.equal(emailNotices.filter((n) => n.email === who.email).length, 3, 'at most 3 notices an hour')
    // resend for a registered address sends the notice, never a sign-up code
    await t.db.query(`update customer_email_signups set send_count = 1, last_sent_at = now() - interval '2 minutes' where email = $1`, [who.email])
    assert.equal((await t.request.post('/api/auth/register/resend').set('X-VG-Client', 'web').send({ email: who.email })).status, 202)
    assert.equal(emailCodes.filter((c) => c.email === who.email).length, codesBefore, 'no code mailed to a registered address')
    assert.equal(emailNotices.filter((n) => n.email === who.email).length, 4)
    // and the stored row cannot be verified into a second account
    const bad = await t.request.post('/api/auth/register/verify').set('X-VG-Client', 'web').send({ email: who.email, code: '123456' })
    assert.equal(bad.status, 400)
  })
})

describe('NUL characters', () => {
  test('text with a NUL byte is a 400, not a 500', async () => {
    const r1 = await t.request.get('/api/products').query({ q: 'ab\u0000cd' })
    assert.equal(r1.status, 400)
    const r2 = await t.request.post('/api/cart/quote').set('X-VG-Client', 'web').send({ items: [], couponCode: 'AB\u0000CD' })
    assert.ok(r2.status < 500, `got ${r2.status}`)
    const r3 = await register({ ...newIdentity('nul'), name: 'Nul\u0000Name' })
    assert.ok(r3.status < 500, `got ${r3.status}`)
  })
})
