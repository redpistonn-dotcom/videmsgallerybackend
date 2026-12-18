// Strict schemas for the settings the admin edits (store, home, invoice) and the public shapes the storefront prints.
// Other keys (delivery, showroom, ...) stay free-form JSON. Empty optional text is stored as '' (form-friendly) and never published.
import { z } from 'zod'
import { AppError } from '../lib/errors.js'
import { DEFAULT_GST_RATE, DEFAULT_HSN, DEFAULT_INVOICE_PREFIX, GSTIN_RE, GST_RATES, gstState } from '../lib/gst.js'

const clean = (v) => (v === null ? '' : typeof v === 'string' ? v.trim() : v)
const isHttpsUrl = (v) => {
  if (/\s/.test(v)) return false
  try { const u = new URL(v); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password } catch { return false }
}
const isSitePath = (v) => v.startsWith('/') && !v.startsWith('//') && !/[\s\\]/.test(v)

// optional text field: null / missing-ness preserved as '' / undefined; non-empty values must pass `test`
const text = (max, test, message, pre = clean) =>
  z.preprocess(pre, z.string(`Expected text`).max(max, `At most ${max} characters`).refine((v) => v === '' || !test || test(v), message)).optional()

const phoneText = text(20, (v) => /^[1-9]\d{9}$/.test(v), 'Enter a 10-digit Indian phone number',
  (v) => (typeof v === 'string' ? v.trim().replace(/[\s().-]/g, '').replace(/^\+?91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '') : clean(v)))
const urlText = text(500, isHttpsUrl, 'Must be a full https:// link')
const emailText = text(254, (v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'Enter a valid e-mail address', (v) => (typeof v === 'string' ? v.trim().toLowerCase() : clean(v)))
const stateText = text(60, (v) => !!gstState(v), 'Unknown Indian state or union territory',
  (v) => { const c = clean(v); return (typeof c === 'string' && c && gstState(c)?.name) || c }) // stored in canonical spelling
const pincodeText = text(6, (v) => /^[1-9][0-9]{5}$/.test(v), 'Enter a valid 6-digit pincode')

export const storeSchema = z.object({
  name: z.string('Store name is required').trim().min(1, 'Store name is required').max(100, 'At most 100 characters'),
  tagline: text(160),
  phone: phoneText,
  whatsapp: phoneText,
  email: emailText,
  address: z.object({ line1: text(200), line2: text(200), city: text(100), state: stateText, pincode: pincodeText }).strict().nullable().optional(),
  mapUrl: urlText,
  hours: text(500),
  social: z.object({ instagram: urlText, facebook: urlText, youtube: urlText, pinterest: urlText }).strict().nullable().optional(),
  currency: z.literal('INR').optional(), // seeded value; the shop sells in rupees only
}).strict()

export const homeSchema = z.object({
  announcement: z.object({
    text: text(120),
    href: text(300, (v) => isSitePath(v) || isHttpsUrl(v), 'Use a path on this site (/shop) or a full https:// link'),
    active: z.boolean(),
  }).strict().refine((a) => !a.active || !!a.text, { message: 'Text is required while the announcement is active', path: ['text'] }).nullable().optional(),
  offerChips: z.array(z.object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,20}$/, '1-20 letters or digits'),
    title: z.string().trim().min(1, 'Required').max(40, 'At most 40 characters'),
    note: text(80),
  }).strict()).max(6, 'At most 6 offer chips').optional(),
  trust: z.array(z.string().trim().min(1, 'Required').max(40, 'At most 40 characters')).max(4, 'At most 4 trust points').optional(),
}).strict()

export const invoiceSchema = z.object({
  legalName: text(200),
  gstin: text(20, (v) => GSTIN_RE.test(v), 'GSTIN must be 15 characters, e.g. 36ABCDE1234F1Z5', (v) => (typeof v === 'string' ? v.trim().toUpperCase() : clean(v))),
  address: text(500),
  stateName: stateText,
  stateCode: text(2, (v) => !!gstState(v) && /^\d{2}$/.test(v), 'Unknown 2-digit GST state code'),
  defaultGstRate: z.number().refine((n) => GST_RATES.includes(n), `One of ${GST_RATES.join(', ')}`).optional(),
  defaultHsn: text(8, (v) => /^\d{4,8}$/.test(v), 'HSN code: 4-8 digits'),
  // GST rule 46(b): an invoice number has at most 16 characters; "VG/2026-27/00001" is exactly 16
  invoicePrefix: text(10, (v) => /^[A-Z0-9]{1,2}$/.test(v), '1-2 letters or digits (a GST invoice number is limited to 16 characters)', (v) => (typeof v === 'string' ? v.trim().toUpperCase() : clean(v))),
  footerNote: text(500),
}).strict().superRefine((s, ctx) => {
  const byName = s.stateName ? gstState(s.stateName) : null
  const byCode = s.stateCode ? gstState(s.stateCode) : null
  if (byName && byCode && byName.code !== byCode.code) ctx.addIssue({ code: 'custom', path: ['stateCode'], message: `${byName.name} has GST state code ${byName.code}` })
  const code = (byName || byCode)?.code
  if (s.gstin && code && s.gstin.slice(0, 2) !== code) ctx.addIssue({ code: 'custom', path: ['gstin'], message: `A GSTIN registered in this state starts with ${code}` })
}).transform((s) => {
  const st = gstState(s.stateName) || gstState(s.stateCode)
  return st ? { ...s, stateName: st.name, stateCode: st.code } : s
})

