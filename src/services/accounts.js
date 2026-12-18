// Customer accounts: registration, password + OTP login, rotating refresh sessions, password reset, profile and guest-order claim.
// Separate from admin_users on purpose (own tables, own JWT secret and audience). Rules that matter:
//   * no secret is ever logged or returned: password hashes, refresh tokens, OTP codes and reset tokens only exist hashed in the DB
//     (OTP codes and reset tokens additionally pass through the injected sender, nowhere else)
//   * every failure of a credential check is the same generic 401 (no account enumeration); register / forgot-password answer identically
//   * guest orders are attached to an account only through a VERIFIED phone or e-mail identity
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { config } from '../config.js'
import { query, tx } from '../db/index.js'
import { AppError, conflict, isUniqueViolation, notConfigured, unauthorized } from '../lib/errors.js'
import { logger } from '../lib/logger.js'
import { hashIp } from './analytics.js'
import { getSenders } from './senders.js'

export const CUSTOMER_AUDIENCE = 'videm-customer'
const ISSUER = 'videms-gallery-api'
const GENERIC_LOGIN = 'Invalid email or password'
// A real bcrypt hash of a random value: unknown e-mails cost the same as wrong passwords (no timing oracle).
const DUMMY_HASH = bcrypt.hashSync(`dummy-${crypto.randomUUID()}`, config.bcryptCost)

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
export const normEmail = (e) => String(e).trim().toLowerCase()
const newToken = () => crypto.randomBytes(48).toString('base64url')
const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

// ---------------------------------------------------------------------------------------------------------------
// security trail + access tokens
// ---------------------------------------------------------------------------------------------------------------
export async function logEvent(q, customerId, event, ip, detail = {}) {
  try {
    await q(`insert into customer_security_events (customer_id, event, ip_hash, detail) values ($1, $2, $3, $4::jsonb)`, [customerId || null, event, hashIp(ip), JSON.stringify(detail)])
  } catch (e) {
    logger.warn({ msg: String(e.message).slice(0, 120) }, 'security event not recorded') // the trail must never break the request
  }
}

export function signAccessToken(customerId, familyId) {
  return jwt.sign({ typ: 'customer-access', fam: familyId }, config.customer.jwtSecret, {
    algorithm: 'HS256', audience: CUSTOMER_AUDIENCE, issuer: ISSUER, subject: customerId, expiresIn: config.customer.accessTtlSeconds,
  })
}

// Creates a refresh token (a new family unless one is given) and the matching short-lived access token.
async function issueSession(q, customerId, method, ip, familyId = crypto.randomUUID()) {
  const refreshToken = newToken()
  await q(
    `insert into customer_sessions (customer_id, family_id, token_hash, auth_method, expires_at, ip_hash)
     values ($1, $2, $3, $4, now() + make_interval(days => $5), $6)`,
    [customerId, familyId, sha256(refreshToken), method, config.customer.refreshTtlDays, hashIp(ip)])
  return { accessToken: signAccessToken(customerId, familyId), refreshToken, tokenType: 'Bearer', expiresIn: config.customer.accessTtlSeconds }
}

export async function revokeAllSessions(q, customerId, reason) {
  await q(`update customer_sessions set revoked_at = now(), revoked_reason = $2 where customer_id = $1 and revoked_at is null`, [customerId, reason])
}

// ---------------------------------------------------------------------------------------------------------------
// profile
// ---------------------------------------------------------------------------------------------------------------
export async function loadProfile(q, customerId) {
  const c = (await q(`select * from customers where id = $1`, [customerId])).rows[0]
  if (!c) return null
  const ids = (await q(`select kind, identifier, verified_at from customer_identities where customer_id = $1`, [customerId])).rows
  const google = (await q(`select email from customer_google_identities where customer_id = $1`, [customerId])).rows[0]
  const email = ids.find((i) => i.kind === 'email')
  const phone = ids.find((i) => i.kind === 'phone')
  const profileEmail = email || (google ? { identifier: google.email, verified_at: true } : null)
  return {
    id: c.id,
    name: c.name,
    email: c.email,
    phone: c.phone,
    status: c.account_status,
    registeredAt: c.registered_at,
    login: {
      password: !!email,
      email: profileEmail ? { address: profileEmail.identifier, verified: !!profileEmail.verified_at } : null,
      phone: phone ? { number: phone.identifier, verified: !!phone.verified_at } : null,
      google: !!google,
    },
    consent: {
      whatsappOptIn: c.whatsapp_opt_in, whatsappOptInAt: c.whatsapp_opt_in_at,
      marketingOptIn: c.marketing_opt_in, marketingOptInAt: c.marketing_opt_in_at,
    },
  }
}

