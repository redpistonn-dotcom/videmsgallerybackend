// Checks the SMTP_* settings in backend/.env without starting the shop:
//   npm run mail:test                      -> connects and logs in to the SMTP server (sends nothing)
//   npm run mail:test -- you@example.com   -> also sends one plain test message to that address
// Prints only OK / the error code. Passwords, addresses and server replies are never printed.
import nodemailer from 'nodemailer'
const { config } = await import('../src/config.js')

const { host, port, secure, user, pass, from } = config.mail
if (!host || !from) {
  console.error('SMTP not configured: set SMTP_HOST and MAIL_FROM (plus SMTP_USER and SMTP_PASS) in backend/.env')
  process.exit(1)
}
if (user && !pass) {
  console.error('SMTP_USER is set but SMTP_PASS is empty')
  process.exit(1)
}
const t = nodemailer.createTransport({ host, port, secure, auth: user ? { user, pass } : undefined, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 })
try {
  await t.verify()
  console.log(`OK  connected to ${host}:${port} and logged in`)
} catch (e) {
  console.error(`FAILED to connect or log in (${e.code || e.responseCode || 'error'}). Check SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASS.`)
  process.exit(1)
}
const to = process.argv[2]
if (to) {
  try {
    await t.sendMail({ from, to, subject: 'Test e-mail from your shop', text: 'SMTP works. Sign-up and password-reset codes will be delivered like this one.' })
    console.log('OK  test message handed to the mail server; check the inbox (and spam)')
  } catch (e) {
    console.error(`FAILED to send (${e.code || e.responseCode || 'error'}). The sender in MAIL_FROM must be verified with your provider.`)
    process.exit(1)
  }
}
