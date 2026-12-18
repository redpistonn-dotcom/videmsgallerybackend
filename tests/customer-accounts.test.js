import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'
import { NEW_PASSWORD, PASSWORD, address, allCodes, emailCodes, emailNotices, failEmailDelivery, installFakeSenders, lastEmailCode, loginReq, logoutReq, newIdentity, refreshCookieOf, refreshReq, register, resendReq, signUp, verifyReq } from './customer-helpers.js'

let t, fake, P, adminTok, staffTok, config
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const place = (body, auth) => { const r = api().post('/api/orders').send(body); return auth ? r.set(auth) : r }

before(async () => {
  t = await setup()
  fake = await installFakeSenders()
  config = (await import('../src/config.js')).config
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp', 'luna-coffee-table', 'torcello-dining-chair')
  adminTok = await login(t.request, await createAdmin(t.db, { role: 'owner' }))
  staffTok = await login(t.request, await createAdmin(t.db, { role: 'staff' }))
})
after(() => t.db.close())

const noSecrets = (body) => {
  const s = JSON.stringify(body)
  assert.ok(!/password_hash|\$2[aby]\$|token_hash|code_hash/.test(s), 'response must not contain hashes')
}

describe('registration and password login', () => {
  test('register e-mails a code and creates nothing; the right code creates an active, e-mail-verified customer and signs in; login then works', async () => {
    const who = newIdentity('reg')
    const r = await register(api(), { ...who, email: who.email.toUpperCase() })
    assert.equal(r.status, 202)
    assert.deepEqual(Object.keys(r.body).sort(), ['expiresInSeconds', 'message', 'ok', 'resendAfterSeconds'])
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, [who.email])).rows[0].n, 0, 'no account before the code is entered')
    const code = lastEmailCode(who.email) // e-mail is case-insensitive
    assert.match(code, /^\d{6}$/)
    const v = await verifyReq(api(), who.email.toUpperCase(), code)
    assert.equal(v.status, 201)
    assert.equal(v.body.tokenType, 'Bearer')
    assert.equal(v.body.isNewAccount, true)
    assert.ok(v.body.accessToken && refreshCookieOf(v))
    assert.equal(v.body.refreshToken, undefined, 'the refresh token lives only in the HttpOnly cookie')
    assert.equal(v.body.customer.email, who.email)
    assert.deepEqual(v.body.customer.login, { password: true, email: { address: who.email, verified: true }, phone: null, google: false })
    noSecrets(v.body)
    const row = (await q(`select c.account_status, c.registered_at, i.identifier, i.password_hash, i.verified_at from customers c join customer_identities i on i.customer_id = c.id where i.identifier = $1`, [who.email])).rows[0]
    assert.equal(row.account_status, 'active')
    assert.ok(row.registered_at && row.verified_at)
    assert.notEqual(row.password_hash, who.password)
    assert.match(row.password_hash, /^\$2[aby]\$/)
    assert.equal((await q(`select count(*)::int n from customer_email_signups where email = $1`, [who.email])).rows[0].n, 0, 'the pending sign-up is gone')
    const l = await loginReq(api(), who)
    assert.equal(l.status, 200)
    assert.equal(l.body.expiresIn, 900)
    noSecrets(l.body)
  })

  test('register is enumeration-safe: an existing e-mail gets the identical answer, a notice instead of a code, and no second account', async () => {
    const s = await signUp(api())
    const before = (await q(`select count(*)::int n from customers where email = $1`, [s.who.email])).rows[0].n
    const codes = emailCodes.length
    const b = await register(api(), { ...s.who, name: 'Someone Else', phone: '9811100000', password: NEW_PASSWORD })
    const fresh = newIdentity('enum2')
    const a = await register(api(), fresh)
    assert.equal(b.status, a.status)
    assert.deepEqual(Object.keys(b.body).sort(), Object.keys(a.body).sort())
    assert.deepEqual(b.body, a.body)
    assert.equal(emailCodes.length, codes + 1, 'only the new address was sent a code')
    assert.ok(emailNotices.some((n) => n.email === s.who.email))
    // a throttle record exists (so registered and new addresses are throttled alike) but no code was mailed for it and it cannot be verified
    const guess = await api().post('/api/auth/register/verify').set('X-VG-Client', 'web').send({ email: s.who.email, code: '000000' })
    assert.equal(guess.status, 400)
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, [s.who.email])).rows[0].n, before)
    // the attacker's password was NOT applied to the existing account
    assert.equal((await loginReq(api(), s.who)).status, 200)
    assert.equal((await loginReq(api(), { ...s.who, password: NEW_PASSWORD })).status, 401)
  })

  test('password policy: short, common, repetitive and e-mail based passwords are rejected with field details', async () => {
    const who = newIdentity('pol')
    for (const pw of ['Short1!', 'password123', 'aaaaaaaaaaaa', 'abcdefghijkl', who.email, `${who.email.split('@')[0]}!!`]) {
      const r = await register(api(), { ...who, password: pw })
      assert.equal(r.status, 400, pw)
      assert.equal(r.body.error.code, 'VALIDATION_ERROR')
      assert.equal(r.body.error.details[0].path, 'password')
    }
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, [who.email])).rows[0].n, 0)
    assert.equal((await register(api(), { ...who, email: 'not-an-email' })).status, 400)
    assert.equal((await register(api(), { ...who, phone: '12345' })).status, 400)
  })

  test('login failures (unknown e-mail, wrong password) are indistinguishable', async () => {
    const { who } = await signUp(api())
    const wrong = await loginReq(api(), { ...who, password: 'Wrong-Password-1!' })
    const unknown = await loginReq(api(), { email: 'nobody@example.com', password: 'Wrong-Password-1!' })
    assert.equal(wrong.status, 401)
    assert.equal(unknown.status, 401)
    assert.deepEqual(wrong.body, unknown.body)
    assert.equal(wrong.body.error.code, 'INVALID_CREDENTIALS')
  })

  test('brute force: 5 wrong passwords lock the account (even the right password is refused), then it unlocks; same generic answer', async () => {
    const { who } = await signUp(api())
    for (let i = 0; i < 5; i++) assert.equal((await loginReq(api(), { ...who, password: 'Wrong-Password-1!' })).status, 401)
    const locked = await loginReq(api(), who)
    assert.equal(locked.status, 401)
    assert.equal(locked.body.error.code, 'INVALID_CREDENTIALS')
    assert.equal((await q(`select count(*)::int n from customer_security_events e join customers c on c.id = e.customer_id where c.email = $1 and e.event = 'login_locked'`, [who.email])).rows[0].n, 1)
    await q(`update customer_identities set locked_until = now() - interval '1 minute' where identifier = $1`, [who.email])
    assert.equal((await loginReq(api(), who)).status, 200)
    assert.equal((await q(`select failed_attempts from customer_identities where identifier = $1`, [who.email])).rows[0].failed_attempts, 0)
  })
})