export async function loginWithGoogle({ sub, email, name, phone, whatsappOptIn }, ip) {
  const attempt = async () => tx(async (q) => {
    const linked = (await q(
      `select g.customer_id, c.account_status from customer_google_identities g
         join customers c on c.id = g.customer_id where g.google_sub = $1 for update of c`, [sub])).rows[0]

    if (linked) {
      if (linked.account_status !== 'active') throw unauthorized('This account is unavailable', 'ACCOUNT_UNAVAILABLE')
      await q(`update customers set last_login_at = now() where id = $1`, [linked.customer_id])
      const session = await issueSession(q, linked.customer_id, 'google', ip)
      await logEvent(q, linked.customer_id, 'login_success', ip, { method: 'google' })
      return { ...session, customer: await loadProfile(q, linked.customer_id) }
    }

    const emailIdentity = (await q(
      `select i.customer_id, c.account_status from customer_identities i
         join customers c on c.id = i.customer_id
        where i.kind = 'email' and i.identifier = $1 for update of i, c`, [email])).rows[0]

    if (emailIdentity) {
      if (emailIdentity.account_status !== 'active') throw unauthorized('This account is unavailable', 'ACCOUNT_UNAVAILABLE')
      await q(`insert into customer_google_identities (customer_id, google_sub, email) values ($1, $2, $3)`, [emailIdentity.customer_id, sub, email])
      await q(`update customer_identities set verified_at = coalesce(verified_at, now()) where customer_id = $1 and kind = 'email'`, [emailIdentity.customer_id])
      await q(`update customers set last_login_at = now() where id = $1`, [emailIdentity.customer_id])
      const session = await issueSession(q, emailIdentity.customer_id, 'google', ip)
      await logEvent(q, emailIdentity.customer_id, 'login_success', ip, { method: 'google', linked: true })
      return { ...session, customer: await loadProfile(q, emailIdentity.customer_id) }
    }

    if (!phone) return { needsPhone: true, name: name || '' }

    const customer = (await q(
      `insert into customers (name, phone, email, account_status, registered_at, last_login_at, whatsapp_opt_in, whatsapp_opt_in_at, marketing_opt_in)
       values ($1, $2, $3, 'active', now(), now(), $4, case when $4 then now() else null end, false)
       returning id`, [name || 'Customer', phone, email, whatsappOptIn === true])).rows[0]
    await q(`insert into customer_google_identities (customer_id, google_sub, email) values ($1, $2, $3)`, [customer.id, sub, email])
    await logEvent(q, customer.id, 'register', ip, { method: 'google' })
    const session = await issueSession(q, customer.id, 'google', ip)
    await logEvent(q, customer.id, 'login_success', ip, { method: 'google' })
    return { ...session, customer: await loadProfile(q, customer.id) }
  })

  try {
    return await attempt()
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const linked = (await query(`select customer_id from customer_google_identities where google_sub = $1`, [sub])).rows[0]
    if (linked) return loginWithGoogle({ sub, email, name, phone, whatsappOptIn }, ip)
    throw conflict('This Google account or e-mail is already linked to another account. Sign in with the linked account or contact support.', undefined, 'GOOGLE_ACCOUNT_CONFLICT')
  }
}

// ---------------------------------------------------------------------------------------------------------------
// register / password login
// ---------------------------------------------------------------------------------------------------------------
// Sign-up is two steps: startSignup parks the details (password already hashed) and e-mails a 6-digit code, verifySignup creates the
// account once the code is right. startSignup / resendSignup answer the same way whether the e-mail is new or already registered
// (an existing owner gets a "you already have an account" e-mail instead of a code), so neither reveals who has an account.
const emailOtpHash = (email, code) => crypto.createHmac('sha256', config.customer.otpSecret).update(`signup:${email}:${code}`).digest('hex')
const newEmailCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
const emailSender = () => {
  const s = getSenders().emailOtp
  if (!s.configured()) throw notConfigured('E-mail delivery') // a property of the server, not of the address
  return s
}
const throttled = (retryAfterSeconds, message) => new AppError(429, 'OTP_THROTTLED', message, { retryAfterSeconds })
const signupResult = () => ({ expiresInSeconds: config.customer.otpTtlSeconds, resendAfterSeconds: config.customer.otpResendSeconds })

