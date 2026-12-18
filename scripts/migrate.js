// Applies db/NNN_*.sql in order, once each (tracked in schema_migrations). Seed files (*_seed.sql) only run with --seed.
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { connect } from './_db.js'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db')
const withSeed = process.argv.includes('--seed')
const files = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort().filter((f) => withSeed || !/_seed\.sql$/.test(f))

const client = connect()
await client.connect()
try {
  await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
  await client.query('alter table schema_migrations enable row level security')
  const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name))
  for (const f of files) {
    if (done.has(f) && !/_seed\.sql$/.test(f)) { console.log('skip   ', f); continue }
    await client.query('begin')
    try {
      await client.query(readFileSync(path.join(dir, f), 'utf8'))
      await client.query('insert into schema_migrations (name) values ($1) on conflict (name) do update set applied_at = now()', [f])
      await client.query('commit')
      console.log('applied', f)
    } catch (e) {
      await client.query('rollback')
      console.error('FAILED ', f, '-', e.message)
      process.exitCode = 1
      break
    }
  }
} finally {
  await client.end()
}