const SCHEMAS = { store: storeSchema, home: homeSchema, invoice: invoiceSchema }

/** Validates the keys that have a schema (others pass through). Throws 400 VALIDATION_ERROR with paths like settings.store.phone. */
export function validateSettings(settings) {
  const out = { ...settings }
  const issues = []
  for (const [k, schema] of Object.entries(SCHEMAS)) {
    if (!(k in settings)) continue
    const r = schema.safeParse(settings[k])
    if (r.success) out[k] = r.data
    else issues.push(...r.error.issues.map((i) => ({ path: ['settings', k, ...i.path].join('.'), message: i.message })))
  }
  if (issues.length) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', issues)
  return out
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// copy of the listed keys whose values are non-empty (strings trimmed); nested objects the same way; empty objects dropped
function pick(v, keys) {
  if (!isObj(v)) return undefined
  const out = {}
  for (const [k, sub] of Object.entries(keys)) {
    const x = sub ? pick(v[k], sub) : typeof v[k] === 'string' ? v[k].trim() : v[k]
    if (x !== undefined && x !== null && x !== '' && !(isObj(x) && !Object.keys(x).length)) out[k] = x
  }
  return out
}

/** Public store info: only filled-in fields (the storefront hides what is missing, never invents it). */
export const publicStore = (store) => pick(store, {
  name: null, tagline: null, phone: null, whatsapp: null, email: null, mapUrl: null, hours: null, currency: null,
  address: { line1: null, line2: null, city: null, state: null, pincode: null },
  social: { instagram: null, facebook: null, youtube: null, pinterest: null },
}) || {}

/** Public home content: the announcement only while active; offer chips and trust points as entered. */
export function publicHome(home) {
  const h = isObj(home) ? home : {}
  const a = isObj(h.announcement) && h.announcement.active === true && h.announcement.text ? h.announcement : null
  return {
    announcement: a ? { text: a.text, href: a.href || null } : null,
    offerChips: (Array.isArray(h.offerChips) ? h.offerChips : []).filter(isObj).map((c) => ({ code: c.code, title: c.title, note: c.note || null })),
    trust: (Array.isArray(h.trust) ? h.trust : []).filter((t) => typeof t === 'string' && t),
  }
}

export async function loadSettings(q, keys) {
  const { rows } = await q(`select key, value from settings where key = any($1::text[])`, [keys])
  return Object.fromEntries(rows.map((r) => [r.key, r.value]))
}

/** Invoice settings with defaults. Seller name, address and state fall back to the store info when the invoice block is not filled in. */
export async function invoiceSettings(q) {
  const { invoice, store } = await loadSettings(q, ['invoice', 'store'])
  const inv = isObj(invoice) ? invoice : {}
  const st = isObj(store) ? store : {}
  const addr = isObj(st.address) ? st.address : {}
  const state = gstState(inv.stateCode) || gstState(inv.stateName) || gstState(addr.state)
  const storeAddress = [addr.line1, addr.line2, [addr.city, addr.pincode].filter(Boolean).join(' - '), addr.state].filter(Boolean).join('\n')
  return {
    legalName: inv.legalName || st.name || '',
    gstin: inv.gstin || '',
    address: inv.address || storeAddress,
    stateName: state?.name || '',
    stateCode: state?.code || '',
    defaultGstRate: GST_RATES.includes(inv.defaultGstRate) ? inv.defaultGstRate : DEFAULT_GST_RATE,
    // re-checked here: a value stored before validation existed must never make an order confirmation fail on the invoice number CHECK
    defaultHsn: /^\d{4,8}$/.test(inv.defaultHsn) ? inv.defaultHsn : DEFAULT_HSN,
    invoicePrefix: /^[A-Z0-9]{1,2}$/.test(inv.invoicePrefix) ? inv.invoicePrefix : DEFAULT_INVOICE_PREFIX,
    footerNote: inv.footerNote || '',
  }
}
