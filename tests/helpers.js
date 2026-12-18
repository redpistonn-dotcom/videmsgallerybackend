// Each test file runs in its own process with its own in-memory PGlite database (seeded with db/002_seed.sql).
process.env.NODE_ENV = 'test'
process.env.DB_DRIVER = 'pglite'
process.env.PGLITE_DIR = 'memory'
process.env.JWT_SECRET = 'test-secret-'.padEnd(64, 'x')
process.env.BCRYPT_COST = '4'
process.env.OTP_RESEND_SECONDS ??= '0' // the resend throttle is exercised explicitly by a test file that sets its own value
process.env.OTP_MAX_PER_HOUR ??= '50'
process.env.PROMO_SEND_GAP_MS ??= '0'
process.env.IMAGE_URL_COPY ??= 'false' // tests never download from the internet; tests/remote-images.test.js opts in with a fake fetcher // no pause between promo e-mails in tests
for (const k of ['LOGIN_RATE_MAX', 'ORDER_RATE_MAX', 'ANALYTICS_RATE_MAX', 'GENERAL_RATE_MAX', 'CUSTOMER_AUTH_RATE_MAX', 'OTP_RATE_MAX']) process.env[k] ??= '100000'
// Tests never read backend/.env and never talk to real providers; a test file opts in to fake provider settings via tests/env-*.js
if (process.env.TEST_ALLOW_INTEGRATIONS !== '1') {
  for (const k of ['JUSPAY_MERCHANT_ID', 'JUSPAY_API_KEY', 'JUSPAY_WEBHOOK_SECRET', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_WHATSAPP_FROM', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET',
    // phase 3 BE-B
    'JUSPAY_BASE_URL', 'JUSPAY_PAYMENT_PAGE_CLIENT_ID', 'JUSPAY_WEBHOOK_USERNAME', 'JUSPAY_WEBHOOK_PASSWORD', 'TWILIO_WEBHOOK_URL', 'TWILIO_OTP_CONTENT_SID', 'TWILIO_ORDER_CONTENT_SID',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM', 'MAIL_REPLY_TO', 'ORDER_ALERT_EMAIL']) delete process.env[k]
}

import supertest from 'supertest'

export async function setup() {
  const db = await import('../src/db/index.js')
  await db.initDb()
  const { createApp } = await import('../src/app.js')
  const app = createApp()
  return { app, db, request: supertest(app) }
}

export async function createAdmin(db, { role = 'owner', email = `${role}@test.dev`, password = 'correct-horse-battery' } = {}) {
  const bcrypt = (await import('bcryptjs')).default
  const hash = await bcrypt.hash(password, 4)
  await db.query(`insert into admin_users (email, password_hash, name, role) values ($1,$2,$3,$4) on conflict (lower(email)) do update set password_hash = excluded.password_hash, role = excluded.role`, [email, hash, `Test ${role}`, role])
  return { email, password }
}

export async function login(request, { email, password }) {
  const r = await request.post('/api/admin/auth/login').send({ email, password })
  return r.body.token
}

export const bearer = (t) => ({ Authorization: `Bearer ${t}` })

export const customer = (over = {}) => ({
  zone: 'in', // as the checkout form sends it (until the client's pincode list is loaded)
  customer: { name: 'Asha Rao', phone: '9876543210', email: 'asha@example.com', ...(over.customer || {}) },
  address: { line1: '12 MG Road, Flat 4', city: 'Hyderabad', state: 'Telangana', pincode: '500001', ...(over.address || {}) },
})

// product ids by slug (from the public API, as the storefront would)
export async function ids(request, ...slugs) {
  const out = {}
  for (const s of slugs) out[s] = (await request.get(`/api/products/${s}`)).body.id
  return out
}