describe('sign-up e-mail code', () => {
  test('a wrong code is refused, the code dies after 5 guesses (even the right one), and starting again issues a fresh one', async () => {
    const who = newIdentity('code')
    await register(api(), who)
    const right = lastEmailCode(who.email)
    const wrong = right === '000000' ? '111111' : '000000'
    for (let i = 0; i < 5; i++) {
      const r = await verifyReq(api(), who.email, wrong)
      assert.equal(r.status, 400)
      assert.equal(r.body.error.code, 'OTP_INVALID')
    }
    assert.equal((await verifyReq(api(), who.email, right)).status, 400, 'locked out after max_attempts')
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, [who.email])).rows[0].n, 0)
    await register(api(), who) // start again
    assert.equal((await verifyReq(api(), who.email, lastEmailCode(who.email))).status, 201)
  })

  test('an expired code, an unknown e-mail and a malformed code all answer the same generic 400', async () => {
    const who = newIdentity('exp')
    await register(api(), who)
    const code = lastEmailCode(who.email)
    await q(`update customer_email_signups set expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' where email = $1`, [who.email])
    const expired = await verifyReq(api(), who.email, code)
    const unknown = await verifyReq(api(), 'nobody-here@example.com', '123456')
    assert.equal(expired.status, 400)
    assert.deepEqual(expired.body, unknown.body)
    assert.equal(expired.body.error.code, 'OTP_INVALID')
    const bad = await verifyReq(api(), who.email, '12ab56')
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR')
  })

  test('only the newest code works; resend replaces the old one and resets the guesses', async () => {
    const who = newIdentity('resend')
    await register(api(), who)
    const first = lastEmailCode(who.email)
    const rs = await resendReq(api(), who.email)
    assert.equal(rs.status, 202)
    const second = lastEmailCode(who.email)
    if (second !== first) assert.equal((await verifyReq(api(), who.email, first)).status, 400, 'the earlier code is dead')
    assert.equal((await verifyReq(api(), who.email, second)).status, 201)
  })

  test('resend for an unknown address or a verified account answers 202 and sends nothing', async () => {
    const s = await signUp(api())
    const before = emailCodes.length
    assert.equal((await resendReq(api(), 'never-seen@example.com')).status, 202)
    assert.equal((await resendReq(api(), s.who.email)).status, 202)
    assert.equal(emailCodes.length, before)
  })

  test('a Google-linked address cannot start an e-mail sign-up (it gets the "already have an account" notice)', async () => {
    const email = 'google-first@example.com'
    const c = (await q(`insert into customers (name, phone, email, account_status, registered_at) values ('G User', '9822200001', $1, 'active', now()) returning id`, [email])).rows[0]
    await q(`insert into customer_google_identities (customer_id, google_sub, email) values ($1, 'sub-google-first', $2)`, [c.id, email])
    const codes = emailCodes.length
    assert.equal((await register(api(), { ...newIdentity('gf'), email })).status, 202)
    assert.equal(emailCodes.length, codes)
    assert.ok(emailNotices.some((n) => n.email === email))
    const guess = await api().post('/api/auth/register/verify').set('X-VG-Client', 'web').send({ email, code: '000000' })
    assert.equal(guess.status, 400, 'the throttle record of a registered address can never be verified')
  })

  test('an e-mail provider outage answers 502, keeps no pending sign-up, and the code never reaches the database or response', async () => {
    const who = newIdentity('down')
    failEmailDelivery(true)
    try {
      const r = await register(api(), who)
      assert.equal(r.status, 502)
      assert.equal(r.body.error.code, 'DELIVERY_FAILED')
      assert.ok(!/provider down|\d{6}/.test(JSON.stringify(r.body)))
    } finally { failEmailDelivery(false) }
    assert.equal((await q(`select count(*)::int n from customer_email_signups where email = $1`, [who.email])).rows[0].n, 0)
    assert.equal((await register(api(), who)).status, 202, 'works again once the provider is back')
  })

  test('without a configured e-mail sender, sign-up answers 501 NOT_CONFIGURED', async () => {
    const { resetSenders } = await import('../src/services/senders.js')
    resetSenders()
    try {
      const r = await register(api(), newIdentity('off'))
      assert.equal(r.status, 501)
      assert.equal(r.body.error.code, 'NOT_CONFIGURED')
    } finally { fake = await installFakeSenders() }
  })

  test('the code is stored only as a hash and the security trail never holds it', async () => {
    const who = newIdentity('hash')
    await register(api(), who)
    const code = lastEmailCode(who.email)
    const row = (await q(`select * from customer_email_signups where email = $1`, [who.email])).rows[0]
    assert.match(row.code_hash, /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(row).includes(code) || code.length < 6)
    assert.notEqual(row.password_hash, who.password)
    const trail = JSON.stringify((await q(`select detail from customer_security_events order by id desc limit 50`)).rows)
    assert.ok(!trail.includes(`"${code}"`))
  })
})

