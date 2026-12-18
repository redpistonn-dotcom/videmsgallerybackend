// Coupon evaluation. Pure decision logic lives in `decide` (easy to unit test); `evaluateCoupon` loads the data.
import { rupees } from '../lib/money.js'

const inr = (paise) => '₹' + Math.round(paise / 100).toLocaleString('en-IN')

function eligibleSubtotal(lines, rules = {}) {
  const cats = rules.categories || []
  const prods = rules.products || []
  const combos = rules.combos || []
  const scoped = cats.length || prods.length || combos.length
  let sum = 0
  for (const l of lines) {
    if (rules.excludeSale && l.onSale) continue
    if (scoped) {
      const hit =
        (l.type === 'product' && (cats.includes(l.categorySlug) || prods.includes(l.sku))) ||
        (l.type === 'combo' && combos.includes(l.comboSlug))
      if (!hit) continue
    }
    sum += l.lineTotalPaise
  }
  return sum
}

// c: coupon row; ctx: { subtotalPaise, lines, now, redemptionsByPhone (number|null), hasPriorOrder (bool|null), phoneKnown }
export function decide(c, ctx) {
  const no = (message, reason) => ({ applied: false, discountPaise: 0, reason, message })
  if (!c || !c.is_active) return no('This code is not valid', 'invalid')
  const now = ctx.now
  if (c.starts_at && new Date(c.starts_at) > now) return no('This offer has not started yet', 'not_started')
  if (c.ends_at && new Date(c.ends_at) <= now) return no('This offer has expired', 'expired')
  if (c.usage_limit_total !== null && c.used_count >= c.usage_limit_total) return no('This offer has reached its usage limit', 'usage_limit')
  if (ctx.subtotalPaise < Number(c.min_subtotal_paise)) return no(`Add ${inr(Number(c.min_subtotal_paise) - ctx.subtotalPaise)} more to use ${c.code}`, 'min_subtotal')
  if (ctx.phoneKnown) {
    if (c.first_order_only && ctx.hasPriorOrder) return no('This offer is only for your first order', 'first_order_only')
    if (c.usage_limit_per_customer !== null && ctx.redemptionsByPhone >= c.usage_limit_per_customer) return no('You have already used this code', 'per_customer_limit')
  }
  const base = eligibleSubtotal(ctx.lines, c.rules || {})
  if (base <= 0) return no('This code does not apply to the items in your cart', 'not_applicable')
  let d = c.discount_type === 'percent' ? Math.round((base * Number(c.value)) / 100) : Number(c.value)
  if (c.max_discount_paise !== null && c.max_discount_paise !== undefined) d = Math.min(d, Number(c.max_discount_paise))
  d = Math.min(d, base)
  return { applied: true, discountPaise: d, requiresPhoneCheck: !ctx.phoneKnown && (c.first_order_only || c.usage_limit_per_customer !== null), message: `${c.code} applied` }
}

// "Per customer" rules look at the signed-in account (customerId) AND the phone number: a registered customer cannot get a
// second first-order discount by ordering with another phone, and a guest cannot by registering with the same phone.
export async function evaluateCoupon(q, code, { subtotalPaise, lines, phone, customerId = null, now = new Date(), lock = false }) {
  const { rows } = await q(`select * from coupons where upper(code) = upper($1) ${lock ? 'for update' : ''}`, [code])
  const c = rows[0]
  const known = !!(phone || customerId)
  const ctx = { subtotalPaise, lines, now, phoneKnown: known, redemptionsByPhone: null, hasPriorOrder: null }
  if (c && known) {
    if (c.usage_limit_per_customer !== null) {
      ctx.redemptionsByPhone = (await q(
        `select count(*)::int n from coupon_redemptions where coupon_id = $1 and (phone = $2::text or customer_id = $3::uuid)`, [c.id, phone || null, customerId])).rows[0].n
    }
    if (c.first_order_only) {
      ctx.hasPriorOrder = (await q(
        `select exists(select 1 from orders where (phone = $1::text or customer_id = $2::uuid) and status not in ('cancelled','refunded')) as e`, [phone || null, customerId])).rows[0].e
    }
  }
  const r = decide(c, ctx)
  return {
    code: c ? c.code : String(code).toUpperCase(),
    couponId: c?.id || null,
    description: c?.description || null,
    ...r,
  }
}

export const publicCoupon = (r) => ({
  code: r.code,
  applied: r.applied,
  discount: rupees(r.discountPaise),
  message: r.message,
  reason: r.reason || null,
  description: r.description || null,
  requiresPhoneCheck: !!r.requiresPhoneCheck,
})
