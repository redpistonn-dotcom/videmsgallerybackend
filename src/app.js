import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { config } from './config.js'
import { query } from './db/index.js'
import { logger } from './lib/logger.js'
import { errorHandler, notFoundHandler } from './middleware/error.js'
import { limiters } from './middleware/rateLimit.js'
import { adminRouter } from './routes/admin/index.js'
import { authRouter } from './routes/public/auth.js'
import { meRouter } from './routes/public/me.js'
import { cartRouter } from './routes/public/cart.js'
import { catalogRouter } from './routes/public/catalog.js'
import { integrationsRouter } from './routes/public/integrations.js'
import { ordersRouter } from './routes/public/orders.js'
import { registerMailSenders } from './services/mailer.js'
import { uploadDir } from './services/storage.js'
import { mountWeb } from './web/spa.js'

// One policy for every response (HTML pages and JSON alike). JSON-LD blocks are data, not scripts, so script-src stays 'self'.
const CSP = {
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", 'https://accounts.google.com/gsi/client'],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://accounts.google.com/gsi/style'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: ["'self'", 'https://accounts.google.com/gsi/'],
    frameSrc: ['https://accounts.google.com/gsi/'],
    frameAncestors: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    objectSrc: ["'none'"],
    ...(config.isProd ? { upgradeInsecureRequests: [] } : {}),
  },
}

export function createApp() {
  const app = express()
  app.set('trust proxy', config.trustProxy)
  app.disable('x-powered-by')
  registerMailSenders() // password-reset e-mails go through SMTP when SMTP_* is configured

  // Images must stay embeddable from the storefront/admin origins (CORP cross-origin). HSTS is sent always (browsers ignore it on http).
  app.use(helmet({
    contentSecurityPolicy: CSP,
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'deny' },
  }))
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Visitor-Id', 'X-VG-Client'],
      credentials: true, // the customer refresh cookie when the storefront calls the API cross-origin (dev / split hosting)
      maxAge: 600,
    }),
  )

  // Request log: method, path (no query string), status, duration. Never headers, bodies or IPs.
  app.use((req, res, next) => {
    const t = Date.now()
    res.on('finish', () => logger.info({ m: req.method, p: req.path, s: res.statusCode, ms: Date.now() - t }, 'req'))
    next()
  })

  app.use(express.json({ limit: '200kb', verify: (req, _res, buf) => { req.rawBody = buf } }))
  app.use(express.urlencoded({ extended: false, limit: '50kb' }))
  app.use('/uploads', express.static(uploadDir, { index: false, dotfiles: 'deny', maxAge: '7d', setHeaders: (res) => res.setHeader('Content-Disposition', 'inline') }))

  app.get('/api/health', async (_req, res) => {
    let db = false
    try { db = (await query('select 1 as ok')).rows[0].ok === 1 } catch { /* reported below */ }
    res.status(db ? 200 : 503).json({ status: db ? 'ok' : 'degraded', db, uptime: Math.round(process.uptime()) })
  })

  app.use('/api', limiters.general)
  app.use('/api/auth', authRouter)
  app.use('/api/me', meRouter)
  app.use('/api', catalogRouter)
  app.use('/api', cartRouter)
  app.use('/api', ordersRouter)
  app.use('/api', integrationsRouter)
  app.use('/api/admin', adminRouter)

  // built storefront + admin (production), sitemap.xml, robots.txt
  mountWeb(app)

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
