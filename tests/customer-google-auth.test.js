import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, login, setup } from './helpers.js'
import { newIdentity, refreshCookieOf, signUp } from './customer-helpers.js'

process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com'

let t
let google
let credentials
const api = () => t.request
const q = (sql, params) => t.db.query(sql, params)
const googleLogin = (credential, extra = {}) => api().post('/api/auth/google').send({ credential, ...extra })

before(async () => {
  t = await setup()
  google = await import('../src/services/googleIdentity.js')
  credentials = new Map([
    ['new-google-credential-token', { sub: 'google-sub-new', email: 'new.google@example.com', email_verified: true, name: 'Google Customer' }],
    ['linked-google-credential-token', { sub: 'google-sub-linked', email: 'linked@example.com', email_verified: true, name: 'Linked Customer' }],
    ['unverified-google-credential-token', { sub: 'google-sub-unverified', email: 'unverified@example.com', email_verified: false }],
  ])
  google.setGoogleTokenVerifierForTests(async (credential, audience) => {
    assert.equal(audience, process.env.GOOGLE_CLIENT_ID)
    if (!credentials.has(credential)) throw new Error('invalid fake credential')
    return credentials.get(credential)
  })
})

after(async () => {
  google?.setGoogleTokenVerifierForTests(null)
  await t?.db.close()
})

describe('customer Google sign-in', () => {
  test('exposes only the public client ID and returns needsPhone before creating an account', async () => {
    const config = await api().get('/api/auth/google/config')
    assert.equal(config.status, 200)
    assert.deepEqual(config.body, { configured: true, clientId: process.env.GOOGLE_CLIENT_ID })
    assert.match(config.headers['content-security-policy'], /accounts\.google\.com\/gsi/)
    assert.equal(config.headers['cross-origin-opener-policy'], 'same-origin-allow-popups')

    const first = await googleLogin('new-google-credential-token')
    assert.equal(first.status, 200)
    assert.deepEqual(first.body, { needsPhone: true })
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, ['new.google@example.com'])).rows[0].n, 0)
  })

  test('creates a customer only after phone collection and then reuses the normal customer session', async () => {
    const response = await googleLogin('new-google-credential-token', { phone: '9876543210' })
    assert.equal(response.status, 200)
    assert.ok(response.body.accessToken)
    assert.ok(refreshCookieOf(response))
    assert.equal(response.body.customer.email, 'new.google@example.com')
    assert.deepEqual(response.body.customer.login, {
      password: false,
      email: { address: 'new.google@example.com', verified: true },
      phone: null,
      google: true,
    })
    assert.ok(!JSON.stringify(response.body).includes('google-sub-new'))

    const session = (await q(`select auth_method from customer_sessions where customer_id = $1`, [response.body.customer.id])).rows[0]
    assert.equal(session.auth_method, 'google')
    assert.equal((await api().get('/api/me').set(bearer(response.body.accessToken))).status, 200)

    const second = await googleLogin('new-google-credential-token')
    assert.equal(second.status, 200)
    assert.equal(second.body.customer.id, response.body.customer.id)
    assert.equal((await q(`select count(*)::int n from customer_google_identities where google_sub = $1`, ['google-sub-new'])).rows[0].n, 1)
  })

  test('links a verified Google email to an existing password account without removing password recovery/login', async () => {
    const who = newIdentity('google-link')
    credentials.set('linked-google-credential-token', {
      sub: 'google-sub-linked',
      email: who.email,
      email_verified: true,
      name: 'Linked Customer',
    })
    await signUp(api(), who) // e-mail code verified first, then the same address continues with Google

    const linked = await googleLogin('linked-google-credential-token')
    assert.equal(linked.status, 200)
    assert.equal(linked.body.customer.email, who.email)
    assert.equal(linked.body.customer.login.password, true)
    assert.equal(linked.body.customer.login.google, true)
    assert.equal(linked.body.customer.login.email.verified, true)
    assert.equal((await api().post('/api/auth/login').send({ email: who.email, password: who.password })).status, 200)

    const identity = (await q(`select customer_id, email from customer_google_identities where google_sub = $1`, ['google-sub-linked'])).rows[0]
    assert.equal(identity.customer_id, linked.body.customer.id)
    assert.equal(identity.email, who.email)

    const adminCredentials = await createAdmin(t.db, { role: 'owner' })
    const adminToken = await login(api(), adminCredentials)
    const detail = await api().get(`/api/admin/customers/${linked.body.customer.id}`).set(bearer(adminToken))
    assert.equal(detail.status, 200)
    assert.ok(detail.body.login.google)
    assert.ok(detail.body.identities.some((item) => item.kind === 'google' && item.identifier === who.email && item.verified))
  })

  test('rejects invalid and unverified Google credentials without creating accounts', async () => {
    const invalid = await googleLogin('not-a-valid-google-credential')
    assert.equal(invalid.status, 401)
    assert.equal(invalid.body.error.code, 'INVALID_GOOGLE_CREDENTIAL')

    const unverified = await googleLogin('unverified-google-credential-token', { phone: '9876543211' })
    assert.equal(unverified.status, 401)
    assert.equal(unverified.body.error.code, 'INVALID_GOOGLE_CREDENTIAL')
    assert.equal((await q(`select count(*)::int n from customers where email = $1`, ['unverified@example.com'])).rows[0].n, 0)
  })
})
