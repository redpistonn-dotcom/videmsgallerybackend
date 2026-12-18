import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { config } from '../config.js'
import { query } from '../db/index.js'
import { forbidden, unauthorized } from '../lib/errors.js'

// A fingerprint of the current password hash is embedded in each token, so changing the password revokes old tokens.
export const pwdFingerprint = (hash) => crypto.createHash('sha256').update(hash).digest('hex').slice(0, 16)

export function signToken(user, familyId) {
  return jwt.sign({ sub: user.id, role: user.role, pwd: pwdFingerprint(user.password_hash), fam: familyId }, config.jwt.secret, { algorithm: 'HS256', expiresIn: config.jwt.expiresIn })
}

export async function authenticate(req, _res, next) {
  try {
    const h = req.headers.authorization || ''
    const m = /^Bearer (.+)$/.exec(h)
    if (!m) throw unauthorized()
    let payload
    try { payload = jwt.verify(m[1], config.jwt.secret, { algorithms: ['HS256'] }) } catch { throw unauthorized('Invalid or expired token') }
    if (payload.aud || payload.typ) throw unauthorized('Invalid or expired token') // defence in depth: only audience-less admin tokens pass
    if (typeof payload.fam !== 'string') throw unauthorized('Invalid or expired token')
    const { rows } = await query(
      `select u.id, u.email, u.name, u.role, u.is_active, u.password_hash,
              exists (
                select 1 from admin_sessions s
                 where s.admin_id = u.id and s.family_id = $2 and s.rotated_at is null
                   and s.revoked_at is null and s.expires_at > now()
              ) as session_live
         from admin_users u where u.id = $1`,
      [payload.sub, payload.fam],
    )
    const u = rows[0]
    if (!u || !u.is_active || !u.session_live || pwdFingerprint(u.password_hash) !== payload.pwd) throw unauthorized('Invalid or expired token')
    req.admin = { id: u.id, email: u.email, name: u.name, role: u.role }
    next()
  } catch (e) {
    next(e)
  }
}

export const requireRole = (...roles) => (req, _res, next) => (roles.includes(req.admin?.role) ? next() : next(forbidden()))
export const ADMINS = ['owner', 'admin']
