// Schema linter. Applies every db/*.sql file to a throw-away in-memory PGlite database and fails (exit 1) when the
// result breaks the project's database rules (backend/docs/DATABASE.md, "Conventions and lint rules").
//   npm run db:lint          standalone
//   npm run db:check         also runs this on the database it just built (see check-schema.mjs)
// It only reads the catalog, so it can be pointed at any PGlite/pg-like object exposing query(sql) -> { rows }.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

// ---- explicit, justified exceptions (everything else must pass) -------------------------------------------------
// Natural text keys that are deliberate: small reference / configuration tables whose key IS the business identifier.
const TEXT_PK_ALLOWED = {
  schema_migrations: 'file name is the identity of a migration',
  settings: 'key/value store, the key is the identity',
  delivery_zone_pincodes: 'a pincode maps to at most one zone: the pincode is the natural key',
  order_statuses: 'reference data, code is stored in orders.status',
  payment_statuses: 'reference data, code is stored in orders.payment_status',
  order_status_transitions: 'composite natural key of two status codes',
}
// Foreign keys that intentionally have no covering index (table.column list -> reason).
const FK_INDEX_EXEMPT = {
  'order_status_history.to_status': 'reference rows are immutable and never deleted; an index on a low-cardinality column of an append-only log is pure write cost',
  'order_status_history.from_status,to_status': 'same as above (composite FK to order_status_transitions)',
  'order_status_transitions.to_status': 'tiny reference table (11 rows)',
}

const q = async (db, sql) => (await db.query(sql)).rows

