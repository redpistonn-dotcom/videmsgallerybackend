// /api/auth/*  Customer authentication (public). Admin login lives under /api/admin/auth and is unrelated.
//   register          name + e-mail + phone + password. E-mails a 6-digit code; always 202, whether or not the e-mail exists (no enumeration).
//   register/verify   e-mail + code -> creates the account (e-mail verified) and signs in, like /login. register/resend sends a new code.
//                     Afterwards the customer returns with Google (same e-mail links automatically) or the password.
//   login             e-mail + password -> short-lived access token (body) + rotating refresh token (HttpOnly cookie vg_rt)
//   refresh / logout  rotation with reuse detection / revocation; both read the cookie and need X-VG-Client: web (CSRF guard)
//   otp/request|verify  mobile OTP over WhatsApp: sign in (or sign up) by phone, or verify a number for a signed-in customer
//   password/forgot|reset  6-digit reset code by e-mail (SMTP; 501 NOT_CONFIGURED until SMTP_* is set), then e-mail + code + new password
import { Router } from 'express'
import { z } from 'zod'
import { clearRefreshCookie, csrfGuard, invalidRefresh, readRefreshCookie, sendSession } from '../../lib/authCookie.js'
import { AppError } from '../../lib/errors.js'
import { passwordProblems } from '../../lib/password.js'
import { phone, validate } from '../../lib/validate.js'
import { authenticateCustomer } from '../../middleware/customerAuth.js'
import { limiters } from '../../middleware/rateLimit.js'
import * as accounts from '../../services/accounts.js'
import { verifyGoogleCredential } from '../../services/googleIdentity.js'
import { config } from '../../config.js'

export const authRouter = Router()

const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Enter a valid e-mail address'))
const secret = z.string().min(1).max(200)

export const policyOrThrow = (password, ctx, path = 'password') => {
  const problems = passwordProblems(password, ctx)
  if (problems.length) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', problems.map((message) => ({ path, message })))
}

authRouter.post(
  '/register',
  limiters.customerAuth,
  validate({ body: z.object({
    name: z.string().trim().min(2).max(100),
    email,
    phone,
    password: z.string().max(200),
    whatsappOptIn: z.boolean().optional(),
    marketingOptIn: z.boolean().optional(),
  }) }),
  async (req, res) => {
    const b = req.body
    policyOrThrow(b.password, { email: b.email, phone: b.phone })
    const r = await accounts.startSignup(b, req.ip)
    res.status(202).json({ ok: true, ...r, message: 'We e-mailed you a 6-digit code. Enter it to finish creating your account.' })
  },
)

authRouter.post('/register/resend', limiters.customerAuth, validate({ body: z.object({ email }) }), async (req, res) => {
  const r = await accounts.resendSignupCode(req.body, req.ip)
  res.status(202).json({ ok: true, ...r })
})

// The code is the proof of the e-mail address: a right code creates the account and signs the person in (same response as /login).
authRouter.post(
  '/register/verify',
  limiters.customerAuth,
  validate({ body: z.object({ email, code: z.string().regex(/^\d{6}$/, 'The code has 6 digits') }) }),
  async (req, res) => {
    res.status(201).json(sendSession(res, await accounts.verifySignup(req.body, req.ip)))
  },
)

authRouter.post('/login', limiters.customerAuth, validate({ body: z.object({ email, password: secret }) }), async (req, res) => {
  res.json(sendSession(res, await accounts.loginWithPassword(req.body, req.ip)))
})

authRouter.get('/google/config', (_req, res) => {
  res.json({ configured: !!config.customer.googleClientId, clientId: config.customer.googleClientId || null })
})

authRouter.post(
  '/google',
  limiters.customerAuth,
  validate({ body: z.object({
    credential: z.string().min(20).max(8192),
    phone: phone.optional(),
    whatsappOptIn: z.boolean().optional(),
  }) }),
  async (req, res) => {
    const identity = await verifyGoogleCredential(req.body.credential)
    const result = await accounts.loginWithGoogle({ ...identity, phone: req.body.phone, whatsappOptIn: req.body.whatsappOptIn }, req.ip)
    if (result.needsPhone) return res.json({ needsPhone: true })
    return res.json(sendSession(res, result))
  },
)

// Reads the refresh cookie (the body is ignored). A missing, unknown, expired or replayed token clears the cookie: sign in again.
authRouter.post('/refresh', limiters.customerAuth, csrfGuard, async (req, res) => {
  const rt = readRefreshCookie(req)
  if (!rt) { clearRefreshCookie(res); throw invalidRefresh() }
  try {
    res.json(sendSession(res, await accounts.refresh(rt, req.ip)))
  } catch (e) {
    if (e?.code === 'INVALID_REFRESH_TOKEN') clearRefreshCookie(res)
    throw e
  }
})

// Idempotent; always clears the cookie. With the cookie it needs no access token (the access token may already have expired).
// Without it, or with all=true (sign out of every device), a valid access token is required.
authRouter.post(
  '/logout',
  limiters.customerAuth,
  csrfGuard,
  validate({ body: z.object({ all: z.boolean().optional() }) }),
  (req, res, next) => { req.refreshToken = readRefreshCookie(req); return req.body.all || !req.refreshToken ? authenticateCustomer(req, res, next) : next() },
  async (req, res) => {
    await accounts.logout({ refreshToken: req.refreshToken, all: req.body.all, customerId: req.customer?.id, familyId: req.customer?.familyId }, req.ip)
    clearRefreshCookie(res)
    res.json({ ok: true })
  },
)

// ---------------------------------------------------------------------------------------------------------------
// phone OTP
// ---------------------------------------------------------------------------------------------------------------
const otpBase = { phone, purpose: z.enum(['login', 'verify_phone']).default('login') }
const needsLoginFor = (req, res, next) => (req.body.purpose === 'verify_phone' ? authenticateCustomer(req, res, next) : next())

authRouter.post('/otp/request', limiters.otp, validate({ body: z.object(otpBase) }), needsLoginFor, async (req, res) => {
  const r = await accounts.requestOtp({ phone: req.body.phone, purpose: req.body.purpose, customerId: req.customer?.id }, req.ip)
  res.status(202).json({ ok: true, ...r })
})

authRouter.post(
  '/otp/verify',
  limiters.otp,
  validate({ body: z.object({ ...otpBase, code: z.string().regex(/^\d{6}$/, 'The code has 6 digits'), name: z.string().trim().min(2).max(100).optional() }) }),
  needsLoginFor,
  async (req, res) => {
    res.json(sendSession(res, await accounts.verifyOtp({ ...req.body, customerId: req.customer?.id }, req.ip)))
  },
)

// ---------------------------------------------------------------------------------------------------------------
// password reset
// ---------------------------------------------------------------------------------------------------------------
authRouter.post('/password/forgot', limiters.otp, validate({ body: z.object({ email }) }), async (req, res) => {
  const r = await accounts.requestPasswordReset(req.body, req.ip)
  res.status(202).json({ ok: true, ...r, message: 'If an account exists for this e-mail, a 6-digit code is on its way.' })
})

authRouter.post('/password/reset', limiters.customerAuth, validate({ body: z.object({ email, code: z.string().regex(/^\d{6}$/, 'The code has 6 digits'), newPassword: z.string().max(200) }) }), async (req, res) => {
  const { email: e, code, newPassword } = req.body
  await accounts.resetPassword({ email: e, code, newPassword, problemsFor: (identifier) => passwordProblems(newPassword, { email: identifier }) }, req.ip)
  res.json({ ok: true })
})