async function emailHasAccount(q, email) {
  const r = await q(
    `select 1 from customer_identities where kind = 'email' and identifier = $1
     union all select 1 from customer_google_identities where email = $1 limit 1`, [email])
  return r.rows.length > 0
}

// Stores a fresh code for the pending sign-up and e-mails it. `row` is the existing pending row (resend) or undefined (new / restarted).
// notice = true: the address already has an account. Same bookkeeping as a real code (so the throttle and the answers
// are identical and nobody can tell which addresses are registered), but the mail is the "you already have an account"
// notice and the stored hash is random, so no code exists that could verify it.
async function sendSignupCodeFor(email, ip, details, { notice = false } = {}) {
  const sender = emailSender()
  const code = notice ? null : newEmailCode()
  const hash = notice ? crypto.randomBytes(32).toString('hex') : emailOtpHash(email, code)
  if (details) {
    await query(
      `insert into customer_email_signups (email, name, phone, password_hash, whatsapp_opt_in, whatsapp_opt_in_at, marketing_opt_in, marketing_opt_in_at, code_hash, max_attempts, expires_at, ip_hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11), $12)
       on conflict (email) do update set
         name = excluded.name, phone = excluded.phone, password_hash = excluded.password_hash,
         whatsapp_opt_in = excluded.whatsapp_opt_in, whatsapp_opt_in_at = excluded.whatsapp_opt_in_at,
         marketing_opt_in = excluded.marketing_opt_in, marketing_opt_in_at = excluded.marketing_opt_in_at,
         code_hash = excluded.code_hash, attempts = 0, max_attempts = excluded.max_attempts, expires_at = excluded.expires_at,
         ip_hash = excluded.ip_hash, last_sent_at = now(),
         send_count = case when customer_email_signups.created_at > now() - interval '1 hour' then customer_email_signups.send_count + 1 else 1 end,
         created_at = case when customer_email_signups.created_at > now() - interval '1 hour' then customer_email_signups.created_at else now() end`,
      [email, details.name, details.phone, details.hash, details.whatsappOptIn ?? true, details.whatsappOptIn === undefined ? null : new Date(),
        details.marketingOptIn ?? false, details.marketingOptIn === undefined ? null : new Date(), hash, config.customer.otpMaxAttempts, config.customer.otpTtlSeconds, hashIp(ip)])
  } else {
    await query(
      `update customer_email_signups set code_hash = $2, attempts = 0, max_attempts = $3, expires_at = now() + make_interval(secs => $4),
              last_sent_at = now(), send_count = send_count + 1 where email = $1`,
      [email, hash, config.customer.otpMaxAttempts, config.customer.otpTtlSeconds])
  }
  await logEvent(query, null, 'otp_requested', ip, { purpose: 'signup_email' })
  try {
    if (notice) await getSenders().emailOtp.notice({ email })
    else await sender.send({ email, code, ttlMinutes: Math.max(1, Math.round(config.customer.otpTtlSeconds / 60)) })
  } catch (e) {
    await query(`delete from customer_email_signups where email = $1`, [email]) // a code nobody received must not count against the resend cap
    if (e instanceof AppError) throw e
    throw new AppError(502, 'DELIVERY_FAILED', 'We could not send the code, please try again shortly')
  }
}

// Throws OTP_THROTTLED when the last code went out too recently or the hourly cap for this address is reached.
async function checkSignupThrottle(email) {
  const row = (await query(
    `select send_count, created_at > now() - interval '1 hour' as in_window, extract(epoch from (now() - last_sent_at))::float as since_last
       from customer_email_signups where email = $1`, [email])).rows[0]
  if (!row) return null
  if (row.since_last < config.customer.otpResendSeconds) throw throttled(Math.ceil(config.customer.otpResendSeconds - row.since_last), 'Please wait before requesting another code')
  if (row.in_window && row.send_count >= config.customer.otpMaxPerHour) throw throttled(3600, 'Too many codes requested for this e-mail, please try again later')
  return row
}