describe('sessions: rotation, reuse detection, logout, isolation', () => {
  test('refresh rotates the token; replaying the old one revokes the whole login (access token included)', async () => {
    const s = await signUp(api())
    const r1 = await refreshReq(api(), s.tokens.refreshToken)
    assert.equal(r1.status, 200)
    assert.notEqual(refreshCookieOf(r1), s.tokens.refreshToken)
    assert.equal((await api().get('/api/me').set(bearer(r1.body.accessToken))).status, 200)
    assert.equal((await api().get('/api/me').set(s.auth)).status, 200) // the earlier access token lives until it expires (same login)
    const r2 = await refreshReq(api(), refreshCookieOf(r1))
    assert.equal(r2.status, 200)
    // replay of the first (already rotated) token: theft signal
    const replay = await refreshReq(api(), s.tokens.refreshToken)
    assert.equal(replay.status, 401)
    assert.equal(replay.body.error.code, 'INVALID_REFRESH_TOKEN')
    assert.equal((await refreshReq(api(), refreshCookieOf(r2))).status, 401, 'the newest token died with the family')
    assert.equal((await api().get('/api/me').set(bearer(r2.body.accessToken))).status, 401, 'and so did its access token')
    assert.equal((await q(`select count(*)::int n from customer_sessions s join customers c on c.id = s.customer_id where c.email = $1 and s.revoked_reason = 'reuse_detected'`, [s.who.email])).rows[0].n, 3)
    assert.equal((await q(`select count(*)::int n from customer_security_events e join customers c on c.id = e.customer_id where c.email = $1 and e.event = 'refresh_reuse_detected'`, [s.who.email])).rows[0].n, 1)
  })

  test('refresh tokens are stored only as SHA-256 hashes and unknown / expired tokens get the same 401', async () => {
    const s = await signUp(api())
    const stored = (await q(`select token_hash from customer_sessions s join customers c on c.id = s.customer_id where c.email = $1`, [s.who.email])).rows
    assert.equal(stored.length, 1)
    assert.match(stored[0].token_hash, /^[0-9a-f]{64}$/)
    assert.ok(!stored[0].token_hash.includes(s.tokens.refreshToken))
    const unknown = await refreshReq(api(), 'x'.repeat(64))
    assert.equal(unknown.status, 401)
    await q(`update customer_sessions set created_at = now() - interval '2 days', expires_at = now() - interval '1 second' where token_hash = $1`, [stored[0].token_hash])
    const expired = await refreshReq(api(), s.tokens.refreshToken)
    assert.equal(expired.status, 401)
    assert.deepEqual(expired.body, unknown.body)
  })

  test('logout revokes the login: access token and refresh token stop working; logout is idempotent and oracle-free', async () => {
    const s = await signUp(api())
    assert.equal((await logoutReq(api(), s.tokens.refreshToken)).status, 200)
    assert.equal((await api().get('/api/me').set(s.auth)).status, 401)
    assert.equal((await refreshReq(api(), s.tokens.refreshToken)).status, 401)
    assert.equal((await logoutReq(api(), s.tokens.refreshToken)).status, 200)
    assert.equal((await logoutReq(api(), 'y'.repeat(64))).status, 200)
    assert.equal((await logoutReq(api(), null)).status, 401, 'without a refresh token a valid access token is required')
  })

  test('logout with the access token alone, and logout all devices', async () => {
    const s = await signUp(api())
    const second = await loginReq(api(), s.who)
    assert.equal((await logoutReq(api(), null, {}, s.auth)).status, 200)
    assert.equal((await api().get('/api/me').set(s.auth)).status, 401)
    assert.equal((await api().get('/api/me').set(bearer(second.body.accessToken))).status, 200, 'the other device is still signed in')
    assert.equal((await logoutReq(api(), null, { all: true }, bearer(second.body.accessToken))).status, 200)
    assert.equal((await refreshReq(api(), refreshCookieOf(second))).status, 401)
  })

  test('customer and admin tokens are not interchangeable (distinct secret + audience)', async () => {
    const s = await signUp(api())
    assert.equal((await api().get('/api/me').set(bearer(adminTok))).status, 401)
    assert.equal((await api().get('/api/admin/orders').set(s.auth)).status, 401)
    assert.equal((await api().get('/api/admin/customers').set(s.auth)).status, 401)
    assert.equal((await api().get('/api/admin/auth/me').set(s.auth)).status, 401)
    // forged: customer claims signed with the ADMIN secret; admin-style claims signed with the CUSTOMER secret; no audience
    const sub = s.customer.id
    const fam = (await q(`select family_id from customer_sessions where customer_id = $1`, [sub])).rows[0].family_id
    const forgedA = jwt.sign({ typ: 'customer-access', fam }, config.jwt.secret, { algorithm: 'HS256', audience: 'videm-customer', issuer: 'videms-gallery-api', subject: sub, expiresIn: 60 })
    const forgedB = jwt.sign({ typ: 'customer-access', fam }, config.customer.jwtSecret, { algorithm: 'HS256', subject: sub, expiresIn: 60 })
    const forgedC = jwt.sign({ sub: (await q(`select id from admin_users limit 1`)).rows[0].id, role: 'owner', pwd: 'x' }, config.customer.jwtSecret, { algorithm: 'HS256', expiresIn: 60 })
    for (const f of [forgedA, forgedB, forgedC]) assert.equal((await api().get('/api/me').set(bearer(f))).status, 401)
    assert.equal((await api().get('/api/admin/orders').set(bearer(forgedA))).status, 401)
    const none = jwt.sign({ typ: 'customer-access', fam }, '', { algorithm: 'none' })
    assert.equal((await api().get('/api/me').set(bearer(none))).status, 401)
    assert.equal((await api().get('/api/me')).status, 401)
  })

  test('an expired access token answers TOKEN_EXPIRED so the storefront can refresh and retry', async () => {
    const s = await signUp(api())
    const fam = (await q(`select family_id from customer_sessions where customer_id = $1`, [s.customer.id])).rows[0].family_id
    const old = jwt.sign({ typ: 'customer-access', fam }, config.customer.jwtSecret, { algorithm: 'HS256', audience: 'videm-customer', issuer: 'videms-gallery-api', subject: s.customer.id, expiresIn: -10 })
    const r = await api().get('/api/me').set(bearer(old))
    assert.equal(r.status, 401)
    assert.equal(r.body.error.code, 'TOKEN_EXPIRED')
  })
})

