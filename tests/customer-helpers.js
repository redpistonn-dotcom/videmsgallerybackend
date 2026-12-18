// Helpers for the customer-account tests: fake OTP / reset senders (nothing leaves the process) and small API shortcuts.
import { bearer } from './helpers.js'

export const PASSWORD = 'Teak-Wood-2024!' // test-only value
export const NEW_PASSWORD = 'Sheesham-Bed-77#' // test-only value

export const allCodes = [] // every code any fake sender saw (lets a test prove none leaked into the database trail)

export const emailCodes = [] // sign-up codes the fake e-mail sender saw: { email, code }
export const emailNotices = [] // "you already have an account" e-mails: { email }
let failEmail = false
/** Makes the fake e-mail sender throw (provider down) until called with false. */
export const failEmailDelivery = (on = true) => { failEmail = on }
export const lastEmailCode = (email) => [...emailCodes].reverse().find((c) => c.email === email)?.code

/** Installs only the fake sign-up e-mail sender (signUp calls it, so tests that never set senders up still work). */
export async function installEmailSender() {
  const { setSenders } = await import('../src/services/senders.js')
  setSenders({
    emailOtp: {
      configured: () => true,
      send: async (m) => { if (failEmail) throw new Error(`provider down: code ${m.code}`); emailCodes.push({ email: m.email, code: m.code }); allCodes.push(m.code) },
      notice: async (m) => { emailNotices.push({ email: m.email }) },
    },
  })
}

/** Installs fake senders that record what would have been delivered. Codes and tokens exist only inside the test process. */
export async function installFakeSenders() {
  const { setSenders } = await import('../src/services/senders.js')
  const otps = []
  const resets = []
  setSenders({
    otp: { configured: () => true, send: async (m) => { otps.push(m); allCodes.push(m.code) } },
    passwordReset: { configured: () => true, send: async (m) => { resets.push(m) } },
  })
  await installEmailSender()
  return {
    otps,
    resets,
    lastCode: (phone) => [...otps].reverse().find((o) => o.phone === phone)?.code,
    lastResetCode: (email) => [...resets].reverse().find((r) => r.email === email)?.code,
  }
}

let n = 0
/** Unique, valid identities for a new test customer. */
export function newIdentity(prefix = 'cust') {
  n += 1
  return { name: `Test ${prefix} ${n}`, email: `${prefix}${n}@example.com`, phone: `98${String(70000000 + n).padStart(8, '0')}`, password: PASSWORD }
}

/** Refresh token from the response's vg_rt cookie (HttpOnly in a browser; tests read the Set-Cookie header). null if not set / cleared. */
export function refreshCookieOf(res) {
  const c = [].concat(res.headers['set-cookie'] || []).find((x) => x.startsWith('vg_rt='))
  const v = c ? c.slice('vg_rt='.length).split(';')[0] : ''
  return v || null
}
/** As the storefront calls /auth/refresh and /auth/logout: the cookie (when there is one) plus the X-VG-Client header. */
export const withCookie = (req, rt) => (rt ? req.set('Cookie', `vg_rt=${rt}`) : req).set('X-VG-Client', 'web')
export const refreshReq = (request, rt) => withCookie(request.post('/api/auth/refresh'), rt).send({})
export const logoutReq = (request, rt, body = {}, auth) => { const r = withCookie(request.post('/api/auth/logout'), rt); return (auth ? r.set(auth) : r).send(body) }

export const register = (request, who) => request.post('/api/auth/register').send(who)
export const verifyReq = (request, email, code) => request.post('/api/auth/register/verify').send({ email, code })
export const resendReq = (request, email) => request.post('/api/auth/register/resend').send({ email })
export const loginReq = (request, who) => request.post('/api/auth/login').send({ email: who.email, password: who.password })

/** Registers, enters the e-mailed code and is signed in; returns { who, tokens: {accessToken, refreshToken (from the cookie)}, customer, auth } where auth is an Authorization header object. */
export async function signUp(request, over = {}) {
  await installEmailSender()
  const who = { ...newIdentity(), ...over }
  const reg = await register(request, who)
  if (reg.status !== 202) throw new Error(`register failed: ${reg.status} ${JSON.stringify(reg.body)}`)
  const r = await verifyReq(request, who.email, lastEmailCode(who.email))
  if (r.status !== 201) throw new Error(`verify failed: ${r.status} ${JSON.stringify(r.body)}`)
  return { who, tokens: { accessToken: r.body.accessToken, refreshToken: refreshCookieOf(r) }, customer: r.body.customer, auth: bearer(r.body.accessToken) }
}

export const address = (over = {}) => ({
  label: 'Home', name: 'Asha Rao', phone: '9876543210', line1: '12 MG Road, Flat 4', city: 'Hyderabad', state: 'Telangana', pincode: '500001', ...over,
})
