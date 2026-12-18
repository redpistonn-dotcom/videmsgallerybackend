// One interface over two drivers:  query(text, params) · tx(async (q) => ...) · close()
//   DB_DRIVER=pg      -> pg.Pool (Supabase / any Postgres, TLS on)
//   DB_DRIVER=pglite  -> embedded Postgres (WASM) persisted in .data/pglite, or in memory for tests
// Always parameterised SQL ($1, $2 ...). int8 and numeric are returned as JS numbers by both drivers.
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../config.js'

const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../db')
const backendDir = path.resolve(dbDir, '..')

let impl = null

const norm = (r) => ({ rows: r.rows, rowCount: r.rowCount ?? r.affectedRows ?? r.rows.length })

async function createPg() {
  const pg = (await import('pg')).default
  pg.types.setTypeParser(20, (v) => Number(v)) // int8
  pg.types.setTypeParser(1700, (v) => Number(v)) // numeric
  pg.types.setTypeParser(1082, (v) => v) // date stays 'YYYY-MM-DD'
  const pool = new pg.Pool({
    connectionString: config.db.url,
    ssl: config.db.ssl ? { rejectUnauthorized: false } : false,
    max: config.db.poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  })
  pool.on('error', () => {}) // idle client errors must not crash the process
  return {
    driver: 'pg',
    query: async (text, params = []) => norm(await pool.query(text, params)),
    exec: async (text) => { await pool.query(text) },
    tx: async (fn) => {
      const c = await pool.connect()
      try {
        await c.query('begin')
        const out = await fn(async (text, params = []) => norm(await c.query(text, params)))
        await c.query('commit')
        return out
      } catch (e) {
        try { await c.query('rollback') } catch { /* connection already gone */ }
        throw e
      } finally {
        c.release()
      }
    },
    close: () => pool.end(),
  }
}

async function createPglite() {
  const { PGlite } = await import('@electric-sql/pglite')
  const opts = { parsers: { 20: (v) => Number(v), 1700: (v) => Number(v), 1082: (v) => v } }
  let db
  if (config.db.pgliteDir === 'memory') db = new PGlite(opts)
  else {
    const dir = path.resolve(backendDir, config.db.pgliteDir)
    mkdirSync(dir, { recursive: true })
    db = new PGlite(dir, opts)
  }
  await db.waitReady
  return {
    driver: 'pglite',
    query: async (text, params = []) => norm(await db.query(text, params)),
    exec: async (text) => { await db.exec(text) },
    // PGlite runs one transaction at a time (its own mutex), so concurrent callers queue up.
    tx: (fn) => db.transaction(async (t) => fn(async (text, params = []) => norm(await t.query(text, params)))),
    close: () => db.close(),
  }
}

// Applies db/NNN_*.sql once each (tracked in schema_migrations). The seed only runs on a brand-new PGlite database.
async function migratePglite(d) {
  await d.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
  const done = new Set((await d.query('select name from schema_migrations')).rows.map((r) => r.name))
  const fresh = done.size === 0
  const files = readdirSync(dbDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()
  for (const f of files) {
    const isSeed = /_seed\.sql$/.test(f)
    if (done.has(f)) continue
    if (isSeed && !(fresh && config.db.seed)) continue
    await d.exec(readFileSync(path.join(dbDir, f), 'utf8'))
    await d.query('insert into schema_migrations (name) values ($1) on conflict do nothing', [f])
  }
}

export async function initDb() {
  if (impl) return impl
  impl = config.db.driver === 'pg' ? await createPg() : await createPglite()
  if (impl.driver === 'pglite') await migratePglite(impl)
  else await impl.query('select 1') // fail fast if the connection is wrong
  return impl
}

const need = () => {
  if (!impl) throw new Error('Database not initialised: call initDb() first')
  return impl
}
export const query = (text, params) => need().query(text, params)
export const tx = (fn) => need().tx(fn)
export const close = async () => {
  if (impl) {
    const i = impl
    impl = null
    await i.close()
  }
}
export const driver = () => impl?.driver