describe('phone OTP', () => {
  test('OTP login: the code is never in the response, is stored hashed, works once, and signs up an unknown number', async () => {
    const phone = '9822200001'
    const r = await api().post('/api/auth/otp/request').send({ phone })
    assert.equal(r.status, 202)
    const code = fake.lastCode(phone)
    assert.match(code, /^\d{6}$/)
    assert.ok(!JSON.stringify(r.body).includes(code))
    const stored = (await q(`select code_hash from customer_otp_challenges where phone = $1 order by created_at desc limit 1`, [phone])).rows[0].code_hash
    assert.match(stored, /^[0-9a-f]{64}$/)
    const v = await api().post('/api/auth/otp/verify').send({ phone, code, name: 'Otp Person' })
    assert.equal(v.status, 200)
    assert.equal(v.body.isNewAccount, true)
    assert.equal(v.body.customer.name, 'Otp Person')
    assert.deepEqual(v.body.customer.login.phone, { number: phone, verified: true })
    assert.equal((await api().get('/api/me').set(bearer(v.body.accessToken))).status, 200)
    // a code works once
    const again = await api().post('/api/auth/otp/verify').send({ phone, code })
    assert.equal(again.status, 400)
    assert.equal(again.body.error.code, 'OTP_INVALID')
    // second login by phone = same customer, not a new account
    await api().post('/api/auth/otp/request').send({ phone })
    const v2 = await api().post('/api/auth/otp/verify').send({ phone, code: fake.lastCode(phone) })
    assert.equal(v2.status, 200)
    assert.equal(v2.body.isNewAccount, false)
    assert.equal(v2.body.customer.id, v.body.customer.id)
  })

  test('wrong codes: attempt limit kills the challenge (even the right code afterwards); expired codes fail; all with one generic error', async () => {
    const phone = '9822200002'
    await api().post('/api/auth/otp/request').send({ phone })
    const code = fake.lastCode(phone)
    const wrong = code === '000000' ? '111111' : '000000'
    const first = await api().post('/api/auth/otp/verify').send({ phone, code: wrong })
    assert.equal(first.status, 400)
    for (let i = 0; i < 4; i++) assert.equal((await api().post('/api/auth/otp/verify').send({ phone, code: wrong })).status, 400)
    const dead = await api().post('/api/auth/otp/verify').send({ phone, code })
    assert.equal(dead.status, 400, 'five wrong guesses burn the code')
    assert.deepEqual(dead.body, first.body)
    // expiry
    await api().post('/api/auth/otp/request').send({ phone })
    const c2 = fake.lastCode(phone)
    await q(`update customer_otp_challenges set expires_at = now() - interval '1 second', created_at = now() - interval '6 minutes' where phone = $1 and consumed_at is null`, [phone])
    const expired = await api().post('/api/auth/otp/verify').send({ phone, code: c2 })
    assert.equal(expired.status, 400)
    assert.deepEqual(expired.body, first.body)
    // a new request invalidates the previous code
    await api().post('/api/auth/otp/request').send({ phone })
    const c3 = fake.lastCode(phone)
    await api().post('/api/auth/otp/request').send({ phone })
    const c4 = fake.lastCode(phone)
    if (c3 !== c4) assert.equal((await api().post('/api/auth/otp/verify').send({ phone, code: c3 })).status, 400, 'only the newest code is valid')
    assert.equal((await api().post('/api/auth/otp/verify').send({ phone, code: c4 })).status, 200)
  })

  test('OTP validation: malformed phone / code are 400, a code for another number does not work', async () => {
    assert.equal((await api().post('/api/auth/otp/request').send({ phone: '123' })).status, 400)
    assert.equal((await api().post('/api/auth/otp/verify').send({ phone: '9822200003', code: '12ab56' })).status, 400)
    await api().post('/api/auth/otp/request').send({ phone: '9822200003' })
    const code = fake.lastCode('9822200003')
    assert.equal((await api().post('/api/auth/otp/verify').send({ phone: '9822200004', code })).status, 400)
  })

  test('verify_phone needs a signed-in customer and a number that is not another account\'s verified number', async () => {
    const a = await signUp(api())
    const b = await signUp(api())
    assert.equal((await api().post('/api/auth/otp/request').send({ phone: '9822200005', purpose: 'verify_phone' })).status, 401)
    await api().post('/api/auth/otp/request').set(a.auth).send({ phone: '9822200005', purpose: 'verify_phone' })
    // another customer cannot use the code that was sent for a
    assert.equal((await api().post('/api/auth/otp/verify').set(b.auth).send({ phone: '9822200005', purpose: 'verify_phone', code: fake.lastCode('9822200005') })).status, 400)
    const ok = await api().post('/api/auth/otp/verify').set(a.auth).send({ phone: '9822200005', purpose: 'verify_phone', code: fake.lastCode('9822200005') })
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, { verified: true, phone: '9822200005' })
    assert.equal((await api().get('/api/me').set(a.auth)).body.login.phone.verified, true)
    // b now tries the same number
    await api().post('/api/auth/otp/request').set(b.auth).send({ phone: '9822200005', purpose: 'verify_phone' })
    const taken = await api().post('/api/auth/otp/verify').set(b.auth).send({ phone: '9822200005', purpose: 'verify_phone', code: fake.lastCode('9822200005') })
    assert.equal(taken.status, 409)
    assert.equal(taken.body.error.code, 'PHONE_IN_USE')
  })

  test('providers that are not configured answer 501 NOT_CONFIGURED (default senders, no Twilio / mailer in tests)', async () => {
    const { resetSenders } = await import('../src/services/senders.js')
    resetSenders()
    try {
      const o = await api().post('/api/auth/otp/request').send({ phone: '9822200006' })
      assert.equal(o.status, 501)
      assert.equal(o.body.error.code, 'NOT_CONFIGURED')
      const f = await api().post('/api/auth/password/forgot').send({ email: 'someone@example.com' })
      assert.equal(f.status, 501)
      assert.equal(f.body.error.code, 'NOT_CONFIGURED')
      assert.equal((await q(`select count(*)::int n from customer_otp_challenges where phone = '9822200006'`)).rows[0].n, 0)
    } finally {
      fake = await installFakeSenders()
    }
  })

  test('a failing sender burns the challenge and reports the failure without leaking the code', async () => {
    const { setSenders } = await import('../src/services/senders.js')
    setSenders({ otp: { configured: () => true, send: async () => { throw new Error('provider down: code 123456') } } })
    try {
      const r = await api().post('/api/auth/otp/request').send({ phone: '9822200007' })
      assert.equal(r.status, 500)
      assert.ok(!JSON.stringify(r.body).includes('123456'))
      assert.equal((await q(`select count(*)::int n from customer_otp_challenges where phone = '9822200007' and consumed_at is null`)).rows[0].n, 0)
    } finally {
      fake = await installFakeSenders()
    }
  })
})

describe('password reset and change', () => {
  const resetReq = (email, code, newPassword) => api().post('/api/auth/password/reset').send({ email, code, newPassword })

  test('forgot is enumeration-safe; the code is single use, expiring, keyed-hashed; reset revokes sessions and verifies the e-mail', async () => {
    const s = await signUp(api())
    const known = await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    const unknown = await api().post('/api/auth/password/forgot').send({ email: 'ghost@example.com' })
    assert.equal(known.status, 202)
    assert.equal(unknown.status, 202)
    assert.deepEqual(known.body, unknown.body)
    assert.equal(fake.resets.filter((r) => r.email === 'ghost@example.com').length, 0)
    const code = fake.lastResetCode(s.who.email)
    assert.match(code, /^\d{6}$/)
    assert.ok(!JSON.stringify(known.body).includes(code))
    assert.match((await q(`select token_hash from customer_password_resets r join customers c on c.id = r.customer_id where c.email = $1`, [s.who.email])).rows[0].token_hash, /^[0-9a-f]{64}$/)

    const weak = await resetReq(s.who.email, code, 'short')
    assert.equal(weak.status, 400, 'a weak password is refused...')
    assert.equal((await q(`select attempts from customer_password_resets where customer_id = $1 and used_at is null`, [s.customer.id])).rows[0].attempts, 0, '...without burning a guess')
    const ok = await resetReq(s.who.email, code, NEW_PASSWORD)
    assert.equal(ok.status, 200)
    assert.equal((await resetReq(s.who.email, code, PASSWORD)).status, 400, 'single use')
    assert.equal((await api().get('/api/me').set(s.auth)).status, 401, 'existing sessions were revoked')
    assert.equal((await loginReq(api(), s.who)).status, 401)
    assert.equal((await loginReq(api(), { ...s.who, password: NEW_PASSWORD })).status, 200)
    assert.equal((await q(`select verified_at is not null v from customer_identities where identifier = $1`, [s.who.email])).rows[0].v, true)
    const bad = await resetReq('ghost@example.com', '123456', NEW_PASSWORD)
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'INVALID_RESET_CODE')
    assert.equal((await api().post('/api/auth/password/reset').send({ email: s.who.email, code: 'abc', newPassword: NEW_PASSWORD })).status, 400, 'malformed code')
  })

  test('a code only works together with its own e-mail, dies after the max wrong guesses (even the right one then), and a fresh request starts clean', async () => {
    const s = await signUp(api())
    const other = await signUp(api())
    await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    const code = fake.lastResetCode(s.who.email)
    assert.equal((await resetReq(other.who.email, code, NEW_PASSWORD)).status, 400, 'bound to the address it was sent to')
    const wrong = code === '000000' ? '000001' : '000000'
    for (let i = 0; i < 5; i += 1) assert.equal((await resetReq(s.who.email, wrong, NEW_PASSWORD)).status, 400)
    assert.equal((await resetReq(s.who.email, code, NEW_PASSWORD)).status, 400, 'locked out: the right code no longer helps')
    assert.equal((await loginReq(api(), s.who)).status, 200, 'password unchanged')
    await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    const fresh = fake.lastResetCode(s.who.email)
    assert.equal((await resetReq(s.who.email, fresh, NEW_PASSWORD)).status, 200)
  })

  test('reset codes expire; a newer request supersedes the older code', async () => {
    const s = await signUp(api())
    await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    const old = fake.lastResetCode(s.who.email)
    await api().post('/api/auth/password/forgot').send({ email: s.who.email })
    const fresh = fake.lastResetCode(s.who.email)
    assert.notEqual(old, fresh)
    assert.equal((await resetReq(s.who.email, old, NEW_PASSWORD)).status, 400)
    await q(`update customer_password_resets set expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' where used_at is null and customer_id = $1`, [s.customer.id])
    assert.equal((await resetReq(s.who.email, fresh, NEW_PASSWORD)).status, 400)
  })

  test('change password: needs the current password, enforces the policy, signs other devices out and returns fresh tokens', async () => {
    const s = await signUp(api())
    const other = await loginReq(api(), s.who)
    assert.equal((await api().post('/api/me/password').set(s.auth).send({ currentPassword: 'Wrong-Password-1!', newPassword: NEW_PASSWORD })).status, 401)
    assert.equal((await api().post('/api/me/password').set(s.auth).send({ currentPassword: PASSWORD, newPassword: 'short' })).status, 400)
    assert.equal((await api().post('/api/me/password').set(s.auth).send({ currentPassword: PASSWORD, newPassword: PASSWORD })).status, 400)
    const r = await api().post('/api/me/password').set(s.auth).send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
    assert.equal(r.status, 200)
    assert.equal((await api().get('/api/me').set(s.auth)).status, 401)
    assert.equal((await api().get('/api/me').set(bearer(other.body.accessToken))).status, 401)
    assert.equal((await api().get('/api/me').set(bearer(r.body.accessToken))).status, 200)
    assert.equal((await loginReq(api(), { ...s.who, password: NEW_PASSWORD })).status, 200)
  })
})

