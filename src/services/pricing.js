// Single source of truth for prices. The browser never supplies a price, only ids, finishes, picks and quantities.
//   combo price = base + sum((chosen - default) * slotQty)        (per combo unit)
//   cart total  = subtotal - coupon discount + delivery charge    (delivery = null when "to be confirmed")
import { AppError, unprocessable } from '../lib/errors.js'
import { rupees } from '../lib/money.js'
import { PRODUCT_COLS, PRODUCT_FROM, loadCombos } from './catalog.js'
import { computeDelivery, publicDelivery, resolveZone } from './delivery.js'
import { evaluateCoupon, publicCoupon } from './coupons.js'

// ---------- combos ----------
// combo: element of loadCombos(); picks: { slotId: productId }. Throws AppError on any ineligible pick.
export function priceCombo(combo, picks = {}) {
  const slotIds = new Set(combo.slots.map((s) => s.id))
  for (const k of Object.keys(picks)) {
    if (!slotIds.has(k)) throw unprocessable(`Unknown slot ${k} for combo ${combo.slug}`, [{ path: `picks.${k}`, message: 'Unknown slot' }], 'INVALID_PICK')
  }
  const lines = combo.slots.map((s) => {
    const chosenId = picks[s.id] ?? s.default_product_id
    if (!s.options.includes(chosenId)) {
      throw unprocessable(`That product is not an eligible option for "${s.label}"`, [{ path: `picks.${s.id}`, message: 'Not an eligible option' }], 'INVALID_PICK')
    }
    const chosen = combo.products.get(chosenId)
    const def = combo.products.get(s.default_product_id)
    if (!chosen || chosen.status !== 'active') throw unprocessable(`Option for "${s.label}" is no longer available`, undefined, 'INVALID_PICK')
    const delta = (Number(chosen.price_paise) - Number(def.price_paise)) * s.qty
    return {
      slotId: s.id, label: s.label, qty: s.qty,
      defaultProduct: { id: def.id, name: def.name, pricePaise: Number(def.price_paise) },
      chosenProduct: { id: chosen.id, name: chosen.name, pricePaise: Number(chosen.price_paise), available: chosen.available },
      deltaPaise: delta,
      changed: chosen.id !== def.id,
    }
  })
  const deltaPaise = lines.reduce((t, l) => t + l.deltaPaise, 0)
  return { lines, deltaPaise, finalPaise: Number(combo.base_price_paise) + deltaPaise, mrpPaise: Number(combo.mrp_paise) + deltaPaise }
}

export const publicComboQuote = (combo, r) => ({
  combo: { id: combo.id, slug: combo.slug, name: combo.name },
  originalPrice: rupees(combo.base_price_paise),
  lines: r.lines.map((l) => ({
    slotId: l.slotId, label: l.label, qty: l.qty,
    default: { id: l.defaultProduct.id, name: l.defaultProduct.name, price: rupees(l.defaultProduct.pricePaise) },
    chosen: { id: l.chosenProduct.id, name: l.chosenProduct.name, price: rupees(l.chosenProduct.pricePaise) },
    delta: rupees(l.deltaPaise),
    changed: l.changed,
  })),
  delta: rupees(r.deltaPaise),
  finalPrice: rupees(r.finalPaise),
  mrp: rupees(r.mrpPaise),
  saving: rupees(r.mrpPaise - r.finalPaise),
})

// Stock check over the combined demand of all lines. With lock=true (order creation) the inventory rows are locked
// FOR UPDATE in a stable order, so concurrent orders for the last unit serialise and only one can reserve it.
export async function checkStock(q, required, { lock = false } = {}) {
  if (!required.size) return []
  const ids = [...required.keys()].sort()
  const { rows } = await q(
    `select product_id, qty_on_hand, qty_reserved, allow_backorder from inventory where product_id = any($1::uuid[]) order by product_id ${lock ? 'for update' : ''}`, [ids])
  const inv = new Map(rows.map((r) => [r.product_id, r]))
  const problems = []
  for (const [id, need] of required) {
    const r = inv.get(id)
    const available = r ? Math.max(r.qty_on_hand - r.qty_reserved, 0) : 0
    if (!(r && r.allow_backorder) && available < need.qty) problems.push({ productId: id, name: need.name, requested: need.qty, available })
  }
  return problems
}