export async function startSignup({ name, email, phone, password, whatsappOptIn, marketingOptIn }, ip) {
  emailSender() // fail early (501) before any work when e-mail delivery is off
  const hash = await bcrypt.hash(password, config.bcryptCost) // the same work on every path
  await query(`delete from customer_email_signups where expires_at < now() - interval '1 day'`).catch(() => {})
  const registered = await emailHasAccount(query, email)
  try {
    await checkSignupThrottle(email)
  } catch (e) {
    if (registered) throw e // same 429 as for a new address; nothing else to keep
    // The person came back (changed a detail?) while the earlier code is still fresh: keep that code, but the details they typed last win.
    if (e?.code === 'OTP_THROTTLED' && e.details?.retryAfterSeconds < 3600) {
      await query(
        `update customer_email_signups set name = $2, phone = $3, password_hash = $4,
                whatsapp_opt_in = $5, whatsapp_opt_in_at = $6, marketing_opt_in = $7, marketing_opt_in_at = $8 where email = $1`,
        [email, name, phone, hash, whatsappOptIn ?? true, whatsappOptIn === undefined ? null : new Date(), marketingOptIn ?? false, marketingOptIn === undefined ? null : new Date()])
    }
    throw e
  }
  await sendSignupCodeFor(email, ip, { name, phone, hash, whatsappOptIn, marketingOptIn }, { notice: registered })
  return signupResult()
}

export async function resendSignupCode({ email }, ip) {
  emailSender()
  const row = await checkSignupThrottle(email)
  // unknown e-mail or no pending sign-up: the same quiet answer; a registered address gets the notice again, never a code
  if (row) await sendSignupCodeFor(email, ip, null, { notice: await emailHasAccount(query, email) })
  return signupResult()
}

export async function verifySignup({ email, code }, ip) {
  // Count the guess first, atomically (parallel guesses cannot exceed max_attempts), then compare in constant time.
  const pending = (await query(
    `update customer_email_signups set attempts = attempts + 1
      where email = $1 and expires_at > now() and attempts < max_attempts
      returning id, code_hash`, [email])).rows[0]
  if (!pending) throw OTP_INVALID()
  if (!safeEqualHex(emailOtpHash(email, code), pending.code_hash)) {
    await logEvent(query, null, 'otp_failed', ip, { purpose: 'signup_email' })
    throw OTP_INVALID()
  }
  try {
    return await tx(async (q) => {
      const s = (await q(`delete from customer_email_signups where id = $1 returning *`, [pending.id])).rows[0]
      if (!s) throw OTP_INVALID() // lost a race with a parallel verification of the same code
      if (await emailHasAccount(q, email)) throw OTP_INVALID() // the address got an account in the meantime (e.g. Google): sign in instead
      const c = (await q(
        `insert into customers (name, phone, email, account_status, registered_at, last_login_at, whatsapp_opt_in, whatsapp_opt_in_at, marketing_opt_in, marketing_opt_in_at)
         values ($1, $2, $3, 'active', now(), now(), $4, $5, $6, $7) returning id`,
        [s.name, s.phone, email, s.whatsapp_opt_in, s.whatsapp_opt_in_at, s.marketing_opt_in, s.marketing_opt_in_at])).rows[0]
      await q(
        `insert into customer_identities (customer_id, kind, identifier, password_hash, password_changed_at, verified_at) values ($1, 'email', $2, $3, now(), now())`,
        [c.id, email, s.password_hash])
      await logEvent(q, c.id, 'register', ip, { method: 'email_otp' })
      await logEvent(q, c.id, 'otp_verified', ip, { purpose: 'signup_email' })
      const session = await issueSession(q, c.id, 'otp', ip)
      await logEvent(q, c.id, 'login_success', ip, { method: 'email_otp' })
      return { ...session, isNewAccount: true, customer: await loadProfile(q, c.id) }
    })
  } catch (e) {
    if (isUniqueViolation(e)) throw OTP_INVALID() // concurrent sign-up of the same e-mail
    throw e
  }
}

