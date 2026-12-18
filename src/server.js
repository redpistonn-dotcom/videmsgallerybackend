// `node src/server.js [--pglite]`   (--pglite = embedded Postgres in .data/pglite, no Supabase needed)
if (process.argv.includes('--pglite')) process.env.DB_DRIVER = 'pglite'

const { config } = await import('./config.js')
const { initDb, close } = await import('./db/index.js')
const { createApp } = await import('./app.js')
const { logger } = await import('./lib/logger.js')

// Embedded PGlite applies pending SQL migrations before the API starts listening.
try {
  const db = await initDb()
  const app = createApp()
  const server = app.listen(config.port, () => logger.info({ port: server.address().port, env: config.env, db: db.driver }, 'API listening'))
  const { startOrderExpiry } = await import('./services/orderExpiry.js')
  startOrderExpiry() // cancel orders left unpaid for PAYMENT_HOLD_MINUTES and release their stock
  const shutdown = async () => {
    server.close(async () => { await close(); process.exit(0) })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} catch (e) {
  // message only: connection errors must never be able to print a connection string
  console.error('Failed to start:', e.code || '', String(e.message).replace(/postgres(ql)?:\/\/\S+/gi, '[redacted-url]'))
  process.exit(1)
}