export async function lintDatabase(db) {
  const errors = []
  const warnings = []
  const err = (rule, msg) => errors.push(`[${rule}] ${msg}`)
  const warn = (rule, msg) => warnings.push(`[${rule}] ${msg}`)

  const tables = await q(db, `select c.oid, c.relname, c.relrowsecurity, c.relkind from pg_class c
                              where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p') order by 1`)
  const views = await q(db, `select c.oid, c.relname, c.reloptions from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'v' order by 2`)
  const tname = new Map(tables.map((t) => [Number(t.oid), t.relname]))

  // 1 + 2: primary keys, RLS
  const pks = await q(db, `select conrelid::oid::int8 as rel, conname, conkey from pg_constraint where connamespace = 'public'::regnamespace and contype = 'p'`)
  const hasPk = new Set(pks.map((p) => Number(p.rel)))
  for (const t of tables) {
    if (!hasPk.has(Number(t.oid))) err('pk', `table ${t.relname} has no primary key`)
    if (!t.relrowsecurity) err('rls', `table ${t.relname} does not have row level security enabled`)
  }

  // column catalogue
  const cols = await q(db, `select a.attrelid::oid::int8 as rel, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull
                            from pg_attribute a join pg_class c on c.oid = a.attrelid
                            where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v') and a.attnum > 0 and not a.attisdropped`)
  const colName = (rel, num) => cols.find((c) => Number(c.rel) === Number(rel) && Number(c.attnum) === Number(num))?.attname
  const relName = (rel) => tname.get(Number(rel)) || views.find((v) => Number(v.oid) === Number(rel))?.relname

  // 9: text primary keys
  for (const p of pks) {
    const t = tname.get(Number(p.rel))
    const keyCols = (p.conkey || []).map((n) => cols.find((c) => Number(c.rel) === Number(p.rel) && Number(c.attnum) === Number(n)))
    if (keyCols.some((c) => c && c.type === 'text') && !TEXT_PK_ALLOWED[t]) err('text-pk', `table ${t} has a text primary key (${keyCols.map((c) => c.attname).join(',')}); use uuid/bigint or justify it in TEXT_PK_ALLOWED`)
  }

  // 8: timestamp without time zone (tables and views)
  for (const c of cols) {
    if (/^timestamp(\(\d+\))? without time zone$/.test(c.type)) err('timestamp', `${relName(c.rel)}.${c.attname} is "${c.type}"; use timestamptz`)
  }

  // 4: naming standard
  const cons = await q(db, `select c.oid::int8 as oid, c.conname, c.contype, c.conrelid::int8 as rel, c.conkey, c.convalidated, c.conindid::int8 as idx
                            from pg_constraint c where c.connamespace = 'public'::regnamespace and c.contype in ('p','f','u','c','x')`)
  for (const c of cons) {
    const t = relName(c.rel)
    if (!t) continue
    const keyNames = (c.conkey || []).map((n) => colName(c.rel, n))
    if (c.conname.length >= 63) err('naming', `constraint name ${c.conname} is 63 characters: PostgreSQL silently truncates longer names`)
    if (c.contype === 'p' && c.conname !== `pk_${t}`) err('naming', `primary key of ${t} is "${c.conname}", expected pk_${t}`)
    if (c.contype === 'f' && c.conname !== `fk_${t}__${keyNames.join('_')}`) err('naming', `foreign key "${c.conname}" on ${t}(${keyNames}) should be fk_${t}__${keyNames.join('_')}`)
    if (c.contype === 'u' && !c.conname.startsWith(`uq_${t}__`)) err('naming', `unique constraint "${c.conname}" on ${t} should start with uq_${t}__`)
    if (c.contype === 'c' && !c.conname.startsWith(`ck_${t}__`)) err('naming', `CHECK constraint "${c.conname}" on ${t} is unnamed or mis-named; expected ck_${t}__<rule>`)
    if (!c.convalidated) warn('not-valid', `constraint ${t}.${c.conname} is NOT VALID: legacy rows violate it, fix the data then VALIDATE CONSTRAINT`)
  }

  const idx = await q(db, `select i.indexrelid::int8 as oid, ic.relname as name, i.indrelid::int8 as rel, i.indisunique, i.indisvalid, i.indnkeyatts,
                                  i.indkey::int2[] as keys, pg_get_expr(i.indpred, i.indrelid) as pred, pg_get_expr(i.indexprs, i.indrelid) as exprs, am.amname,
                                  pg_get_indexdef(i.indexrelid) as def
                           from pg_index i join pg_class ic on ic.oid = i.indexrelid join pg_class tc on tc.oid = i.indrelid join pg_am am on am.oid = ic.relam
                           where tc.relnamespace = 'public'::regnamespace and tc.relkind in ('r','p')`)
  const constraintIdx = new Set(cons.filter((c) => c.idx && Number(c.idx) !== 0).map((c) => Number(c.idx)))
  for (const i of idx) {
    const t = relName(i.rel)
    if (i.name.length >= 63) err('naming', `index name ${i.name} is 63 characters: PostgreSQL silently truncates longer names`)
    if (!i.indisvalid) err('index', `index ${i.name} is invalid`)
    if (constraintIdx.has(Number(i.oid))) continue // named through its constraint
    const prefix = i.indisunique ? 'uq_' : 'ix_'
    if (!i.name.startsWith(`${prefix}${t}__`)) err('naming', `${i.indisunique ? 'unique ' : ''}index "${i.name}" on ${t} should start with ${prefix}${t}__`)
  }

  // duplicate / redundant indexes
  const byTable = new Map()
  for (const i of idx) byTable.set(Number(i.rel), [...(byTable.get(Number(i.rel)) || []), i])
  for (const [rel, list] of byTable) {
    const sig = (i) => `${i.amname}|${(i.keys || []).slice(0, i.indnkeyatts).join(',')}|${i.pred || ''}|${i.exprs || ''}|${i.indisunique}`
    const seen = new Map()
    for (const i of list) {
      const s = sig(i)
      if (seen.has(s) && !/ include /i.test(i.def) && !/ include /i.test(seen.get(s).def)) err('duplicate-index', `indexes ${seen.get(s).name} and ${i.name} on ${relName(rel)} are identical`)
      seen.set(s, i)
    }
    for (const a of list) for (const b of list) {
      if (a === b || a.amname !== 'btree' || b.amname !== 'btree' || a.indisunique || a.exprs || b.exprs || (a.pred || '') !== (b.pred || '')) continue
      const ka = (a.keys || []).slice(0, a.indnkeyatts)
      const kb = (b.keys || []).slice(0, b.indnkeyatts)
      if (ka.length < kb.length && ka.every((k, n) => k === kb[n])) warn('redundant-index', `index ${a.name} on ${relName(rel)} is a leading prefix of ${b.name}`)
    }
  }

  // 3: every FK has a covering index (leading key columns = FK columns; partial only when WHERE col IS NOT NULL)
  const exemptCovered = new Set(Object.keys(FK_INDEX_EXEMPT))
  for (const c of cons.filter((x) => x.contype === 'f')) {
    const t = relName(c.rel)
    const fkCols = (c.conkey || []).map((n) => colName(c.rel, n))
    const key = `${t}.${fkCols.join(',')}`
    const covered = (byTable.get(Number(c.rel)) || []).some((i) => {
      if (!i.indisvalid || i.amname !== 'btree') return false
      const lead = (i.keys || []).slice(0, fkCols.length).map((n) => colName(c.rel, n))
      if (lead.length !== fkCols.length || !fkCols.every((f) => lead.includes(f))) return false
      if (!i.pred) return true
      return fkCols.length === 1 && new RegExp(`^\\(?${fkCols[0]} IS NOT NULL\\)?$`).test(i.pred)
    })
    if (!covered && !exemptCovered.has(key)) err('fk-index', `foreign key ${c.conname} (${key}) has no covering index`)
  }

  // 5: comments on every table, column, view and function
  const comments = await q(db, `select c.relname, a.attname, d.description as col_comment, t.description as table_comment, c.relkind
                                from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
                                left join pg_description d on d.objoid = c.oid and d.objsubid = a.attnum and d.classoid = 'pg_class'::regclass
                                left join pg_description t on t.objoid = c.oid and t.objsubid = 0 and t.classoid = 'pg_class'::regclass
                                where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v')`)
  const seenRel = new Set()
  for (const c of comments) {
    if (!seenRel.has(c.relname)) { seenRel.add(c.relname); if (!c.table_comment) err('comment', `${c.relkind === 'v' ? 'view' : 'table'} ${c.relname} has no comment`) }
    if (c.relkind !== 'v' && !c.col_comment) err('comment', `column ${c.relname}.${c.attname} has no comment`)
  }

  // 6: views are security_invoker
  for (const v of views) {
    if (!(v.reloptions || []).includes('security_invoker=true')) err('view', `view ${v.relname} is not WITH (security_invoker = true)`)
    if (!v.relname.startsWith('v_')) err('naming', `view ${v.relname} should start with v_`)
  }

  // functions and triggers
  const fns = await q(db, `select p.proname, p.prosecdef, p.proconfig, d.description from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                           left join pg_description d on d.objoid = p.oid and d.classoid = 'pg_proc'::regclass
                           where n.nspname = 'public' and p.prokind = 'f' and not exists (select 1 from pg_depend x where x.objid = p.oid and x.deptype = 'e')`)
  for (const f of fns) {
    if (f.prosecdef) err('function', `function ${f.proname} is SECURITY DEFINER`)
    if (!(f.proconfig || []).some((c) => c.startsWith('search_path='))) err('function', `function ${f.proname} has no fixed search_path`)
    if (!f.proname.startsWith('fn_')) err('naming', `function ${f.proname} should start with fn_`)
    if (!f.description) err('comment', `function ${f.proname} has no comment`)
  }
  const trgs = await q(db, `select t.tgname, c.relname, p.proname from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
                            where c.relnamespace = 'public'::regnamespace and not t.tgisinternal`)
  for (const t of trgs) if (!t.tgname.startsWith('trg_')) err('naming', `trigger ${t.tgname} on ${t.relname} should start with trg_`)

  // 10: updated_at trigger on every table that has the column
  for (const t of tables) {
    const hasCol = cols.some((c) => Number(c.rel) === Number(t.oid) && c.attname === 'updated_at')
    if (hasCol && !trgs.some((x) => x.relname === t.relname && x.proname === 'fn_set_updated_at')) err('updated-at', `table ${t.relname} has updated_at but no fn_set_updated_at trigger`)
  }

  // Supabase exposure: anon / authenticated / PUBLIC must hold nothing
  const roles = (await q(db, `select rolname from pg_roles where rolname in ('anon','authenticated')`)).map((r) => r.rolname)
  if (roles.length) {
    const grants = await q(db, `select grantee, table_name, privilege_type from information_schema.role_table_grants
                                where table_schema = 'public' and grantee in ('anon','authenticated','PUBLIC')`)
    for (const g of grants) err('privilege', `${g.grantee} has ${g.privilege_type} on ${g.table_name}`)
  }
  const publicGrants = await q(db, `select c.relname from pg_class c, aclexplode(c.relacl) a
                                    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','S') and a.grantee = 0`)
  for (const g of publicGrants) err('privilege', `PUBLIC has privileges on ${g.relname}`)

  if (!(await q(db, `select 1 from pg_event_trigger where evtname = 'trg_ddl__enable_rls'`)).length)
    warn('event-trigger', 'event trigger trg_ddl__enable_rls is not installed (allowed where the role may not create event triggers); this linter is then the only guard against tables without RLS')

  return { errors, warnings, stats: { tables: tables.length, views: views.length, constraints: cons.length, indexes: idx.length, functions: fns.length, triggers: trgs.length } }
}

export function printLint({ errors, warnings, stats }, log = console.log) {
  log(`Schema lint: ${stats.tables} tables, ${stats.views} views, ${stats.constraints} constraints, ${stats.indexes} indexes, ${stats.triggers} triggers, ${stats.functions} functions`)
  for (const w of warnings) log('  ! ' + w)
  for (const e of errors) log('  ✗ ' + e)
  log(errors.length ? `${errors.length} lint error(s)` : '  ✓ no lint errors')
  return errors.length === 0
}

export async function applyAllMigrations(db, dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db')) {
  const files = readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort()
  for (const f of files) await db.exec(readFileSync(path.join(dir, f), 'utf8'))
  return files
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const db = new PGlite() // in memory: nothing is written to disk and no real database is touched
  await applyAllMigrations(db)
  const ok = printLint(await lintDatabase(db))
  await db.close()
  process.exit(ok ? 0 : 1)
}