export async function loginWithPassword({ email, password }, ip) {
  const row = (await query(
    `select i.id, i.customer_id, i.password_hash, i.locked_until, c.account_status
       from customer_identities i join customers c on c.id = i.customer_id
      where i.kind = 'email' and i.identifier = $1`, [email])).rows[0]
  const ok = await bcrypt.compare(password, row ? row.password_hash : DUMMY_HASH)
  const locked = !!(row?.locked_until && new Date(row.locked_until) > new Date())
  // unknown, wrong password, locked and deactivated accounts are indistinguishable from outside
  if (!row || !ok || locked || row.account_status !== 'active') {
    if (row && !locked && !ok) {
      const u = (await query(
        `update customer_identities set
           failed_attempts = case when failed_attempts + 1 >= $2 then 0 else failed_attempts + 1 end,
           locked_until = case when failed_attempts + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
         where id = $1 returning locked_until`, [row.id, config.customer.lockMaxFails, config.customer.lockMinutes])).rows[0]
      const justLocked = !!(u.locked_until && new Date(u.locked_until) > new Date())
      await logEvent(query, row.customer_id, justLocked ? 'login_locked' : 'login_failed', ip)
    }
    throw unauthorized(GENERIC_LOGIN, 'INVALID_CREDENTIALS')
  }
  return tx(async (q) => {
    await q(`update customer_identities set failed_attempts = 0, locked_until = null where id = $1`, [row.id])
    await q(`update customers set last_login_at = now() where id = $1`, [row.customer_id])
    const session = await issueSession(q, row.customer_id, 'password', ip)
    await logEvent(q, row.customer_id, 'login_success', ip, { method: 'password' })
    return { ...session, customer: await loadProfile(q, row.customer_id) }
  })
}

// ---------------------------------------------------------------------------------------------------------------
// refresh rotation, reuse detection, logout
// ---------------------------------------------------------------------------------------------------------------
const INVALID_REFRESH = () => unauthorized('Your session has expired, please sign in again', 'INVALID_REFRESH_TOKEN')

export async function refresh(refreshToken, ip) {
  const outcome = await tx(async (q) => {
    const s = (await q(
      `select s.*, c.account_status from customer_sessions s join customers c on c.id = s.customer_id where s.token_hash = $1 for update of s`, [sha256(refreshToken)])).rows[0]
    if (!s) return { error: 'unknown' }
    if (s.rotated_at) {
      // A token that was already exchanged is being presented again: someone holds a stolen copy. End the whole login.
      await q(`update customer_sessions set revoked_at = now(), revoked_reason = 'reuse_detected' where family_id = $1 and revoked_at is null`, [s.family_id])
      await logEvent(q, s.customer_id, 'refresh_reuse_detected', ip)
      return { error: 'reuse' }
    }
    if (s.revoked_at || new Date(s.expires_at) <= new Date()) return { error: 'dead' }
    if (s.account_status !== 'active') {
      await q(`update customer_sessions set revoked_at = now(), revoked_reason = 'deactivated' where family_id = $1 and revoked_at is null`, [s.family_id])
      return { error: 'inactive' }
    }
    await q(`update customer_sessions set rotated_at = now() where id = $1`, [s.id])
    return { session: await issueSession(q, s.customer_id, s.auth_method, ip, s.family_id) }
  })
  if (outcome.error) throw INVALID_REFRESH() // thrown after the transaction so the revocation above is committed
  return outcome.session
}

// Idempotent and oracle-free: unknown tokens succeed silently. `all` signs the customer out everywhere (needs the access token).
export async function logout({ refreshToken, all, customerId, familyId }, ip) {
  await tx(async (q) => {
    if (all && customerId) {
      await revokeAllSessions(q, customerId, 'logout_all')
      await logEvent(q, customerId, 'logout_all', ip)
      return
    }
    let fam = familyId
    let cust = customerId
    if (refreshToken) {
      const s = (await q(`select family_id, customer_id from customer_sessions where token_hash = $1`, [sha256(refreshToken)])).rows[0]
      if (s) { fam = s.family_id; cust = s.customer_id }
    }
    if (!fam) return
    const r = await q(`update customer_sessions set revoked_at = now(), revoked_reason = 'logout' where family_id = $1 and revoked_at is null`, [fam])
    if (r.rowCount) await logEvent(q, cust, 'logout', ip)
  })
}

// ---------------------------------------------------------------------------------------------------------------
// phone OTP (login / sign up by phone, and phone verification for a signed-in customer)
// ---------------------------------------------------------------------------------------------------------------
const otpHash = (id, code) => crypto.createHmac('sha256', config.customer.otpSecret).update(`${id}:${code}`).digest('hex')
const OTP_INVALID = () => new AppError(400, 'OTP_INVALID', 'The code is invalid or has expired')