// Stock per finish: for products with stock_by_finish every unit is drawn from a finish (the chosen one, or the first active
// finish for lines without one, e.g. combos). Sets line.variantId / config[].variantId and checks each finish's free units.
// Returns { variants: Map(variantId -> { productId, qty }), problems }.
export async function checkFinishStock(q, lines, { lock = false } = {}) {
  const variants = new Map()
  const problems = []
  const ids = [...new Set(lines.flatMap((l) => (l.type === 'product' ? [l.productId] : (l.config || []).map((c) => c.productId))))]
  if (!ids.length) return { variants, problems }
  const tracked = new Set((await q(`select id from products where stock_by_finish and id = any($1::uuid[])`, [ids])).rows.map((r) => r.id))
  if (!tracked.size) return { variants, problems }
  const { rows } = await q(
    `select v.id, v.product_id, v.name, v.qty_on_hand, v.qty_reserved, coalesce(i.allow_backorder, false) as backorder
     from product_variants v left join inventory i on i.product_id = v.product_id
     where v.is_active and v.product_id = any($1::uuid[]) order by v.id ${lock ? 'for update of v' : ''}`, [[...tracked]])
  const byProduct = new Map()
  for (const r of [...rows].sort((a, b) => a.name.localeCompare(b.name))) byProduct.set(r.product_id, [...(byProduct.get(r.product_id) || []), r])
  const sorted = (pid) => byProduct.get(pid) || []
  const firstFinish = async (pid) => {
    const first = (await q(`select id from product_variants where product_id = $1 and is_active order by sort_order, name limit 1`, [pid])).rows[0]
    return first ? sorted(pid).find((v) => v.id === first.id) : null
  }
  const take = (v, n) => { const e = variants.get(v.id) || { productId: v.product_id, qty: 0, v }; e.qty += n; variants.set(v.id, e) }
  for (const l of lines) {
    if (l.type === 'product') {
      if (!tracked.has(l.productId)) continue
      const v = l.finish ? sorted(l.productId).find((f) => f.name.toLowerCase() === l.finish.toLowerCase()) : await firstFinish(l.productId)
      if (!v) { problems.push({ productId: l.productId, name: l.name, requested: l.qty, available: 0 }); continue }
      l.variantId = v.id
      take(v, l.qty)
    } else {
      for (const c of l.config || []) {
        if (!tracked.has(c.productId)) continue
        const v = await firstFinish(c.productId)
        if (!v) { problems.push({ productId: c.productId, name: c.name, requested: c.qty * l.qty, available: 0 }); continue }
        c.variantId = v.id
        take(v, c.qty * l.qty)
      }
    }
  }
  for (const [, e] of variants) {
    const available = Math.max(e.v.qty_on_hand - e.v.qty_reserved, 0)
    if (!e.v.backorder && available < e.qty) problems.push({ productId: e.productId, finish: e.v.name, name: `${(lines.find((l) => l.productId === e.productId) || {}).name || 'Item'} (${e.v.name})`, requested: e.qty, available })
  }
  for (const e of variants.values()) delete e.v
  return { variants, problems }
}