describe('profile and consent', () => {
  test('GET / PATCH /me: name, contact phone and consent can change; e-mail and credentials cannot; consent changes are timestamped', async () => {
    const s = await signUp(api())
    const me = await api().get('/api/me').set(s.auth)
    assert.equal(me.status, 200)
    // the sign-up form states both consents, so both are timestamped from the start (the helper sends none: defaults, no timestamps)
    assert.deepEqual(me.body.consent, { whatsappOptIn: true, whatsappOptInAt: null, marketingOptIn: false, marketingOptInAt: null })
    const p = await api().patch('/api/me').set(s.auth).send({ name: 'New Name', phone: '9811122233', marketingOptIn: true, whatsappOptIn: false, email: 'hacker@example.com', status: 'guest' })
    assert.equal(p.status, 200)
    assert.equal(p.body.name, 'New Name')
    assert.equal(p.body.phone, '9811122233')
    assert.equal(p.body.email, s.who.email, 'e-mail is a credential: not editable here')
    assert.equal(p.body.status, 'active')
    assert.equal(p.body.consent.marketingOptIn, true)
    assert.equal(p.body.consent.whatsappOptIn, false)
    assert.ok(p.body.consent.marketingOptInAt && p.body.consent.whatsappOptInAt)
    assert.equal((await api().patch('/api/me').set(s.auth).send({})).status, 400)
    assert.equal((await api().patch('/api/me').set(s.auth).send({ phone: '123' })).status, 400)
  })

  test('a customer who turned WhatsApp off gets no order notification, the status change still works', async () => {
    const s = await signUp(api())
    await api().patch('/api/me').set(s.auth).send({ whatsappOptIn: false })
    await api().post('/api/me/addresses').set(s.auth).send(address())
    const o = await place({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, s.auth)
    assert.equal(o.status, 201)
    const st = await api().patch(`/api/admin/orders/${o.body.orderNo}/status`).set(bearer(adminTok)).send({ status: 'confirmed' })
    assert.equal(st.status, 200)
    assert.equal((await q(`select count(*)::int n from notifications n join orders o on o.id = n.order_id where o.order_no = $1`, [o.body.orderNo])).rows[0].n, 0)
  })
})

describe('addresses', () => {
  test('optional map pins validate, persist, and are snapshotted for customer and admin delivery views', async () => {
    const s = await signUp(api())
    const location = { latitude: 17.385, longitude: 78.4867 }
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ location: { latitude: 17.385 } }))).status, 400)
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ location: { latitude: 91, longitude: 78.4867 } }))).status, 400)

    const saved = await api().post('/api/me/addresses').set(s.auth).send(address({ location }))
    assert.equal(saved.status, 201)
    assert.deepEqual(saved.body.location, location)

    const placed = await place({ addressId: saved.body.id, items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, s.auth)
    assert.equal(placed.status, 201)
    const row = (await q(`select delivery_latitude, delivery_longitude from orders where order_no = $1`, [placed.body.orderNo])).rows[0]
    assert.deepEqual([Number(row.delivery_latitude), Number(row.delivery_longitude)], [location.latitude, location.longitude])

    const customerOrder = await api().get(`/api/me/orders/${placed.body.orderNo}`).set(s.auth)
    assert.deepEqual(customerOrder.body.address.location, location)
    const adminOrder = await api().get(`/api/admin/orders/${placed.body.orderNo}`).set(bearer(adminTok))
    assert.deepEqual(adminOrder.body.address.location, location)

    const moved = { latitude: 17.4, longitude: 78.5 }
    const updated = await api().patch(`/api/me/addresses/${saved.body.id}`).set(s.auth).send({ location: moved })
    assert.deepEqual(updated.body.location, moved)
    const snapshot = await api().get(`/api/me/orders/${placed.body.orderNo}`).set(s.auth)
    assert.deepEqual(snapshot.body.address.location, location, 'an order keeps the pin selected when it was placed')
  })

  test('first address becomes the default; making another default moves the flag; exactly one default at all times', async () => {
    const s = await signUp(api())
    const a = await api().post('/api/me/addresses').set(s.auth).send(address())
    assert.equal(a.status, 201)
    assert.equal(a.body.isDefault, true)
    const b = await api().post('/api/me/addresses').set(s.auth).send(address({ label: 'Work', line1: '5 Ring Road, Tower B', pincode: '500081' }))
    assert.equal(b.body.isDefault, false)
    const c = await api().post('/api/me/addresses').set(s.auth).send(address({ label: 'Farm', isDefault: true, pincode: '500032' }))
    assert.equal(c.body.isDefault, true)
    let list = (await api().get('/api/me/addresses').set(s.auth)).body.items
    assert.deepEqual(list.map((x) => [x.label, x.isDefault]), [['Farm', true], ['Home', false], ['Work', false]])
    const patched = await api().patch(`/api/me/addresses/${b.body.id}`).set(s.auth).send({ isDefault: true, city: 'Secunderabad' })
    assert.equal(patched.status, 200)
    assert.equal(patched.body.city, 'Secunderabad')
    list = (await api().get('/api/me/addresses').set(s.auth)).body.items
    assert.equal(list.filter((x) => x.isDefault).length, 1)
    assert.equal(list.find((x) => x.isDefault).label, 'Work')
    assert.equal((await api().patch(`/api/me/addresses/${b.body.id}`).set(s.auth).send({ isDefault: false })).status, 422, 'cannot leave the account without a default')
    // deleting the default promotes another
    assert.equal((await api().delete(`/api/me/addresses/${b.body.id}`).set(s.auth)).status, 204)
    list = (await api().get('/api/me/addresses').set(s.auth)).body.items
    assert.equal(list.length, 2)
    assert.equal(list.filter((x) => x.isDefault).length, 1)
  })

  test('validation: pincode, state, label uniqueness (case-insensitive), the 10-address cap', async () => {
    const s = await signUp(api())
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ pincode: '012345' }))).status, 400)
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ state: 'Atlantis' }))).status, 400)
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ line1: 'x' }))).status, 400)
    assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address())).status, 201)
    const dup = await api().post('/api/me/addresses').set(s.auth).send(address({ label: 'HOME' }))
    assert.equal(dup.status, 409)
    assert.equal(dup.body.error.code, 'ADDRESS_LABEL_EXISTS')
    for (let i = 2; i <= 10; i++) assert.equal((await api().post('/api/me/addresses').set(s.auth).send(address({ label: `Place ${i}` }))).status, 201)
    const over = await api().post('/api/me/addresses').set(s.auth).send(address({ label: 'One too many' }))
    assert.equal(over.status, 422)
    assert.equal(over.body.error.code, 'ADDRESS_LIMIT')
  })

  test('forged ids: another customer\'s address can be neither read, changed, deleted nor used for an order', async () => {
    const a = await signUp(api())
    const b = await signUp(api())
    const mine = (await api().post('/api/me/addresses').set(a.auth).send(address())).body
    assert.equal((await api().get('/api/me/addresses').set(b.auth)).body.items.length, 0)
    assert.equal((await api().patch(`/api/me/addresses/${mine.id}`).set(b.auth).send({ city: 'Hacked' })).status, 404)
    assert.equal((await api().delete(`/api/me/addresses/${mine.id}`).set(b.auth)).status, 404)
    assert.equal((await api().patch('/api/me/addresses/not-a-uuid').set(b.auth).send({ city: 'Hacked' })).status, 400)
    const o = await place({ addressId: mine.id, items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, b.auth)
    assert.equal(o.status, 422)
    assert.equal(o.body.error.code, 'ADDRESS_REQUIRED')
    assert.equal((await q(`select city from customer_addresses where id = $1`, [mine.id])).rows[0].city, 'Hyderabad')
  })
})