export async function requestOtp({ phone, purpose, customerId }, ip) {
  const sender = getSenders().otp
  if (!sender.configured()) throw notConfigured('WhatsApp (Twilio)') // a property of the server, not of the phone number
  const recent = (await query(
    `select count(*) filter (where created_at > now() - interval '1 hour')::int as hour,
            extract(epoch from (now() - max(created_at)))::float as since_last
       from customer_otp_challenges where phone = $1`, [phone])).rows[0]
  if (recent.hour >= config.customer.otpMaxPerHour) throw new AppError(429, 'OTP_THROTTLED', 'Too many codes requested for this number, please try again later', { retryAfterSeconds: 3600 })
  if (recent.since_last !== null && recent.since_last < config.customer.otpResendSeconds) {
    throw new AppError(429, 'OTP_THROTTLED', 'Please wait before requesting another code', { retryAfterSeconds: Math.ceil(config.customer.otpResendSeconds - recent.since_last) })
  }
  const id = crypto.randomUUID()
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  await tx(async (q) => {
    // only the newest code is ever valid (earlier ones cannot be guessed in parallel)
    await q(`update customer_otp_challenges set consumed_at = now() where phone = $1 and purpose = $2 and consumed_at is null`, [phone, purpose])
    await q(
      `insert into customer_otp_challenges (id, purpose, phone, customer_id, code_hash, max_attempts, expires_at, ip_hash)
       values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), $8)`,
      [id, purpose, phone, purpose === 'verify_phone' ? customerId : null, otpHash(id, code), config.customer.otpMaxAttempts, config.customer.otpTtlSeconds, hashIp(ip)])
    await logEvent(q, purpose === 'verify_phone' ? customerId : null, 'otp_requested', ip, { purpose })
  })
  try {
    await sender.send({ phone, code, ttlMinutes: Math.round(config.customer.otpTtlSeconds / 60) })
  } catch (e) {
    await query(`update customer_otp_challenges set consumed_at = now() where id = $1`, [id])
    throw e
  }
  return { expiresInSeconds: config.customer.otpTtlSeconds, resendAfterSeconds: config.customer.otpResendSeconds }
}

export async function verifyOtp({ phone, code, purpose, customerId, name }, ip) {
  // Count the attempt first, atomically (concurrent guesses cannot exceed max_attempts), then compare in constant time.
  const ch = (await query(
    `update customer_otp_challenges set attempts = attempts + 1
      where id = (select id from customer_otp_challenges
                   where phone = $1 and purpose = $2 and consumed_at is null and expires_at > now() and attempts < max_attempts
                     and ($3::uuid is null or customer_id = $3)
                   order by created_at desc limit 1)
        and consumed_at is null and attempts < max_attempts
      returning id, code_hash`, [phone, purpose, purpose === 'verify_phone' ? customerId : null])).rows[0]
  if (!ch) throw OTP_INVALID()
  if (!safeEqualHex(otpHash(ch.id, code), ch.code_hash)) {
    await logEvent(query, purpose === 'verify_phone' ? customerId : null, 'otp_failed', ip, { purpose })
    throw OTP_INVALID()
  }

  return tx(async (q) => {
    const used = await q(`update customer_otp_challenges set consumed_at = now() where id = $1 and consumed_at is null returning id`, [ch.id])
    if (!used.rows.length) throw OTP_INVALID() // lost a race with a parallel verification of the same code

    if (purpose === 'verify_phone') {
      const owner = (await q(`select customer_id from customer_identities where kind = 'phone' and identifier = $1`, [phone])).rows[0]
      if (owner && owner.customer_id !== customerId) throw conflict('This mobile number is already linked to another account', undefined, 'PHONE_IN_USE')
      try {
        await q(
          `insert into customer_identities (customer_id, kind, identifier, verified_at) values ($1, 'phone', $2, now())
           on conflict (customer_id, kind) do update set identifier = excluded.identifier, verified_at = now()`, [customerId, phone])
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('This mobile number is already linked to another account', undefined, 'PHONE_IN_USE')
        throw e
      }
      await logEvent(q, customerId, 'phone_verified', ip)
      return { verified: true, phone }
    }

    // purpose = login: sign in, or sign up when this verified number has no account yet
    let ident = (await q(
      `select i.id, i.customer_id, c.account_status from customer_identities i join customers c on c.id = i.customer_id where i.kind = 'phone' and i.identifier = $1`, [phone])).rows[0]
    if (ident && ident.account_status !== 'active') throw unauthorized('Invalid or expired code', 'INVALID_CREDENTIALS')
    let isNew = false
    if (!ident) {
      const c = (await q(
        `insert into customers (name, phone, account_status, registered_at) values ($1, $2, 'active', now()) returning id`, [name || 'Customer', phone])).rows[0]
      await q(`insert into customer_identities (customer_id, kind, identifier, verified_at) values ($1, 'phone', $2, now())`, [c.id, phone])
      ident = { customer_id: c.id }
      isNew = true
      await logEvent(q, c.id, 'register', ip, { method: 'otp' })
    } else {
      await q(`update customer_identities set verified_at = coalesce(verified_at, now()) where id = $1`, [ident.id])
    }
    await q(`update customers set last_login_at = now() where id = $1`, [ident.customer_id])
    const session = await issueSession(q, ident.customer_id, 'otp', ip)
    await logEvent(q, ident.customer_id, 'otp_verified', ip, { purpose })
    await logEvent(q, ident.customer_id, 'login_success', ip, { method: 'otp' })
    return { ...session, isNewAccount: isNew, customer: await loadProfile(q, ident.customer_id) }
  })
}

