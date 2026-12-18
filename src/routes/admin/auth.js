import bcrypt from 'bcryptjs'
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../config.js'
import { query, tx } from '../../db/index.js'
import { unauthorized, unprocessable } from '../../lib/errors.js'
import { validate } from '../../lib/validate.js'
import { authenticate } from '../../middleware/auth.js'
import { limiters } from '../../middleware/rateLimit.js'
import { audit } from '../../services/audit.js'
import { clearAdminRefreshCookie, adminCsrfGuard, invalidRefresh, readAdminRefreshCookie, sendAdminSession } from '../../lib/authCookie.js'
import { issueAdminSession, logoutAdminSession, refreshAdminSession, revokeAdminSessions } from '../../services/adminSessions.js'
import { verifyGoogleCredential } from '../../services/googleIdentity.js'

export const authRouter = Router()

const MAX_FAILS = 5
const LOCK_MINUTES = 15
// A real bcrypt hash of a random value, so unknown emails cost the same as wrong passwords (no timing oracle).
const DUMMY_HASH = bcrypt.hashSync(`dummy-${Math.random()}`, config.bcryptCost)
const GENERIC = 'Invalid email or password'

authRouter.get('/google/config', (_req, res) => {
  res.json({ configured: !!config.customer.googleClientId, clientId: config.customer.googleClientId || null })
})

authRouter.post('/login', limiters.login, validate({ body: z.object({ email: z.string().trim().toLowerCase().max(254), password: z.string().min(1).max(200) }) }), async (req, res) => {
  const { email, password } = req.body
  const u = (await query(`select * from admin_users where lower(email) = $1`, [email])).rows[0]
  const ok = await bcrypt.compare(password, u ? u.password_hash : DUMMY_HASH)
  const locked = !!(u?.locked_until && new Date(u.locked_until) > new Date())
  // Locked, inactive, unknown and wrong-password all return the same 401 so accounts cannot be enumerated.
  if (!u || !u.is_active || locked || !ok) {
    if (u && !locked && !ok) {
      await query(
        `update admin_users set
           failed_logins = case when failed_logins + 1 >= $2 then 0 else failed_logins + 1 end,
           locked_until = case when failed_logins + 1 >= $2 then now() + make_interval(mins => $3) else locked_until end
         where id = $1`, [u.id, MAX_FAILS, LOCK_MINUTES])
    }
    throw unauthorized(GENERIC, 'INVALID_CREDENTIALS')
  }
  const session = await tx(async (q) => {
    await q(`update admin_users set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1`, [u.id])
    await audit(q, { admin: { id: u.id }, ip: req.ip }, 'auth.login', 'admin_user', u.id)
    return issueAdminSession(q, u, req.ip)
  })
  res.json(sendAdminSession(res, session))
})

authRouter.post(
  '/google',
  limiters.login,
  validate({ body: z.object({ credential: z.string().min(1).max(10_000) }) }),
  async (req, res) => {
    const identity = await verifyGoogleCredential(req.body.credential)
    const u = (await query(`select * from admin_users where lower(email) = $1`, [identity.email])).rows[0]
    const locked = !!(u?.locked_until && new Date(u.locked_until) > new Date())
    if (!u || !u.is_active || locked) throw unauthorized(GENERIC, 'INVALID_CREDENTIALS')

    const session = await tx(async (q) => {
      await q(`update admin_users set failed_logins = 0, locked_until = null, last_login_at = now() where id = $1`, [u.id])
      await audit(q, { admin: { id: u.id }, ip: req.ip }, 'auth.login', 'admin_user', u.id, { method: 'google' })
      return issueAdminSession(q, u, req.ip)
    })
    res.json(sendAdminSession(res, session))
  },
)

authRouter.post('/refresh', limiters.customerAuth, adminCsrfGuard, async (req, res) => {
  const rt = readAdminRefreshCookie(req)
  if (!rt) { clearAdminRefreshCookie(res); throw invalidRefresh() }
  try {
    res.json(sendAdminSession(res, await refreshAdminSession(rt, req.ip)))
  } catch (e) {
    if (e?.code === 'INVALID_REFRESH_TOKEN') clearAdminRefreshCookie(res)
    throw e
  }
})

authRouter.post('/logout', limiters.customerAuth, adminCsrfGuard, async (req, res) => {
  await logoutAdminSession(readAdminRefreshCookie(req), req.ip)
  clearAdminRefreshCookie(res)
  res.json({ ok: true })
})

authRouter.get('/me', authenticate, (req, res) => res.json({ admin: req.admin }))

authRouter.post(
  '/change-password',
  authenticate,
  limiters.login,
  validate({ body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(12, 'Use at least 12 characters').max(200) }) }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body
    const u = (await query(`select * from admin_users where id = $1`, [req.admin.id])).rows[0]
    if (!(await bcrypt.compare(currentPassword, u.password_hash))) throw unauthorized('Current password is incorrect', 'INVALID_CREDENTIALS')
    if (currentPassword === newPassword) throw unprocessable('New password must differ from the current one')
    const hash = await bcrypt.hash(newPassword, config.bcryptCost)
    const session = await tx(async (q) => {
      await q(`update admin_users set password_hash = $2 where id = $1`, [u.id, hash])
      await revokeAdminSessions(q, u.id, 'password_changed')
      await audit(q, req, 'auth.change_password', 'admin_user', u.id)
      return issueAdminSession(q, { ...u, password_hash: hash }, req.ip)
    })
    res.json(sendAdminSession(res, { ok: true, ...session }))
  },
)
