// Customer refresh token in an HttpOnly cookie (`vg_rt`). JavaScript in the page never sees it, so an XSS bug cannot steal a
// 7-day login. SameSite=Strict + Path=/api/auth keep it off every other request. Endpoints that act on the cookie
// (refresh, logout) also require `X-VG-Client: web` (a custom header cannot be sent cross-site without a CORS preflight, which
// the allow-list refuses) and, when the browser sends one, an allowed Origin.
import { config } from '../config.js'
import { forbidden, unauthorized } from './errors.js'

export const REFRESH_COOKIE = 'vg_rt'
export const ADMIN_REFRESH_COOKIE = 'vg_admin_rt'
const base = () => ({ httpOnly: true, sameSite: 'strict', path: '/api/auth', secure: config.cookieSecure })
const adminBase = () => ({ httpOnly: true, sameSite: 'strict', path: '/api/admin/auth', secure: config.cookieSecure })

/** Moves the refresh token of a session into the cookie and returns the JSON body without it. */
export function sendSession(res, session) {
  if (!session || typeof session !== 'object' || !session.refreshToken) return session
  const { refreshToken, ...body } = session
  res.cookie(REFRESH_COOKIE, refreshToken, { ...base(), maxAge: config.customer.refreshTtlDays * 24 * 60 * 60 * 1000 })
  return body
}

export const clearRefreshCookie = (res) => res.clearCookie(REFRESH_COOKIE, base())

export function sendAdminSession(res, session) {
  if (!session || typeof session !== 'object' || !session.refreshToken) return session
  const { refreshToken, ...body } = session
  res.cookie(ADMIN_REFRESH_COOKIE, refreshToken, { ...adminBase(), maxAge: config.admin.refreshTtlDays * 24 * 60 * 60 * 1000 })
  return body
}

export const clearAdminRefreshCookie = (res) => res.clearCookie(ADMIN_REFRESH_COOKIE, adminBase())

export function readRefreshCookie(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === REFRESH_COOKIE) {
      const v = part.slice(i + 1).trim()
      return /^[A-Za-z0-9_-]{20,200}$/.test(v) ? v : null // our tokens are base64url; anything else is treated as absent
    }
  }
  return null
}

export function readAdminRefreshCookie(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === ADMIN_REFRESH_COOKIE) {
      const v = part.slice(i + 1).trim()
      return /^[A-Za-z0-9_-]{20,200}$/.test(v) ? v : null
    }
  }
  return null
}

export const invalidRefresh = () => unauthorized('Your session has expired, please sign in again', 'INVALID_REFRESH_TOKEN')

const originOf = (u) => { try { return new URL(u).origin } catch { return null } }
const allowedOrigins = () => new Set([...config.corsOrigins.map(originOf), originOf(config.storefrontUrl), originOf(config.apiBaseUrl)].filter(Boolean))
const allowedAdminOrigins = () => new Set([...config.admin.origins.map(originOf), originOf(config.apiBaseUrl)].filter(Boolean))

/** CSRF guard for the cookie endpoints. */
export function csrfGuard(req, _res, next) {
  if (req.get('x-vg-client') !== 'web') return next(forbidden('This request must come from the shop website', 'CSRF_REJECTED'))
  const origin = req.get('origin')
  if (origin !== undefined && !allowedOrigins().has(origin)) return next(forbidden('This request must come from the shop website', 'CSRF_REJECTED'))
  next()
}

export function adminCsrfGuard(req, _res, next) {
  if (req.get('x-vg-client') !== 'admin') return next(forbidden('This request must come from the admin website', 'CSRF_REJECTED'))
  const origin = req.get('origin')
  if (origin !== undefined && !allowedAdminOrigins().has(origin)) return next(forbidden('This request must come from the admin website', 'CSRF_REJECTED'))
  next()
}