// ---------------------------------------------------------------------------------------------------------------
// password reset / change
// ---------------------------------------------------------------------------------------------------------------
// Reset is an e-mailed 6-digit code, checked together with the address. Like sign-up it answers the same whether or not the address has an
// account (and silently sends nothing when it is asked again too soon), so it never reveals who is registered.
const resetHash = (email, code) => crypto.createHmac('sha256', config.customer.otpSecret).update(`reset:${email}:${code}`).digest('hex')
const RESET_INVALID = () => new AppError(400, 'INVALID_RESET_CODE', 'That code is invalid or has expired')

export async function requestPasswordReset({ email }, ip) {
  const sender = getSenders().passwordReset
  if (!sender.configured()) throw notConfigured('E-mail delivery')
  const result = { expiresInSeconds: config.customer.resetTtlMinutes * 60, resendAfterSeconds: config.customer.otpResendSeconds }
  const row = (await query(
    `select i.customer_id, c.account_status, c.phone from customer_identities i join customers c on c.id = i.customer_id where i.kind = 'email' and i.identifier = $1`, [email])).rows[0]
  if (!row || row.account_status !== 'active') return result // same (silent) outcome as for a real account
  const recent = (await query(
    `select count(*) filter (where created_at > now() - interval '1 hour')::int as hour, extract(epoch from now() - max(created_at))::float as since_last
       from customer_password_resets where customer_id = $1`, [row.customer_id])).rows[0]
  if (recent.hour >= config.customer.otpMaxPerHour || (recent.since_last !== null && recent.since_last < config.customer.otpResendSeconds)) return result
  const code = newEmailCode()
  await tx(async (q) => {
    await q(`update customer_password_resets set used_at = now() where customer_id = $1 and used_at is null`, [row.customer_id])
    await q(
      `insert into customer_password_resets (customer_id, token_hash, expires_at, ip_hash) values ($1, $2, now() + make_interval(mins => $3), $4)`,
      [row.customer_id, resetHash(email, code), config.customer.resetTtlMinutes, hashIp(ip)])
    await logEvent(q, row.customer_id, 'password_reset_requested', ip)
  })
  // not awaited: the response time must not depend on the provider (and so not reveal that the account exists)
  Promise.resolve(sender.send({ email, phone: row.phone, code, expiresMinutes: config.customer.resetTtlMinutes }))
    .catch((e) => logger.warn({ code: e?.code }, 'password reset delivery failed'))
  return result
}