describe('wishlist', () => {
  test('PUT / DELETE are idempotent, products are validated, GET returns storefront-ready products', async () => {
    const s = await signUp(api())
    const put = await api().put(`/api/me/wishlist/${P['aria-3-seater-sofa']}`).set(s.auth)
    assert.equal(put.status, 200)
    assert.deepEqual([put.body.wishlisted, put.body.added, put.body.count], [true, true, 1])
    const again = await api().put(`/api/me/wishlist/${P['aria-3-seater-sofa']}`).set(s.auth)
    assert.deepEqual([again.body.added, again.body.count], [false, 1])
    assert.equal((await api().put('/api/me/wishlist/00000000-0000-4000-8000-000000000000').set(s.auth)).status, 404)
    assert.equal((await api().put('/api/me/wishlist/nope').set(s.auth)).status, 400)
    await api().put(`/api/me/wishlist/${P['halo-floor-lamp']}`).set(s.auth)
    const list = await api().get('/api/me/wishlist').set(s.auth)
    assert.equal(list.body.count, 2)
    assert.deepEqual(list.body.ids, [P['halo-floor-lamp'], P['aria-3-seater-sofa']], 'newest first')
    assert.equal(list.body.items[0].product.slug, 'halo-floor-lamp')
    assert.equal(typeof list.body.items[0].product.price, 'number')
    const del = await api().delete(`/api/me/wishlist/${P['halo-floor-lamp']}`).set(s.auth)
    assert.deepEqual([del.body.wishlisted, del.body.removed, del.body.count], [false, true, 1])
    assert.equal((await api().delete(`/api/me/wishlist/${P['halo-floor-lamp']}`).set(s.auth)).body.removed, false)
  })

  test('merge: local ids are added once; unknown, archived and duplicate ids are ignored; another customer is untouched', async () => {
    const a = await signUp(api())
    const b = await signUp(api())
    await api().put(`/api/me/wishlist/${P['luna-coffee-table']}`).set(a.auth)
    const ghost = '00000000-0000-4000-8000-000000000001'
    const m = await api().post('/api/me/wishlist/merge').set(a.auth).send({ productIds: [P['luna-coffee-table'], P['aria-3-seater-sofa'], P['aria-3-seater-sofa'], ghost] })
    assert.equal(m.status, 200)
    assert.deepEqual([m.body.added, m.body.alreadySaved, m.body.ignored, m.body.count], [1, 1, 1, 2])
    assert.equal(m.body.ids.length, 2)
    assert.equal((await api().post('/api/me/wishlist/merge').set(a.auth).send({ productIds: ['x'] })).status, 400)
    assert.equal((await api().get('/api/me/wishlist').set(b.auth)).body.count, 0)
    // archived products disappear from the list but keep their row
    await q(`update products set status = 'archived' where id = $1`, [P['luna-coffee-table']])
    try {
      const after = await api().get('/api/me/wishlist').set(a.auth)
      assert.deepEqual([after.body.count, after.body.savedCount], [1, 2])
    } finally {
      await q(`update products set status = 'active' where id = $1`, [P['luna-coffee-table']])
    }
  })

  test('wishlist needs a customer token', async () => {
    assert.equal((await api().get('/api/me/wishlist')).status, 401)
    assert.equal((await api().put(`/api/me/wishlist/${P['aria-3-seater-sofa']}`)).status, 401)
    assert.equal((await api().put(`/api/me/wishlist/${P['aria-3-seater-sofa']}`).set(bearer(adminTok))).status, 401)
  })
})