// ---------- cart ----------
export async function buildQuote(q, payload, { lock = false, strict = false, phone, customerId = null } = {}) {
  const lines = []
  const problems = []
  const required = new Map()
  const need = (id, name, qty) => {
    const e = required.get(id) || { name, qty: 0 }
    e.qty += qty
    required.set(id, e)
  }
  const bad = (index, code, message) => problems.push({ index, code, message })

  const items = payload.items || []
  const productIds = [...new Set(items.filter((i) => i.type === 'product').map((i) => i.productId))]
  const prodRows = productIds.length
    ? (await q(`select ${PRODUCT_COLS} ${PRODUCT_FROM} where p.id = any($1::uuid[])`, [productIds])).rows
    : []
  const prods = new Map(prodRows.map((r) => [r.id, r]))
  const finRows = productIds.length ? (await q(`select * from product_variants where product_id = any($1::uuid[]) and is_active`, [productIds])).rows : []
  const comboCache = new Map()

  for (let index = 0; index < items.length; index++) {
    const it = items[index]
    if (it.type === 'product') {
      const p = prods.get(it.productId)
      if (!p || p.status !== 'active') { bad(index, 'PRODUCT_UNAVAILABLE', 'This product is no longer available'); continue }
      const variants = finRows.filter((f) => f.product_id === p.id)
      let finish = null
      let deltaP = 0
      if (it.finish) {
        const v = variants.find((f) => f.name.toLowerCase() === it.finish.toLowerCase())
        if (!v) { bad(index, 'INVALID_FINISH', `Finish "${it.finish}" is not available for ${p.name}`); continue }
        finish = v.name
        deltaP = Number(v.price_delta_paise)
      }
      const unit = Number(p.price_paise) + deltaP
      if (unit < 0) { bad(index, 'INVALID_PRICE', `${p.name} in ${finish} cannot be sold at this price right now`); continue }
      need(p.id, p.name, it.qty)
      lines.push({
        index, type: 'product', productId: p.id, slug: p.slug, sku: p.sku, name: p.name, kind: p.kind, tone: p.tone,
        categorySlug: p.category_slug, finish, meta: [p.material, finish].filter(Boolean).join(' · '),
        qty: it.qty, unitPaise: unit, lineTotalPaise: unit * it.qty, mrpPaise: Number(p.mrp_paise) + deltaP,
        onSale: Number(p.mrp_paise) > Number(p.price_paise), image: p.images?.[0] || null,
      })
    } else {
      let combo = comboCache.get(it.comboSlug)
      if (combo === undefined) {
        combo = (await loadCombos(q, { slug: it.comboSlug }))[0] || null
        comboCache.set(it.comboSlug, combo)
      }
      if (!combo) { bad(index, 'COMBO_UNAVAILABLE', 'This combo is no longer available'); continue }
      let priced
      try { priced = priceCombo(combo, it.picks || {}) } catch (e) {
        if (e instanceof AppError) { bad(index, e.code, e.message); continue }
        throw e
      }
      for (const l of priced.lines) need(l.chosenProduct.id, l.chosenProduct.name, l.qty * it.qty)
      lines.push({
        index, type: 'combo', comboId: combo.id, comboSlug: combo.slug, name: combo.name, kind: null, tone: null,
        meta: 'Room combo', qty: it.qty, unitPaise: priced.finalPaise, lineTotalPaise: priced.finalPaise * it.qty, mrpPaise: priced.mrpPaise, onSale: true,
        config: priced.lines.map((l) => ({ slotId: l.slotId, slot: l.label, productId: l.chosenProduct.id, name: l.chosenProduct.name, qty: l.qty, unitPaise: l.chosenProduct.pricePaise, deltaPaise: l.deltaPaise })),
      })
    }
  }

  const stockProblems = await checkStock(q, required, { lock })
  const finishStock = await checkFinishStock(q, lines, { lock })
  for (const p of finishStock.problems) if (!stockProblems.some((s) => s.productId === p.productId && !s.finish && !p.finish)) stockProblems.push(p)
  const subtotalPaise = lines.reduce((t, l) => t + l.lineTotalPaise, 0)

  let coupon = null
  if (payload.couponCode) {
    coupon = await evaluateCoupon(q, payload.couponCode, { subtotalPaise, lines, phone, customerId, lock })
  }
  const discountPaise = coupon?.applied ? coupon.discountPaise : 0

  const resolved = await resolveZone(q, { pincode: payload.pincode, zone: payload.zone })
  const delivery = computeDelivery(resolved, subtotalPaise)
  const totalPaise = subtotalPaise - discountPaise + (delivery.chargePaise || 0)

  if (strict) {
    if (problems.length) throw unprocessable('Some items in your cart are no longer available', problems, 'CART_INVALID')
    if (stockProblems.length) throw new AppError(409, 'INSUFFICIENT_STOCK', 'Some items are out of stock or have too few units left', stockProblems)
    if (coupon && !coupon.applied) throw unprocessable(coupon.message, { code: coupon.code, reason: coupon.reason }, 'COUPON_INVALID')
    if (!delivery.serviceable) throw unprocessable('We do not deliver to this area yet', undefined, 'NOT_SERVICEABLE')
  }
  return { lines, required, requiredVariants: finishStock.variants, problems, stockProblems, subtotalPaise, coupon, discountPaise, delivery, totalPaise }
}

export const publicLine = (l) => ({
  type: l.type,
  productId: l.productId || null,
  comboSlug: l.comboSlug || null,
  slug: l.slug || l.comboSlug || null,
  name: l.name,
  kind: l.kind,
  tone: l.tone,
  finish: l.finish || null,
  meta: l.meta,
  qty: l.qty,
  unitPrice: rupees(l.unitPaise),
  lineTotal: rupees(l.lineTotalPaise),
  mrp: rupees(l.mrpPaise),
  image: l.image || null,
  ...(l.config ? { config: l.config.map((c) => ({ slotId: c.slotId, slot: c.slot, productId: c.productId, name: c.name, qty: c.qty, unitPrice: rupees(c.unitPaise), delta: rupees(c.deltaPaise) })) } : {}),
})

export const publicQuote = (r) => ({
  lines: r.lines.map(publicLine),
  subtotal: rupees(r.subtotalPaise),
  coupon: r.coupon ? publicCoupon(r.coupon) : null,
  discount: rupees(r.discountPaise),
  delivery: publicDelivery(r.delivery),
  shipping: rupees(r.delivery.chargePaise),
  total: rupees(r.totalPaise),
  totalNote: r.delivery.toBeConfirmed ? 'Delivery charge to be confirmed; not included in total' : null,
  problems: r.problems,
  stockProblems: r.stockProblems,
  ok: !r.problems.length && !r.stockProblems.length && r.lines.length > 0,
})
