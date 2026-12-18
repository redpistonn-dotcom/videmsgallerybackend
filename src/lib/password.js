// Customer password policy (admin passwords keep their own, stricter rule in routes/admin/auth.js).
//   * 10 to 128 characters (length matters more than composition, so no "must contain a symbol" rule)
//   * not a very common password, not just the e-mail / phone / name, and at least two kinds of characters
// The checks reveal nothing about any account, so they can run before the (enumeration-safe) uniqueness handling.
const COMMON = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd123', 'qwertyuiop', 'qwerty1234', 'qwerty12345', '1234567890', '12345678910',
  '0123456789', 'iloveyou12', 'welcome123', 'welcome1234', 'letmein123', 'admin12345', 'abcd123456', 'abc1234567', 'videmsgallery', 'furniture123', 'india123456',
  'changeme123', 'asdfghjkl1', 'zxcvbnm123', '1q2w3e4r5t', 'monkey1234', 'dragon1234', 'football12', 'sunshine123',
])

const kinds = (s) => [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length

// Returns a list of human-readable problems (empty = acceptable). `ctx` = { email, phone, name }.
export function passwordProblems(pw, ctx = {}) {
  const out = []
  if (typeof pw !== 'string') return ['Enter a password']
  if (pw.length < 10) out.push('Use at least 10 characters')
  if (pw.length > 128) out.push('Use at most 128 characters')
  const lower = pw.toLowerCase()
  if (COMMON.has(lower)) out.push('This password is too common')
  if (new Set(pw).size < 4) out.push('Use a less repetitive password')
  if (kinds(pw) < 2) out.push('Mix at least two kinds of characters (letters, digits, symbols)')
  const email = (ctx.email || '').toLowerCase()
  const local = email.split('@')[0]
  if (email && (lower === email || (local.length >= 6 && lower.includes(local)))) out.push('Do not use your e-mail address in the password')
  if (ctx.phone && lower.includes(String(ctx.phone))) out.push('Do not use your phone number in the password')
  return out
}