describe('orders of an account', () => {
  test('logged-in checkout links the order, prefills from the profile + default address, and keeps guests working', async () => {
    const s = await signUp(api())
    const noAddr = await place({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, s.auth)
    assert.equal(noAddr.status, 422)
    assert.equal(noAddr.body.error.code, 'ADDRESS_REQUIRED')
    await api().post('/api/me/addresses').set(s.auth).send(address({ name: 'Receiver Name', phone: '9811100001' }))
    const o = await place({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }], notes: 'ring twice' }, s.auth)
    assert.equal(o.status, 201)
    const row = (await q(`select o.customer_id, o.customer_name, o.phone, o.email, o.address_line1, o.pincode from orders o where o.order_no = $1`, [o.body.orderNo])).rows[0]
    assert.equal(row.customer_id, s.customer.id)
    assert.deepEqual([row.customer_name, row.phone, row.email, row.pincode], ['Receiver Name', '9811100001', s.who.email, '500001'])
    // guest with the same phone number is unaffected and creates its own guest row
    const g = await place({ ...customer({ customer: { phone: s.who.phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(g.status, 201)
    const gr = (await q(`select o.customer_id from orders o where o.order_no = $1`, [g.body.orderNo])).rows[0]
    assert.notEqual(gr.customer_id, s.customer.id)
    assert.equal((await q(`select account_status from customers where id = $1`, [gr.customer_id])).rows[0].account_status, 'guest')
    // guests must still send customer + address
    const bad = await place({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR')
    // an invalid token never silently becomes a guest order
    assert.equal((await place({ ...customer(), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, bearer('garbage'))).status, 401)
  })

  test('/me/orders lists only my orders (paged, filterable); /me/orders/:no is 404 for anyone else\'s order', async () => {
    const a = await signUp(api())
    const b = await signUp(api())
    for (const s of [a, b]) await api().post('/api/me/addresses').set(s.auth).send(address())
    const mk = async (s) => (await place({ items: [{ type: 'product', productId: P['torcello-dining-chair'], qty: 2 }] }, s.auth)).body.orderNo
    const [a1, a2] = [await mk(a), await mk(a)]
    const b1 = await mk(b)
    const la = await api().get('/api/me/orders').set(a.auth)
    assert.equal(la.body.total, 2)
    assert.deepEqual(la.body.items.map((o) => o.orderNo).sort(), [a1, a2].sort())
    assert.equal(la.body.items[0].itemCount, 2)
    assert.equal(la.body.items[0].items[0].qty, 2)
    assert.equal((await api().get('/api/me/orders?limit=1&page=2').set(a.auth)).body.items.length, 1)
    assert.equal((await api().get('/api/me/orders?status=delivered').set(a.auth)).body.total, 0)
    assert.equal((await api().get('/api/me/orders?status=bogus').set(a.auth)).status, 400)
    const one = await api().get(`/api/me/orders/${a1}`).set(a.auth)
    assert.equal(one.status, 200)
    assert.equal(one.body.orderNo, a1)
    assert.equal(one.body.items[0].qty, 2)
    assert.equal((await api().get(`/api/me/orders/${b1}`).set(a.auth)).status, 404)
    assert.equal((await api().get('/api/me/orders/VG-20250101-ZZZZ').set(a.auth)).status, 404)
    assert.equal((await api().get('/api/me/orders/not-an-order').set(a.auth)).status, 400)
    assert.equal((await api().get(`/api/me/orders/${a1}`)).status, 401)
  })

  test('claim: unverified accounts are refused; after phone verification only GUEST orders of that number move, never another account\'s', async () => {
    const phone = '9833300001'
    const guestOrder = await place({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(guestOrder.status, 201)
    const other = await signUp(api(), { phone: '9833300002' })
    await api().post('/api/me/addresses').set(other.auth).send(address())
    const theirs = (await place({ ...customer({ customer: { phone } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }))
    await q(`update orders set customer_id = $1 where order_no = $2`, [other.customer.id, theirs.body.orderNo]) // belongs to another registered account
    const me = await signUp(api(), { phone })
    // the e-mail is verified at sign-up, but it is not the e-mail on that order and the profile phone is unverified: nothing moves
    const early = await api().post('/api/me/orders/claim').set(me.auth).send({})
    assert.equal(early.status, 200)
    assert.deepEqual(early.body, { claimed: 0, orderNos: [] })
    assert.equal((await api().get('/api/me/orders').set(me.auth)).body.total, 0, 'the profile phone alone proves nothing')
    await api().post('/api/auth/otp/request').set(me.auth).send({ phone, purpose: 'verify_phone' })
    assert.equal((await api().post('/api/auth/otp/verify').set(me.auth).send({ phone, purpose: 'verify_phone', code: fake.lastCode(phone) })).status, 200)
    const c = await api().post('/api/me/orders/claim').set(me.auth).send({})
    assert.equal(c.status, 200)
    assert.deepEqual(c.body, { claimed: 1, orderNos: [guestOrder.body.orderNo] })
    assert.equal((await api().get(`/api/me/orders/${guestOrder.body.orderNo}`).set(me.auth)).status, 200)
    assert.equal((await api().get(`/api/me/orders/${theirs.body.orderNo}`).set(me.auth)).status, 404)
    assert.equal((await q(`select customer_id from orders where order_no = $1`, [theirs.body.orderNo])).rows[0].customer_id, other.customer.id)
    assert.deepEqual((await api().post('/api/me/orders/claim').set(me.auth).send({})).body, { claimed: 0, orderNos: [] }, 'idempotent')
  })

  test('first-order-only coupons are evaluated per customer: the account counts even when another phone is typed at checkout', async () => {
    const s = await signUp(api())
    await api().post('/api/me/addresses').set(s.auth).send(address({ phone: '9844400001' }))
    const items = [{ type: 'product', productId: P['aria-3-seater-sofa'], qty: 1 }]
    const q1 = await api().post('/api/cart/quote').set(s.auth).send({ items, couponCode: 'FIRST5' })
    assert.equal(q1.body.coupon.applied, true)
    assert.equal(q1.body.coupon.requiresPhoneCheck, false, 'a signed-in customer is already identified')
    const first = await place({ items, couponCode: 'FIRST5' }, s.auth)
    assert.equal(first.status, 201, JSON.stringify(first.body))
    assert.equal(first.body.totals.coupon, 'FIRST5')
    const red = (await q(`select r.customer_id from coupon_redemptions r join orders o on o.id = r.order_id where o.order_no = $1`, [first.body.orderNo])).rows[0]
    assert.equal(red.customer_id, s.customer.id)
    const again = await api().post('/api/cart/quote').set(s.auth).send({ items, couponCode: 'FIRST5', phone: '9000099999' })
    assert.equal(again.body.coupon.applied, false)
    assert.equal(again.body.coupon.reason, 'first_order_only')
    const second = await place({ items, couponCode: 'FIRST5', customer: { name: 'Other Phone', phone: '9000099999' } }, s.auth)
    assert.equal(second.status, 422)
    assert.equal(second.body.error.code, 'COUPON_INVALID')
    // a stale / foreign token on the quote endpoint is a 401, never a silent guest
    assert.equal((await api().post('/api/cart/quote').set(bearer(adminTok)).send({ items })).status, 401)
  })
})

describe('cart follows the customer', () => {
  test('PUT /cart/sync with a Bearer links the cart; GET /me/cart returns it for another device; guests are unaffected', async () => {
    const s = await signUp(api())
    const items = [{ type: 'product', productId: P['luna-coffee-table'], qty: 2 }]
    assert.equal((await api().put('/api/cart/sync').set(s.auth).send({ visitorId: 'device-a-visitor-1', items })).status, 200)
    const mine = await api().get('/api/me/cart').set(s.auth)
    assert.equal(mine.body.itemCount, 2)
    assert.equal(mine.body.items[0].productId, P['luna-coffee-table'])
    assert.equal(mine.body.subtotal, 23600)
    assert.equal((await api().put('/api/cart/sync').send({ visitorId: 'guest-visitor-0001', items })).status, 200)
    assert.equal((await q(`select customer_id from carts where visitor_id = 'guest-visitor-0001'`)).rows[0].customer_id, null)
    const other = await signUp(api())
    assert.equal((await api().get('/api/me/cart').set(other.auth)).body.itemCount, 0)
  })
})

describe('admin: customers', () => {
  test('list (search, type filter, paging) and detail expose profile, addresses, orders, wishlist size and consent, never credentials', async () => {
    const s = await signUp(api(), { name: 'Searchable Sam' })
    await api().post('/api/me/addresses').set(s.auth).send(address())
    await api().put(`/api/me/wishlist/${P['aria-3-seater-sofa']}`).set(s.auth)
    await place({ items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] }, s.auth)
    const list = await api().get('/api/admin/customers?q=Searchable').set(bearer(staffTok))
    assert.equal(list.status, 200)
    assert.equal(list.body.total, 1)
    const row = list.body.items[0]
    assert.deepEqual([row.name, row.status, row.registered, row.orders.live, row.addressCount, row.wishlistSize], ['Searchable Sam', 'active', true, 1, 1, 1])
    assert.equal(row.login.password, true)
    noSecrets(list.body)
    const d = await api().get(`/api/admin/customers/${row.id}`).set(bearer(staffTok))
    assert.equal(d.status, 200)
    assert.equal(d.body.addresses.length, 1)
    assert.equal(d.body.orderList.length, 1)
    assert.equal(d.body.identities[0].kind, 'email')
    assert.equal(d.body.activeSessions, 1)
    assert.ok(d.body.recentSecurityEvents.some((e) => e.event === 'login_success'))
    assert.equal(d.body.consent.whatsappOptIn, true)
    noSecrets(d.body)
    assert.ok(!JSON.stringify(d.body).includes(s.tokens.refreshToken))
    assert.equal((await api().get('/api/admin/customers?type=guest&limit=2').set(bearer(staffTok))).body.items.every((c) => !c.registered), true)
    assert.equal((await api().get('/api/admin/customers?page=1&limit=1&sort=value').set(bearer(staffTok))).body.items.length, 1)
    assert.equal((await api().get('/api/admin/customers/00000000-0000-4000-8000-000000000000').set(bearer(staffTok))).status, 404)
    assert.equal((await api().get('/api/admin/customers')).status, 401)
  })

  test('deactivate / reactivate: owner and admin only, audited, revokes sessions and blocks every login path', async () => {
    const s = await signUp(api())
    const url = `/api/admin/customers/${s.customer.id}`
    assert.equal((await api().patch(url).set(bearer(staffTok)).send({ active: false })).status, 403)
    const d = await api().patch(url).set(bearer(adminTok)).send({ active: false, reason: 'fraud review' })
    assert.equal(d.status, 200)
    assert.equal(d.body.status, 'deactivated')
    assert.equal((await api().get('/api/me').set(s.auth)).status, 401)
    assert.equal((await refreshReq(api(), s.tokens.refreshToken)).status, 401)
    const l = await loginReq(api(), s.who)
    assert.equal(l.status, 401)
    assert.equal(l.body.error.code, 'INVALID_CREDENTIALS', 'a deactivated account looks like a wrong password')
    const audit = (await q(`select action, diff from audit_log where entity = 'customer' and entity_id = $1 order by id`, [s.customer.id])).rows
    assert.deepEqual(audit.map((a) => a.action), ['customer.deactivate'])
    assert.equal(audit[0].diff.reason, 'fraud review')
    const re = await api().patch(url).set(bearer(adminTok)).send({ active: true })
    assert.equal(re.body.status, 'active')
    assert.equal((await loginReq(api(), s.who)).status, 200)
    assert.deepEqual((await q(`select action from audit_log where entity = 'customer' and entity_id = $1 order by id`, [s.customer.id])).rows.map((a) => a.action), ['customer.deactivate', 'customer.reactivate'])
    // guests have no account to deactivate
    const guestId = (await q(`select id from customers where account_status = 'guest' limit 1`)).rows[0]?.id
    if (guestId) assert.equal((await api().patch(`/api/admin/customers/${guestId}`).set(bearer(adminTok)).send({ active: false })).status, 409)
    assert.equal((await api().patch(url).set(bearer(adminTok)).send({})).status, 400)
  })
})

describe('storefront data the accounts work depends on', () => {
  test('SEO block and tag filter are served', async () => {
    const p = await api().get('/api/products/aria-3-seater-sofa')
    assert.equal(typeof p.body.seo.title, 'string')
    assert.ok(p.body.seo.title.length > 0)
    const cats = await api().get('/api/categories')
    assert.ok(cats.body.items.every((c) => typeof c.seo.title === 'string'))
    const combos = await api().get('/api/combos')
    assert.ok(combos.body.items.every((c) => typeof c.seo.title === 'string'))
    const tagged = await api().get('/api/products?tag=new')
    assert.ok(tagged.body.items.length > 0)
    assert.ok(tagged.body.items.every((x) => x.tag.toLowerCase() === 'new'))
    const st = await api().get('/api/settings/public')
    assert.equal(st.status, 200)
    assert.equal(st.body.store.name, "Videm's Gallery")
    assert.equal(st.body.delivery.radiusKm, 200)
    assert.ok(st.body.delivery.zones.some((z) => z.type === 'within' && z.charge > 0 && z.freeAbove > 0))
  })
})

describe('no secrets in the security trail', () => {
  test('security events hold event names and counts only', async () => {
    const rows = (await q(`select event, detail from customer_security_events`)).rows
    assert.ok(rows.length > 10)
    const text = JSON.stringify(rows)
    assert.ok(!/\$2[aby]\$|password|token|"code"/i.test(text.replace(/password_reset|password_changed|"method":"password"/g, '')))
    for (const c of allCodes) assert.ok(!text.includes(`"${c}"`))
  })
})
