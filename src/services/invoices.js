// GST tax invoices. The number is assigned inside the transaction that first confirms an order (services/orderStatus.js);
// the document is built on request from the frozen order snapshot (lines, amounts, address) plus orders.invoice_snapshot
// (seller details and each line's HSN / GST rate at the time of issue), so an issued invoice never changes.
import { conflict, notFound } from '../lib/errors.js'
import { rupees } from '../lib/money.js'
import {
  DEFAULT_GST_RATE, DEFAULT_HSN, INVOICE_NOTES, allocate, amountInWords, financialYear, formatInvoiceNo, gstState, istDate, splitInclusive,
} from '../lib/gst.js'
import { invoiceSettings } from './settings.js'

/**
 * Gives a just-confirmed order its invoice number (q must be the confirming transaction, after the status update).
 * The counter row of the financial year is incremented by an atomic upsert, which holds its row lock until commit:
 * concurrent confirmations queue behind each other and a rollback gives the number back, so every financial year's
 * series has no gaps and no duplicates. `at` (tests only) overrides the confirmation instant.
 */
export async function assignInvoiceNumber(q, orderId, { at } = {}) {
  const o = (await q(`select id, invoice_no, confirmed_at from orders where id = $1`, [orderId])).rows[0]
  if (!o) throw notFound('Order not found')
  if (o.invoice_no) return o.invoice_no
  const date = istDate(at || o.confirmed_at || new Date())
  const fy = financialYear(date)
  const s = await invoiceSettings(q)
  const items = (await q(
    `select i.id, p.hsn_code, p.gst_rate from order_items i left join products p on p.id = i.product_id and i.item_type = 'product' where i.order_id = $1`, [orderId])).rows
  const snapshot = {
    seller: { legalName: s.legalName, gstin: s.gstin, address: s.address, stateName: s.stateName, stateCode: s.stateCode },
    shippingGstRate: s.defaultGstRate,
    lines: Object.fromEntries(items.map((i) => [i.id, { hsn: i.hsn_code || s.defaultHsn, gstRate: i.gst_rate ?? s.defaultGstRate }])), // combos: store defaults
  }
  const seq = (await q(
    `insert into invoice_counters (fy_start_year, last_seq) values ($1, 1)
     on conflict (fy_start_year) do update set last_seq = invoice_counters.last_seq + 1
     returning last_seq`, [fy.startYear])).rows[0].last_seq
  const no = formatInvoiceNo(s.invoicePrefix, fy.label, seq)
  await q(`update orders set invoice_no = $2, invoice_date = $3::date, invoice_snapshot = $4::jsonb where id = $1`, [orderId, no, date, JSON.stringify(snapshot)])
  return no
}

const describe = (i) => {
  if (i.item_type === 'combo' && Array.isArray(i.config) && i.config.length) {
    return `${i.name}: ${i.config.map((c) => `${c.qty > 1 ? `${c.qty} x ` : ''}${c.name}`).join(', ')}`
  }
  return i.finish ? `${i.name} (${i.finish})` : i.name
}

/**
 * Pure: order row + its items (+ the current footer note) -> { invoice }. Prices are GST-inclusive: the coupon discount is spread
 * over the lines pro rata (largest remainder, to the paisa), each line's net amount is split into taxable value + tax, shipping is
 * taxed at the store default rate. Every line total is exact in paise, so the grand total always equals the order total.
 */
export function buildInvoice(o, items, footerNote = '') {
  const snap = o.invoice_snapshot || {}
  const seller = snap.seller || {}
  const sellerState = gstState(seller.stateCode) || gstState(seller.stateName)
  const buyerState = gstState(o.state)
  // unknown seller or buyer state: treated as intra-state (the footer asks the accountant to confirm in any case)
  const intra = !sellerState || !buyerState || sellerState.code === buyerState.code
  const sum = { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 }
  const tax = (amount, rate) => {
    const t = splitInclusive(amount, rate, intra)
    for (const k of ['taxable', 'cgst', 'sgst', 'igst']) sum[k] += t[k]
    sum.total += amount
    return { taxableValue: rupees(t.taxable), gstRate: rate, cgst: rupees(t.cgst), sgst: rupees(t.sgst), igst: rupees(t.igst), total: rupees(amount) }
  }

  const gross = items.map((i) => Number(i.line_total_paise))
  const shares = allocate(Number(o.discount_paise || 0), gross)
  const lines = items.map((i, k) => {
    const cls = snap.lines?.[i.id] || { hsn: DEFAULT_HSN, gstRate: snap.shippingGstRate ?? DEFAULT_GST_RATE }
    return { description: describe(i), hsn: cls.hsn, qty: i.qty, unitPrice: rupees(i.unit_price_paise), discount: rupees(shares[k]), ...tax(gross[k] - shares[k], cls.gstRate) }
  })
  const shipPaise = Number(o.shipping_paise || 0) // null = to be confirmed, not charged on this order
  const shipping = shipPaise > 0 ? tax(shipPaise, snap.shippingGstRate ?? DEFAULT_GST_RATE) : null

  const address = [o.address_line1, o.address_line2, o.landmark, [o.city, o.pincode].filter(Boolean).join(' - '), o.state].filter(Boolean).join('\n')
  return {
    invoice: {
      number: o.invoice_no,
      date: String(o.invoice_date).slice(0, 10),
      placeOfSupply: buyerState ? `${buyerState.name} (${buyerState.code})` : o.state,
      taxType: intra ? 'intra' : 'inter',
      seller: { legalName: seller.legalName || null, gstin: seller.gstin || null, address: seller.address || null, stateName: sellerState?.name || null, stateCode: sellerState?.code || null },
      buyer: { name: o.customer_name, phone: o.phone, email: o.email || null, address, stateName: buyerState?.name || o.state, stateCode: buyerState?.code || null },
      lines,
      shipping,
      totals: {
        taxableValue: rupees(sum.taxable), cgst: rupees(sum.cgst), sgst: rupees(sum.sgst), igst: rupees(sum.igst),
        grandTotal: rupees(sum.total), amountInWords: amountInWords(sum.total),
      },
      orderNo: o.order_no,
      orderDate: istDate(o.placed_at),
      paymentStatus: o.payment_status,
      orderStatus: o.status,
      notes: INVOICE_NOTES,
      footerNote: footerNote || null,
    },
  }
}

// `where` is a code constant, never request text
async function invoiceWhere(q, where, params) {
  const o = (await q(`select * from orders where ${where}`, params)).rows[0]
  if (!o) throw notFound('Order not found')
  if (!o.invoice_no) throw conflict('The invoice is available once the order is confirmed', undefined, 'INVOICE_NOT_AVAILABLE')
  const items = (await q(
    `select id, item_type, name, finish, qty, unit_price_paise, line_total_paise, config from order_items where order_id = $1 order by name, id`, [o.id])).rows
  return buildInvoice(o, items, (await invoiceSettings(q)).footerNote)
}

export const invoiceById = (q, id) => invoiceWhere(q, 'id = $1', [id])
export const invoiceByOrderNo = (q, orderNo) => invoiceWhere(q, 'order_no = $1', [orderNo.toUpperCase()])
export const invoiceForAccount = (q, orderNo, customerId) => invoiceWhere(q, 'order_no = $1 and customer_id = $2', [orderNo.toUpperCase(), customerId])
export const invoiceForGuest = (q, orderNo, phone) => invoiceWhere(q, 'order_no = $1 and phone = $2', [orderNo.toUpperCase(), phone])
