import crypto from 'node:crypto'
import { config } from '../config.js'
import { tx } from '../db/index.js'
import { invalidRefresh } from '../lib/authCookie.js'
import { signToken } from '../middleware/auth.js'
import { hashIp } from './analytics.js'
import { audit } from './audit.js'

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')
const createRefreshToken = () => crypto.randomBytes(48).toString('base64url')
const adminIdOf = (user) => user.admin_id || user.id
const adminProfile = (user) => ({ id: adminIdOf(user), email: user.email, name: user.name, role: user.role })

export async function issueAdminSession(q, user, ip, familyId = crypto.randomUUID()) {
  const refreshToken = createRefreshToken()
  const normalizedUser = { ...user, id: adminIdOf(user) }
  await q(
    `insert into admin_sessions (admin_id, family_id, token_hash, expires_at, ip_hash)
     values ($1, $2, $3, now() + make_interval(days => $4), $5)`,
    [normalizedUser.id, familyId, hashToken(refreshToken), config.admin.refreshTtlDays, hashIp(ip)],
  )
  return {
    token: signToken(normalizedUser, familyId),
    expiresIn: config.jwt.expiresIn,
    refreshToken,
    admin: adminProfile(user),
  }
}

export async function refreshAdminSession(refreshToken, ip) {
  const outcome = await tx(async (q) => {
    const s = (await q(
      `select s.*, u.email, u.name, u.role, u.is_active, u.password_hash
         from admin_sessions s join admin_users u on u.id = s.admin_id
        where s.token_hash = $1 for update of s`,
      [hashToken(refreshToken)],
    )).rows[0]
    if (!s) return { error: true }
    if (s.rotated_at) {
      await q(`update admin_sessions set revoked_at = now(), revoked_reason = 'reuse_detected' where family_id = $1 and revoked_at is null`, [s.family_id])
      await audit(q, { admin: { id: s.admin_id }, ip }, 'auth.refresh_reuse', 'admin_user', s.admin_id)
      return { error: true }
    }
    if (s.revoked_at || new Date(s.expires_at) <= new Date()) return { error: true }
    if (!s.is_active) {
      await q(`update admin_sessions set revoked_at = now(), revoked_reason = 'deactivated' where family_id = $1 and revoked_at is null`, [s.family_id])
      return { error: true }
    }
    await q(`update admin_sessions set rotated_at = now() where id = $1`, [s.id])
    return { session: await issueAdminSession(q, s, ip, s.family_id) }
  })
  if (outcome.error) throw invalidRefresh()
  return outcome.session
}

export async function logoutAdminSession(refreshToken, ip) {
  if (!refreshToken) return
  await tx(async (q) => {
    const s = (await q(`select admin_id, family_id from admin_sessions where token_hash = $1 for update`, [hashToken(refreshToken)])).rows[0]
    if (!s) return
    const r = await q(
      `update admin_sessions set revoked_at = now(), revoked_reason = 'logout'
        where family_id = $1 and revoked_at is null`,
      [s.family_id],
    )
    if (r.rowCount) await audit(q, { admin: { id: s.admin_id }, ip }, 'auth.logout', 'admin_user', s.admin_id)
  })
}

export async function revokeAdminSessions(q, adminId, reason) {
  await q(
    `update admin_sessions set revoked_at = now(), revoked_reason = $2
      where admin_id = $1 and revoked_at is null`,
    [adminId, reason],
  )
}
