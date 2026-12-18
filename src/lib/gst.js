// Pure GST helpers for tax invoices (no I/O): state codes, financial year, inclusive-price tax split, amount in words.
// All money is integer paise. Prices are GST-inclusive (Indian B2C norm).
import { TZ } from './constants.js'

export const GST_RATES = [0, 5, 12, 18, 28]
export const DEFAULT_HSN = '9403' // furniture
export const DEFAULT_GST_RATE = 18
export const DEFAULT_INVOICE_PREFIX = 'VG'
export const INVOICE_NOTES = "GST rates and HSN codes to be confirmed by the shop's accountant."
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/

// GST state / union-territory codes (the first two digits of a GSTIN). 25 (Daman and Diu) merged into 26 in 2020; 28 is pre-2014 Andhra Pradesh.
const CODES = {
  'Jammu and Kashmir': '01', 'Himachal Pradesh': '02', Punjab: '03', Chandigarh: '04', Uttarakhand: '05', Haryana: '06', Delhi: '07',
  Rajasthan: '08', 'Uttar Pradesh': '09', Bihar: '10', Sikkim: '11', 'Arunachal Pradesh': '12', Nagaland: '13', Manipur: '14', Mizoram: '15',
  Tripura: '16', Meghalaya: '17', Assam: '18', 'West Bengal': '19', Jharkhand: '20', Odisha: '21', Chhattisgarh: '22', 'Madhya Pradesh': '23',
  Gujarat: '24', 'Dadra and Nagar Haveli and Daman and Diu': '26', Maharashtra: '27', Karnataka: '29', Goa: '30', Lakshadweep: '31',
  Kerala: '32', 'Tamil Nadu': '33', Puducherry: '34', 'Andaman and Nicobar Islands': '35', Telangana: '36', 'Andhra Pradesh': '37', Ladakh: '38',
}
const key = (s) => String(s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim()
const BY_KEY = new Map(Object.entries(CODES).map(([name, code]) => [key(name), { name, code }]))
const BY_CODE = new Map(Object.entries(CODES).map(([name, code]) => [code, { name, code }]))
for (const [alias, name] of [['orissa', 'Odisha'], ['pondicherry', 'Puducherry'], ['nct of delhi', 'Delhi'], ['new delhi', 'Delhi'],
  ['daman and diu', 'Dadra and Nagar Haveli and Daman and Diu'], ['dadra and nagar haveli', 'Dadra and Nagar Haveli and Daman and Diu'],
  ['andaman and nicobar', 'Andaman and Nicobar Islands']]) BY_KEY.set(alias, { name, code: CODES[name] })

/** { name, code } for a state / UT name (any common spelling, "&" or "and") or a 2-digit GST code; null when unknown. */
export function gstState(nameOrCode) {
  if (nameOrCode === null || nameOrCode === undefined || nameOrCode === '') return null
  const s = String(nameOrCode).trim()
  return /^\d{2}$/.test(s) ? BY_CODE.get(s) || null : BY_KEY.get(key(s)) || null
}

/** India (Asia/Kolkata) calendar date of an instant, as YYYY-MM-DD. */
export const istDate = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at))

/** Indian financial year (1 April - 31 March) of a YYYY-MM-DD date: { startYear: 2026, label: '2026-27' }. */
export function financialYear(ymd) {
  const [y, m] = ymd.split('-').map(Number)
  const startYear = m >= 4 ? y : y - 1
  return { startYear, label: `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}` }
}

export const formatInvoiceNo = (prefix, fyLabel, seq) => `${prefix}/${fyLabel}/${String(seq).padStart(5, '0')}`

const roundDiv = (a, b) => Math.floor((2 * a + b) / (2 * b)) // a >= 0, b > 0: a / b rounded half up

/**
 * Splits a GST-inclusive amount into taxable value and tax. Intra-state: CGST = SGST (half the rate each, rounded to the paisa);
 * inter-state: IGST. taxable + cgst + sgst + igst === amount exactly (rounding lands on the taxable value).
 */
export function splitInclusive(amountPaise, rate, intra) {
  if (!rate || amountPaise <= 0) return { taxable: amountPaise, cgst: 0, sgst: 0, igst: 0 }
  if (intra) {
    const half = roundDiv(amountPaise * rate, 2 * (100 + rate))
    return { taxable: amountPaise - 2 * half, cgst: half, sgst: half, igst: 0 }
  }
  const igst = roundDiv(amountPaise * rate, 100 + rate)
  return { taxable: amountPaise - igst, cgst: 0, sgst: 0, igst }
}

/** Splits an integer total over integer weights pro rata (largest remainder): the parts always add up to the total. */
export function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (!total || !sum) return weights.map(() => 0)
  const T = BigInt(total)
  const S = BigInt(sum)
  const parts = weights.map((w, i) => ({ i, q: (T * BigInt(w)) / S, r: (T * BigInt(w)) % S }))
  let left = total - parts.reduce((a, p) => a + Number(p.q), 0)
  for (const p of [...parts].sort((a, b) => (b.r > a.r ? 1 : b.r < a.r ? -1 : a.i - b.i))) {
    if (left <= 0) break
    p.q += 1n
    left -= 1
  }
  return parts.map((p) => Number(p.q))
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
const below100 = (n) => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : ''))
const below1000 = (n) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : '', n % 100 ? below100(n % 100) : ''].filter(Boolean).join(' ')

/** Indian numbering in words (thousand, lakh, crore): 3899000 -> "Thirty-Eight Lakh Ninety-Nine Thousand". */
export function indianWords(n) {
  if (!n) return 'Zero'
  const crore = Math.floor(n / 10_000_000)
  const lakh = Math.floor(n / 100_000) % 100
  const thousand = Math.floor(n / 1000) % 100
  return [crore ? `${indianWords(crore)} Crore` : '', lakh ? `${below100(lakh)} Lakh` : '', thousand ? `${below100(thousand)} Thousand` : '', below1000(n % 1000)]
    .filter(Boolean).join(' ')
}

/** "Rupees Thirty-Eight Thousand Nine Hundred Ninety Only" / "... and Fifty Paise Only". */
export function amountInWords(paise) {
  const p = Math.round(Number(paise))
  const r = Math.floor(p / 100)
  return `Rupees ${indianWords(r)}${p % 100 ? ` and ${below100(p % 100)} Paise` : ''} Only`
}
