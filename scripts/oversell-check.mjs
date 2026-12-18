// Real-Postgres concurrency check: can two shoppers buy the last unit? (PGlite serialises transactions, so only a real
// server with a connection pool proves the row locks work.)
//
//   DATABASE_URL=postgres://user:pass@localhost:5432/postgres node scripts/oversell-check.mjs [--orders 25]
//
// Safety: refuses any host other than localhost / 127.0.0.1 / ::1. Never reads backend/.env. Creates a throw-away database
// (vg_oversell_<timestamp>) on that server, applies every db/*.sql migration (seed included), sets one product's stock to 1,
// fires N concurrent POST /api/orders through the real app (pg driver, pool > 1), checks: exactly one 201, the rest 409,
// stock never negative, ledger consistent. Drops the database at the end. Exit code 0 = pass.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const N = Number(process.argv[process.argv.indexOf('--orders') + 1]) || 25
const admin = process.env.DATABASE_URL
if (!admin) { console.error('Set DATABASE_URL to a LOCAL Postgres (postgres://user:pass@localhost:5432/postgres).'); process.exit(2) }
const url = new URL(admin)
if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)) {
  console.error('Refusing to run: DATABASE_URL must point at localhost / 127.0.0.1 (this script creates and drops a database).')
  process.exit(2)
}

const dbDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db')
const name = `vg_oversell_${Date.now()}`
const target = new URL(admin)
target.pathname = `/${name}`

const root = new pg.Client({ connectionString: admin, ssl: false })
await root.connect()
await root.query(`create database ${name} encoding 'UTF8' template template0`)
console.log(`created database ${name}`)

let failed = false
try {
  // migrations, in order, on the fresh database
  const c = new pg.Client({ connectionString: target.toString(), ssl: false })
  await c.connect()
  for (const f of readdirSync(dbDir).filter((x) => /^\d+_.*\.sql$/.test(x)).sort()) {
    await c.query(readFileSync(path.join(dbDir, f), 'utf8'))
    console.log(`applied ${f}`)
  }
  const p = (await c.query(`select p.id, p.slug from products p join inventory i on i.product_id = p.id where p.status = 'active' order by p.sku limit 1`)).rows[0]
  await c.query(`update inventory set qty_on_hand = 1, qty_reserved = 0 where product_id = $1`, [p.id])
  await c.end()

  // the real app on the pg driver (NODE_ENV=test: dotenv never loads backend/.env)
  Object.assign(process.env, {
    NODE_ENV: 'test', DB_DRIVER: 'pg', DATABASE_URL: target.toString(), DATABASE_SSL: 'disable', DB_POOL_MAX: '10',
    JWT_SECRET: 'oversell-check-'.padEnd(64, 'x'), ORDER_RATE_MAX: '100000', GENERAL_RATE_MAX: '100000', LOG_LEVEL: 'silent',
  })
  const db = await import('../src/db/index.js')
  await db.initDb()
  const { createApp } = await import('../src/app.js')
  const request = (await import('supertest')).default(createApp())

  const body = (i) => ({
    zone: 'in',
    customer: { name: `Load Tester ${i}`, phone: `9${String(800000000 + i).padStart(9, '0')}` },
    address: { line1: `${i} Concurrency Road`, city: 'Hyderabad', state: 'Telangana', pincode: '500001' },
    items: [{ type: 'product', productId: p.id, qty: 1 }],
  })
  const t0 = Date.now()
  const res = await Promise.all(Array.from({ length: N }, (_, i) => request.post('/api/orders').send(body(i))))
  const ms = Date.now() - t0
  const by = {}
  for (const r of res) by[r.status] = (by[r.status] || 0) + 1
  const codes = [...new Set(res.filter((r) => r.status !== 201).map((r) => r.body?.error?.code))]
  const inv = (await db.query(`select qty_on_hand, qty_reserved from inventory where product_id = $1`, [p.id])).rows[0]
  const orders = (await db.query(`select count(*)::int n from orders o join order_items i on i.order_id = o.id where i.product_id = $1`, [p.id])).rows[0].n
  const ledger = (await db.query(`select count(*)::int n, count(distinct order_id)::int orders from inventory_movements where product_id = $1 and reason = 'reserve'`, [p.id])).rows[0]
  await db.close()

  console.log(JSON.stringify({ product: p.slug, concurrentOrders: N, ms, statuses: by, errorCodes: codes, inventory: inv, ordersForProduct: orders, reserveLedger: ledger }))
  const checks = {
    'exactly one order succeeded': by[201] === 1,
    'every other order got 409': (by[409] || 0) === N - 1,
    'stock never negative': inv.qty_on_hand >= 0 && inv.qty_reserved >= 0 && inv.qty_reserved <= inv.qty_on_hand,
    'one unit reserved': inv.qty_reserved === 1,
    'one order row for the product': orders === 1,
    'ledger: one reserve movement, for that order': ledger.n === 1 && ledger.orders === 1,
  }
  for (const [k, v] of Object.entries(checks)) { console.log(`${v ? 'PASS' : 'FAIL'}  ${k}`); if (!v) failed = true }
} catch (e) {
  failed = true
  console.error('oversell check error:', e.message)
} finally {
  await root.query(`drop database if exists ${name} with (force)`)
  await root.end()
  console.log(`dropped database ${name}`)
}
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS')
process.exit(failed ? 1 : 0)
