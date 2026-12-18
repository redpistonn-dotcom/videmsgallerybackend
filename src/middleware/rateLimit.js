import rateLimit from 'express-rate-limit'
import { config } from '../config.js'

const make = (windowMs, limit) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests, please slow down and try again shortly' } }),
  })

export const limiters = {
  general: make(60_000, config.limits.general),
  login: make(15 * 60_000, config.limits.login),
  order: make(60 * 60_000, config.limits.order),
  analytics: make(60_000, config.limits.analytics),
  admin: make(60_000, config.limits.general),
  customerAuth: make(15 * 60_000, config.limits.customerAuth),
  otp: make(60 * 60_000, config.limits.otp),
  customerAuth: make(15 * 60_000, config.limits.customerAuth),
  otp: make(60 * 60_000, config.limits.otp),
}
