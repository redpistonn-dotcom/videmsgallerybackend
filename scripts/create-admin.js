// Creates (or resets) an admin login. No default password exists anywhere. Works on both drivers:
//   interactive (recommended): node scripts/create-admin.js --email owner@example.com
//                              -> asks for the password twice, typing hidden; it never appears in shell history or logs
//   Supabase / Postgres : ADMIN_EMAIL=owner@example.com ADMIN_PASSWORD='a-long-passphrase' npm run admin:create
//   local PGlite        : DB_DRIVER=pglite ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run admin:create   (or add --pglite)
if (process.argv.includes('--pglite')) process.env.DB_DRIVER = 'pglite'

import bcrypt from 'bcryptjs'
import readline from 'node:readline'
const { config } = await import('../src/config.js')
const { initDb, query, close } = await import('../src/db/index.js')

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : undefined }

// Reads a line without echoing it (raw TTY); falls back to buffered plain lines when stdin is not a terminal (piped input).
let rl, lines
async function readHidden(prompt) {
  const { stdin, stdout } = process
  if (!stdin.isTTY) {
    if (!rl) { rl = readline.createInterface({ input: stdin }); lines = rl[Symbol.asyncIterator]() }
    stdout.write(prompt)
    const { value = '' } = await lines.next()
    stdout.write('\n')
    return value.replace(/\r$/, '')
  }
  return new Promise((resolve) => {
    stdout.write(prompt)
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8')
    let value = ''
    const stop = () => { stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause() }
    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { stop(); stdout.write('\n'); resolve(value); return }
        if (ch === '\u0003') { stop(); stdout.write('\nCancelled. Nothing was changed.\n'); process.exit(130) }
        if (ch === '\u007f' || ch === '\b') { if (value) { value = value.slice(0, -1); stdout.write('\b \b') } continue }
        if (ch >= ' ') { value += ch; stdout.write('*') }
      }
    }
    stdin.on('data', onData)
  })
}

const email = (arg('email') || process.env.ADMIN_EMAIL || '').trim().toLowerCase()
let password = process.env.ADMIN_PASSWORD || ''
const name = arg('name') || process.env.ADMIN_NAME || 'Owner'
const role = arg('role') || process.env.ADMIN_ROLE || 'owner'

if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { console.error('Set ADMIN_EMAIL (or --email) to a valid email.'); process.exit(1) }
if (!password) {
  console.log(`Creating the admin login for ${email}. Use 12 or more characters; a short phrase is easiest to remember.`)
  password = await readHidden('New admin password: ')
  if (password.length >= 12 && password !== await readHidden('Type it again: ')) { console.error('The two passwords do not match. Nothing was changed.'); process.exit(1) }
  rl?.close()
}
if (password.length < 12) { console.error('The password must be at least 12 characters. Nothing was changed.'); process.exit(1) }
if (!['owner', 'admin', 'staff'].includes(role)) { console.error('ADMIN_ROLE must be owner, admin or staff.'); process.exit(1) }

const hash = await bcrypt.hash(password, Math.max(config.bcryptCost, 10))
try {
  await initDb()
  await query(
    `insert into admin_users (email, password_hash, name, role) values ($1,$2,$3,$4)
     on conflict (lower(email)) do update set password_hash = excluded.password_hash, name = excluded.name, role = excluded.role, failed_logins = 0, locked_until = null, is_active = true`,
    [email, hash, name, role])
  console.log(`Admin ready: ${email} (${role}) on ${config.db.driver}`)
} catch (e) {
  console.error('Could not create the admin:', e.code || '', String(e.message).replace(/postgres(ql)?:\/\/\S+/gi, '[redacted-url]'))
  process.exitCode = 1
} finally {
  await close()
}