// problemsFor(email) -> string[]: the password policy, evaluated before the code is counted so a weak password never burns a guess
export async function resetPassword({ email, code, newPassword, problemsFor }, ip) {
  const problems = problemsFor ? problemsFor(email) : []
  if (problems.length) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', problems.map((m) => ({ path: 'newPassword', message: m })))
  const hash = await bcrypt.hash(newPassword, config.bcryptCost)
  const latest = (await query(
    `select r.id from customer_password_resets r
       join customer_identities i on i.customer_id = r.customer_id and i.kind = 'email' and i.identifier = $1
       join customers c on c.id = r.customer_id and c.account_status = 'active'
      where r.used_at is null and r.expires_at > now() order by r.created_at desc limit 1`, [email])).rows[0]
  if (!latest) throw RESET_INVALID()
  // count the guess first, atomically (parallel guesses cannot exceed the cap), then compare in constant time
  const claimed = (await query(
    `update customer_password_resets set attempts = attempts + 1
      where id = $1 and used_at is null and expires_at > now() and attempts < $2
      returning id, customer_id, token_hash`, [latest.id, config.customer.otpMaxAttempts])).rows[0]
  if (!claimed) throw RESET_INVALID()
  if (!safeEqualHex(resetHash(email, code), claimed.token_hash)) {
    await logEvent(query, claimed.customer_id, 'otp_failed', ip, { purpose: 'password_reset' })
    throw RESET_INVALID()
  }
  return tx(async (q) => {
    const used = await q(`update customer_password_resets set used_at = now() where id = $1 and used_at is null returning id`, [claimed.id])
    if (!used.rows.length) throw RESET_INVALID() // lost a race with a parallel use of the same code
    // the code was delivered to the e-mail address: using it proves ownership
    await q(
      `update customer_identities set password_hash = $2, password_changed_at = now(), failed_attempts = 0, locked_until = null, verified_at = coalesce(verified_at, now())
        where customer_id = $1 and kind = 'email'`, [claimed.customer_id, hash])
    await revokeAllSessions(q, claimed.customer_id, 'password_changed')
    await logEvent(q, claimed.customer_id, 'otp_verified', ip, { purpose: 'password_reset' })
    await logEvent(q, claimed.customer_id, 'password_reset_completed', ip)
  })
}

export async function changePassword({ customerId, currentPassword, newPassword, problemsFor }, ip) {
  const row = (await query(`select id, identifier, password_hash from customer_identities where customer_id = $1 and kind = 'email'`, [customerId])).rows[0]
  if (!row) throw new AppError(409, 'NO_PASSWORD_LOGIN', 'This account signs in with a mobile OTP and has no password')
  if (!(await bcrypt.compare(currentPassword, row.password_hash))) throw unauthorized('Current password is incorrect', 'INVALID_CREDENTIALS')
  const problems = problemsFor(row.identifier)
  if (problems.length) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', problems.map((m) => ({ path: 'newPassword', message: m })))
  const hash = await bcrypt.hash(newPassword, config.bcryptCost)
  return tx(async (q) => {
    await q(`update customer_identities set password_hash = $2, password_changed_at = now() where id = $1`, [row.id, hash])
    await revokeAllSessions(q, customerId, 'password_changed') // every device signs in again; this one gets fresh tokens below
    await logEvent(q, customerId, 'password_changed', ip)
    return issueSession(q, customerId, 'password', ip)
  })
}

// ---------------------------------------------------------------------------------------------------------------
// guest orders -> account (only through a verified identity)
// ---------------------------------------------------------------------------------------------------------------
export async function claimOrders(customerId, { orderNo } = {}, ip) {
  return tx(async (q) => {
    const ids = (await q(`select kind, identifier from customer_identities where customer_id = $1 and verified_at is not null`, [customerId])).rows
    const phones = ids.filter((i) => i.kind === 'phone').map((i) => i.identifier)
    const googleEmails = (await q(`select email from customer_google_identities where customer_id = $1`, [customerId])).rows.map((i) => i.email)
    const emails = [...ids.filter((i) => i.kind === 'email').map((i) => i.identifier), ...googleEmails]
    if (!phones.length && !emails.length) {
      throw new AppError(403, 'VERIFICATION_REQUIRED', 'Verify your mobile number first to attach your earlier orders to this account')
    }
    // Only guest orders move: orders that already belong to another registered account are never touched.
    const r = await q(
      `update orders o set customer_id = $1
        where (o.phone = any($2::text[]) or lower(o.email) = any($3::text[]))
          and o.customer_id is distinct from $1
          and (o.customer_id is null or exists (select 1 from customers g where g.id = o.customer_id and g.account_status = 'guest'))
          and ($4::text is null or o.order_no = $4)
        returning o.id, o.order_no`, [customerId, phones, emails, orderNo || null])
    if (r.rows.length) {
      await q(`update coupon_redemptions set customer_id = $1 where order_id = any($2::uuid[])`, [customerId, r.rows.map((x) => x.id)])
      await logEvent(q, customerId, 'orders_claimed', ip, { count: r.rows.length })
    }
    return { claimed: r.rows.length, orderNos: r.rows.map((x) => x.order_no).sort() }
  })
}
