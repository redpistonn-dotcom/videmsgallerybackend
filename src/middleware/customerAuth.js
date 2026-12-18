// Customer authentication (Bearer access token). Distinct secret, audience and issuer from the admin JWT: a customer token
// fails signature verification in the admin middleware and an admin token fails here. The token's family id must still have a
// live (not revoked, not expired) refresh session, so logout / password change / deactivation end access immediately.
import jwt from 'jsonwebtoken'
import { config } from '../config.js'
import { query } from '../db/index.js'
import { unauthorized } from '../lib/errors.js'
import { CUSTOMER_AUDIENCE } from '../services/accounts.js'

async function resolve(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '')
  if (!m) return null
  let p
  try {
    p = jwt.verify(m[1], config.customer.jwtSecret, { algorithms: ['HS256'], audience: CUSTOMER_AUDIENCE, issuer: 'videms-gallery-api' })
  } catch (e) {
    throw e?.name === 'TokenExpiredError' ? unauthorized('Access token expired', 'TOKEN_EXPIRED') : unauthorized('Invalid token', 'INVALID_TOKEN')
  }
  if (p.typ !== 'customer-access' || !p.sub || !p.fam) throw unauthorized('Invalid token', 'INVALID_TOKEN')
  const row = (await query(
    `select c.id, c.name, c.email, c.phone, c.account_status
       from customer_sessions s join customers c on c.id = s.customer_id
      where s.family_id = $1 and s.customer_id = $2 and s.revoked_at is null and s.rotated_at is null and s.expires_at > now()
      limit 1`, [p.fam, p.sub])).rows[0]
  if (!row || row.account_status !== 'active') throw unauthorized('Invalid token', 'INVALID_TOKEN')
  return { id: row.id, name: row.name, email: row.email, phone: row.phone, familyId: p.fam }
}

/** Required: 401 unless a valid customer access token is presented. */
export async function authenticateCustomer(req, _res, next) {
  try {
    const c = await resolve(req)
    if (!c) throw unauthorized()
    req.customer = c
    next()
  } catch (e) {
    next(e)
  }
}

/** Optional: no header = guest. A header that is present but invalid is a 401 (so the storefront can refresh and retry), never a silent guest. */
export async function optionalCustomer(req, _res, next) {
  try {
    req.customer = (await resolve(req)) || null
    next()
  } catch (e) {
    next(e)
  }
}
