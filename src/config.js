// Environment is validated once at boot. Nothing here ever logs a secret value.
import dotenv from 'dotenv'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

if (process.env.NODE_ENV !== 'test') dotenv.config({ quiet: true }) // tests never read backend/.env

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1')
const optional = z.string().trim().min(1).optional()

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  DB_DRIVER: z.enum(['pg', 'pglite']).optional(),
  DATABASE_URL: optional,
  DATABASE_SSL: z.string().optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  PGLITE_DIR: z.string().default('.data/pglite'), // "memory" = in-memory (tests)
  PGLITE_SEED: bool.default(true),
  JWT_SECRET: optional,
  JWT_EXPIRES_IN: z.string().default('15m'),
  BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(12),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:5174'),
  TRUST_PROXY: z.string().default('false'),
  IP_HASH_SALT: optional,
  PUBLIC_BASE_URL: optional,
  LOG_LEVEL: z.string().default('info'),
  // customer accounts
  CUSTOMER_JWT_SECRET: optional,
  CUSTOMER_ACCESS_TTL_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
  CUSTOMER_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(180).default(7),
  ADMIN_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(180).default(7),
  ADMIN_ORIGINS: z.string().optional(),
  CUSTOMER_LOCK_MAX_FAILS: z.coerce.number().int().min(1).max(20).default(5),
  CUSTOMER_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  GOOGLE_CLIENT_ID: optional,
  OTP_HASH_SECRET: optional,
  OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  OTP_RESEND_SECONDS: z.coerce.number().int().min(0).max(600).default(60),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  OTP_MAX_PER_HOUR: z.coerce.number().int().min(1).max(50).default(5),
  RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  STOREFRONT_URL: optional,
  // refresh-token cookie: Secure is always on in production; COOKIE_SECURE=true forces it elsewhere (e.g. an https staging box)
  COOKIE_SECURE: bool.optional(),
  // production serving of the built apps (defaults ../frontend/dist and ../admin/dist when they exist; "off" disables one)
  STOREFRONT_DIST: z.string().trim().optional(),
  ADMIN_DIST: z.string().trim().optional(),
  // rate limits (per IP, per window)
  LOGIN_RATE_MAX: z.coerce.number().int().min(1).default(10),
  ORDER_RATE_MAX: z.coerce.number().int().min(1).default(20),
  ANALYTICS_RATE_MAX: z.coerce.number().int().min(1).default(120),
  GENERAL_RATE_MAX: z.coerce.number().int().min(1).default(600),
  CUSTOMER_AUTH_RATE_MAX: z.coerce.number().int().min(1).default(30),
  OTP_RATE_MAX: z.coerce.number().int().min(1).default(20),
  // integrations (all optional; absent = feature reports NOT_CONFIGURED / stays queued)
  PAYMENT_HOLD_MINUTES: z.coerce.number().int().min(5).max(1440).default(30), // unpaid orders release their stock after this
  PAYMENT_MODE: z.enum(['auto', 'mock', 'juspay']).default('auto'),
  JUSPAY_BASE_URL: z.string().trim().default('https://sandbox.juspay.in'), // https://api.juspay.in = live
  JUSPAY_MERCHANT_ID: optional,
  JUSPAY_API_KEY: optional,
  JUSPAY_PAYMENT_PAGE_CLIENT_ID: optional,
  JUSPAY_WEBHOOK_USERNAME: optional,
  JUSPAY_WEBHOOK_PASSWORD: optional,
  TWILIO_ACCOUNT_SID: optional,
  TWILIO_AUTH_TOKEN: optional,
  TWILIO_WHATSAPP_FROM: optional,
  TWILIO_WEBHOOK_URL: optional,
  TWILIO_OTP_CONTENT_SID: z.string().trim().regex(/^HX[0-9a-fA-F]{32}$/, 'must be a Twilio Content SID (HX + 32 hex characters)').optional(),
  TWILIO_ORDER_CONTENT_SID: z.string().trim().regex(/^HX[0-9a-fA-F]{32}$/, 'must be a Twilio Content SID (HX + 32 hex characters)').optional(),
  // e-mail over SMTP: password reset, order confirmation to the customer, new-order alert to the shop
  SMTP_HOST: optional,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: bool.optional(), // default: implicit TLS on port 465, STARTTLS otherwise
  SMTP_USER: optional,
  SMTP_PASS: optional,
  MAIL_FROM: z.string().trim().min(3).max(200).optional(),
  MAIL_REPLY_TO: z.string().trim().max(200).optional(),
  ORDER_ALERT_EMAIL: z.string().trim().max(500).optional(), // one address or a comma-separated list
  CLOUDINARY_CLOUD_NAME: optional,
  CLOUDINARY_API_KEY: optional,
  CLOUDINARY_API_SECRET: optional,
  CLOUDINARY_FOLDER: z.string().trim().regex(/^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/i, 'letters, digits, - _ and / only').max(80).default('videms-gallery/products'),
  SUPABASE_URL: optional,
  SUPABASE_SERVICE_ROLE_KEY: optional,
  SUPABASE_STORAGE_BUCKET: z.string().default('product-images'),
  IMAGE_URL_COPY: bool.default(true), // images added by web address (admin + CSV import) are copied into our storage
  UPLOAD_MAX_MB: z.coerce.number().min(0.1).max(25).default(15),
})

const parsed = schema.safeParse(process.env)
if (!parsed.success) {
  // Report variable names and reasons only, never values.
  const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`)
  console.error(`Invalid environment configuration:\n${lines.join('\n')}`)
  process.exit(1)
}
const env = parsed.data
const isProd = env.NODE_ENV === 'production'
if (isProd && env.PAYMENT_MODE === 'mock') {
  console.error('PAYMENT_MODE=mock is only available outside production.')
  process.exit(1)
}

let jwtSecret = env.JWT_SECRET
const weak = !jwtSecret || jwtSecret.length < 48 || /change-?me|secret|password|example/i.test(jwtSecret)
if (isProd && weak) {
  console.error('JWT_SECRET must be set to a random string of at least 48 characters in production (and must not be a placeholder).')
  process.exit(1)
}
if (!jwtSecret || jwtSecret.length < 32 || /change-?me/i.test(jwtSecret)) {
  // Dev/test only: an ephemeral secret per process. Admin tokens stop working on restart.
  jwtSecret = crypto.randomBytes(48).toString('hex')
}

// Customer access tokens use their own secret (and audience), so an admin token can never be a customer token and vice versa.
// Default: derived from JWT_SECRET with a fixed label; set CUSTOMER_JWT_SECRET / OTP_HASH_SECRET to rotate them independently.
const derive = (label) => crypto.createHmac('sha256', jwtSecret).update(label).digest('hex')
if (env.CUSTOMER_JWT_SECRET && (env.CUSTOMER_JWT_SECRET === jwtSecret || (isProd && env.CUSTOMER_JWT_SECRET.length < 48))) {
  console.error('CUSTOMER_JWT_SECRET must differ from JWT_SECRET and (in production) be at least 48 characters.')
  process.exit(1)
}

const driver = env.DB_DRIVER || (env.DATABASE_URL ? 'pg' : 'pglite')
if (driver === 'pg' && !env.DATABASE_URL) {
  console.error('DB_DRIVER=pg needs DATABASE_URL. Use DB_DRIVER=pglite (npm run dev:local) to run without Supabase.')
  process.exit(1)
}

const trustProxy =
  env.TRUST_PROXY === 'true' ? true : env.TRUST_PROXY === 'false' ? false : Number.isNaN(Number(env.TRUST_PROXY)) ? env.TRUST_PROXY : Number(env.TRUST_PROXY)

// Links in e-mails, canonical URLs, the sitemap and payment redirects are built from STOREFRONT_URL: never guess it in production.
if (isProd && !env.STOREFRONT_URL) {
  console.error('STOREFRONT_URL must be set in production (the public https origin of the shop, e.g. https://www.example.com).')
  process.exit(1)
}

// Juspay: https only. Plain http is accepted for a local test double (localhost / 127.0.0.1) outside production.
let juspayUrl = null
try { juspayUrl = new URL(env.JUSPAY_BASE_URL) } catch { /* reported below */ }
const localHost = (h) => ['localhost', '127.0.0.1', '[::1]'].includes(h)
if (!juspayUrl || !(juspayUrl.protocol === 'https:' || (!isProd && juspayUrl.protocol === 'http:' && localHost(juspayUrl.hostname)))) {
  console.error('JUSPAY_BASE_URL must be an https URL: https://sandbox.juspay.in (test) or https://api.juspay.in (live).')
  process.exit(1)
}

// Built storefront / admin apps served by this process. Tests only serve folders they name explicitly.
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = (value, fallback) => {
  if (value && /^(off|false|0|none)$/i.test(value)) return null
  if (value) return path.resolve(backendDir, value)
  if (env.NODE_ENV === 'test') return null
  const dir = path.resolve(backendDir, fallback)
  return existsSync(path.join(dir, 'index.html')) ? dir : null
}

export const config = {
  env: env.NODE_ENV,
  isProd,
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  db: { driver, url: env.DATABASE_URL, ssl: env.DATABASE_SSL !== 'disable', poolMax: env.DB_POOL_MAX, pgliteDir: env.PGLITE_DIR, seed: env.PGLITE_SEED },
  jwt: { secret: jwtSecret, expiresIn: env.JWT_EXPIRES_IN },
  admin: {
    refreshTtlDays: env.ADMIN_REFRESH_TTL_DAYS,
    origins: (env.ADMIN_ORIGINS || (isProd ? env.STOREFRONT_URL || env.CORS_ORIGINS.split(',')[0] : 'http://localhost:5174'))
      .split(',').map((s) => s.trim()).filter(Boolean),
  },
  bcryptCost: env.BCRYPT_COST,
  customer: {
    jwtSecret: env.CUSTOMER_JWT_SECRET || derive('videm:customer-access:v1'),
    otpSecret: env.OTP_HASH_SECRET || derive('videm:customer-otp:v1'),
    accessTtlSeconds: env.CUSTOMER_ACCESS_TTL_MINUTES * 60,
    refreshTtlDays: env.CUSTOMER_REFRESH_TTL_DAYS,
    lockMaxFails: env.CUSTOMER_LOCK_MAX_FAILS,
    lockMinutes: env.CUSTOMER_LOCK_MINUTES,
    googleClientId: env.GOOGLE_CLIENT_ID,
    otpTtlSeconds: env.OTP_TTL_SECONDS,
    otpResendSeconds: env.OTP_RESEND_SECONDS,
    otpMaxAttempts: env.OTP_MAX_ATTEMPTS,
    otpMaxPerHour: env.OTP_MAX_PER_HOUR,
    resetTtlMinutes: env.RESET_TTL_MINUTES,
  },
  corsOrigins: env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
  storefrontUrl: (env.STOREFRONT_URL || env.CORS_ORIGINS.split(',')[0].trim()).replace(/\/$/, ''),
  trustProxy,
  ipHashSalt: env.IP_HASH_SALT || jwtSecret,
  publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/$/, ''),
  // absolute origin of this API as seen by browsers / Juspay (single-service deploy: the same origin as the shop)
  apiBaseUrl: (env.PUBLIC_BASE_URL || env.STOREFRONT_URL || `http://localhost:${env.PORT}`).replace(/\/$/, ''),
  cookieSecure: isProd || env.COOKIE_SECURE === true,
  web: { storefrontDist: distDir(env.STOREFRONT_DIST, '../frontend/dist'), adminDist: distDir(env.ADMIN_DIST, '../admin/dist') },
  logLevel: env.LOG_LEVEL,
  limits: { login: env.LOGIN_RATE_MAX, order: env.ORDER_RATE_MAX, analytics: env.ANALYTICS_RATE_MAX, general: env.GENERAL_RATE_MAX, customerAuth: env.CUSTOMER_AUTH_RATE_MAX, otp: env.OTP_RATE_MAX },
  paymentMode: env.PAYMENT_MODE === 'mock' || (env.PAYMENT_MODE === 'auto' && !isProd && !(env.JUSPAY_MERCHANT_ID && env.JUSPAY_API_KEY && env.JUSPAY_PAYMENT_PAGE_CLIENT_ID && env.JUSPAY_WEBHOOK_USERNAME && env.JUSPAY_WEBHOOK_PASSWORD))
    ? 'mock'
    : 'juspay',
  juspay: {
    baseUrl: env.JUSPAY_BASE_URL.replace(/\/+$/, ''),
    mode: juspayUrl.hostname === 'api.juspay.in' ? 'live' : 'sandbox',
    merchantId: env.JUSPAY_MERCHANT_ID,
    apiKey: env.JUSPAY_API_KEY,
    clientId: env.JUSPAY_PAYMENT_PAGE_CLIENT_ID,
    webhookUsername: env.JUSPAY_WEBHOOK_USERNAME,
    webhookPassword: env.JUSPAY_WEBHOOK_PASSWORD,
  },
  twilio: {
    sid: env.TWILIO_ACCOUNT_SID, token: env.TWILIO_AUTH_TOKEN, from: env.TWILIO_WHATSAPP_FROM, webhookUrl: env.TWILIO_WEBHOOK_URL,
    otpContentSid: env.TWILIO_OTP_CONTENT_SID, orderContentSid: env.TWILIO_ORDER_CONTENT_SID,
  },
  mail: {
    host: env.SMTP_HOST, port: env.SMTP_PORT, secure: env.SMTP_SECURE ?? env.SMTP_PORT === 465, user: env.SMTP_USER, pass: env.SMTP_PASS,
    from: env.MAIL_FROM, replyTo: env.MAIL_REPLY_TO, alertTo: env.ORDER_ALERT_EMAIL,
  },
  cloudinary: { cloudName: env.CLOUDINARY_CLOUD_NAME, apiKey: env.CLOUDINARY_API_KEY, apiSecret: env.CLOUDINARY_API_SECRET, folder: env.CLOUDINARY_FOLDER },
  supabase: { url: env.SUPABASE_URL?.replace(/\/$/, ''), serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, bucket: env.SUPABASE_STORAGE_BUCKET },
  imageUrlCopy: env.IMAGE_URL_COPY,
  paymentHoldMinutes: env.PAYMENT_HOLD_MINUTES,
  uploadMaxBytes: Math.round(env.UPLOAD_MAX_MB * 1024 * 1024),
}
