// Admin: coupons, delivery zones + pincodes, settings.
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { notFound, unprocessable } from '../../lib/errors.js'
import { paise, rupees } from '../../lib/money.js'
import { jsonb, updateRow } from '../../lib/sql.js'
import { pagination, pincode, rupeeAmount, slugField, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { validateSettings } from '../../services/settings.js'

export const couponsRouter = Router()
export const deliveryRouter = Router()
export const settingsRouter = Router()

// ---------- coupons (admin JSON in rupees; "value" is a percent for percent coupons) ----------
const rules = z.object({
  categories: z.array(slugField).max(50).optional(),
  products: z.array(z.string().max(40)).max(200).optional(),
  combos: z.array(slugField).max(50).optional(),
  excludeSale: z.boolean().optional(),
}).strict()

const cf = {
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/, '3-30 characters: A-Z, 0-9, _ or -'),
  description: z.string().max(300).nullable(),
  discountType: z.enum(['percent', 'fixed']),
  value: z.number().positive().max(100_000_000),
  minSubtotal: rupeeAmount,
  maxDiscount: z.number().positive().max(100_000_000).nullable(),
  startsAt: z.iso.datetime({ offset: true }).nullable(),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
  usageLimitTotal: z.number().int().min(1).nullable(),
  usageLimitPerCustomer: z.number().int().min(1).nullable(),
  firstOrderOnly: z.boolean(),
  rules,
  isActive: z.boolean(),
}
const opt = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.optional()]))
const couponCreate = z.object({ ...opt(cf), code: cf.code, discountType: cf.discountType, value: cf.value })
const couponUpdate = z.object(opt(cf))

const toCoupon = (c) => ({
  id: c.id, code: c.code, description: c.description, discountType: c.discount_type, value: c.discount_type === 'fixed' ? rupees(c.value) : Number(c.value),
  minSubtotal: rupees(c.min_subtotal_paise), maxDiscount: rupees(c.max_discount_paise), startsAt: c.starts_at, endsAt: c.ends_at,
  usageLimitTotal: c.usage_limit_total, usageLimitPerCustomer: c.usage_limit_per_customer, firstOrderOnly: c.first_order_only, rules: c.rules || {}, usedCount: c.used_count, isActive: c.is_active,
})

function couponCols(b, type) {
  const t = b.discountType ?? type
  if (b.discountType !== undefined && type !== undefined && b.discountType !== type && b.value === undefined) throw unprocessable('Send the value too when changing the discount type', [{ path: 'value', message: 'Required when the type changes' }])
  if (b.value !== undefined && t === 'percent' && !Number.isInteger(b.value)) throw unprocessable('Percent must be a whole number', [{ path: 'value', message: 'Whole number 1-100' }])
  if (b.value !== undefined && t === 'percent' && (b.value > 100 || b.value < 1)) throw unprocessable('Percent must be between 1 and 100', [{ path: 'value', message: '1-100' }])
  if (b.startsAt && b.endsAt && new Date(b.endsAt) <= new Date(b.startsAt)) throw unprocessable('endsAt must be after startsAt', [{ path: 'endsAt', message: 'Must be after startsAt' }])
  return [
    ['code', b.code], ['description', b.description], ['discount_type', b.discountType], ['value', b.value === undefined ? undefined : t === 'fixed' ? paise(b.value) : Math.round(b.value)],
    ['min_subtotal_paise', b.minSubtotal === undefined ? undefined : paise(b.minSubtotal)], ['max_discount_paise', b.maxDiscount === undefined ? undefined : b.maxDiscount === null ? null : paise(b.maxDiscount)],
    ['starts_at', b.startsAt], ['ends_at', b.endsAt], ['usage_limit_total', b.usageLimitTotal], ['usage_limit_per_customer', b.usageLimitPerCustomer],
    ['first_order_only', b.firstOrderOnly], ['rules', jsonb(b.rules), 'jsonb'], ['is_active', b.isActive],
  ]
}

couponsRouter.get('/', async (_req, res) => {
  res.json({ items: (await query(`select * from coupons order by created_at desc`)).rows.map(toCoupon) })
})

couponsRouter.post('/', validate({ body: couponCreate }), async (req, res) => {
  const b = req.body
  const cols = couponCols(b, b.discountType)
  const out = await tx(async (q) => {
    const r = (await q(
      `insert into coupons (code, description, discount_type, value, min_subtotal_paise, max_discount_paise, starts_at, ends_at, usage_limit_total, usage_limit_per_customer, first_order_only, rules, is_active)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13) returning *`,
      [b.code, b.description ?? null, b.discountType, cols[3][1], cols[4][1] ?? 0, cols[5][1] ?? null, b.startsAt ?? null, b.endsAt ?? null, b.usageLimitTotal ?? null, b.usageLimitPerCustomer ?? null, b.firstOrderOnly ?? false, JSON.stringify(b.rules ?? {}), b.isActive ?? true])).rows[0]
    await audit(q, req, 'coupon.create', 'coupon', r.id, { code: b.code })
    return r
  })
  res.status(201).json(toCoupon(out))
})

couponsRouter.put('/:id', validate({ params: z.object({ id: uuid }), body: couponUpdate }), async (req, res) => {
  const out = await tx(async (q) => {
    const cur = (await q(`select * from coupons where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Coupon not found')
    const r = await updateRow(q, 'coupons', cur.id, couponCols(req.body, cur.discount_type))
    await audit(q, req, 'coupon.update', 'coupon', cur.id, req.body)
    return r
  })
  res.json(toCoupon(out))
})

couponsRouter.delete('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  await tx(async (q) => {
    const r = await q(`update coupons set is_active = false where id = $1 returning id`, [req.params.id])
    if (!r.rows[0]) throw notFound('Coupon not found')
    await audit(q, req, 'coupon.deactivate', 'coupon', req.params.id)
  })
  res.json({ ok: true, deactivated: true })
})

// ---------- delivery ----------
const zf = {
  name: z.string().trim().min(2).max(100),
  zoneType: z.enum(['within', 'outside']),
  radiusKm: z.number().int().min(1).max(5000).nullable(),
  charge: rupeeAmount,
  freeAbove: rupeeAmount.nullable(),
  estDaysMin: z.number().int().min(0).max(120).nullable(),
  estDaysMax: z.number().int().min(0).max(120).nullable(),
  isServiceable: z.boolean(),
  notes: z.string().max(300).nullable(),
  sortOrder: z.number().int().min(0).max(1000),
  isActive: z.boolean(),
}
const zoneCreate = z.object({ ...opt(zf), name: zf.name, zoneType: zf.zoneType })
const zoneUpdate = z.object(opt(zf))
const toZone = (z) => ({ id: z.id, name: z.name, zoneType: z.zone_type, radiusKm: z.radius_km, charge: rupees(z.charge_paise), freeAbove: rupees(z.free_above_paise), estDaysMin: z.est_days_min, estDaysMax: z.est_days_max, isServiceable: z.is_serviceable, notes: z.notes, sortOrder: z.sort_order, isActive: z.is_active, pincodeCount: z.pincode_count })
const zoneCols = (b) => [['name', b.name], ['zone_type', b.zoneType], ['radius_km', b.radiusKm], ['charge_paise', b.charge === undefined ? undefined : paise(b.charge)], ['free_above_paise', b.freeAbove === undefined ? undefined : b.freeAbove === null ? null : paise(b.freeAbove)], ['est_days_min', b.estDaysMin], ['est_days_max', b.estDaysMax], ['is_serviceable', b.isServiceable], ['notes', b.notes], ['sort_order', b.sortOrder], ['is_active', b.isActive]]

deliveryRouter.get('/zones', async (_req, res) => {
  const { rows } = await query(`select z.*, (select count(*)::int from delivery_zone_pincodes p where p.zone_id = z.id) as pincode_count from delivery_zones z order by sort_order, name`)
  res.json({ items: rows.map(toZone) })
})

deliveryRouter.post('/zones', validate({ body: zoneCreate }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    const r = (await q(
      `insert into delivery_zones (name, zone_type, radius_km, charge_paise, free_above_paise, est_days_min, est_days_max, is_serviceable, notes, sort_order, is_active) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [b.name, b.zoneType, b.radiusKm ?? null, paise(b.charge ?? 0), b.freeAbove == null ? null : paise(b.freeAbove), b.estDaysMin ?? null, b.estDaysMax ?? null, b.isServiceable ?? true, b.notes ?? null, b.sortOrder ?? 0, b.isActive ?? true])).rows[0]
    await audit(q, req, 'delivery.zone.create', 'delivery_zone', r.id, { name: b.name })
    return r
  })
  res.status(201).json(toZone(out))
})

deliveryRouter.put('/zones/:id', validate({ params: z.object({ id: uuid }), body: zoneUpdate }), async (req, res) => {
  const out = await tx(async (q) => {
    if (!(await q(`select 1 from delivery_zones where id = $1 for update`, [req.params.id])).rows[0]) throw notFound('Zone not found')
    const r = await updateRow(q, 'delivery_zones', req.params.id, zoneCols(req.body))
    await audit(q, req, 'delivery.zone.update', 'delivery_zone', r.id, req.body)
    return r
  })
  res.json(toZone(out))
})

deliveryRouter.delete('/zones/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  await tx(async (q) => {
    const r = await q(`update delivery_zones set is_active = false where id = $1 returning id`, [req.params.id])
    if (!r.rows[0]) throw notFound('Zone not found')
    await audit(q, req, 'delivery.zone.deactivate', 'delivery_zone', req.params.id)
  })
  res.json({ ok: true, deactivated: true })
})

deliveryRouter.get('/zones/:id/pincodes', validate({ params: z.object({ id: uuid }), query: z.object({ page: pagination.page, limit: z.coerce.number().int().min(1).max(500).default(100) }) }), async (req, res) => {
  const { page, limit } = req.validQuery
  const total = (await query(`select count(*)::int n from delivery_zone_pincodes where zone_id = $1`, [req.params.id])).rows[0].n
  const { rows } = await query(`select pincode from delivery_zone_pincodes where zone_id = $1 order by pincode limit ${limit} offset ${(page - 1) * limit}`, [req.params.id])
  res.json({ items: rows.map((r) => r.pincode), page, limit, total })
})

// Bulk add (a pincode already mapped to another zone is moved to this one).
deliveryRouter.post('/pincodes/bulk', validate({ body: z.object({ zoneId: uuid, pincodes: z.array(pincode).min(1).max(20000) }) }), async (req, res) => {
  const list = [...new Set(req.body.pincodes)]
  const out = await tx(async (q) => {
    if (!(await q(`select 1 from delivery_zones where id = $1`, [req.body.zoneId])).rows[0]) throw notFound('Zone not found')
    const existing = (await q(`select count(*)::int n from delivery_zone_pincodes where pincode = any($1::text[])`, [list])).rows[0].n
    await q(`insert into delivery_zone_pincodes (pincode, zone_id) select p, $2::uuid from unnest($1::text[]) as t(p) on conflict (pincode) do update set zone_id = excluded.zone_id`, [list, req.body.zoneId])
    await audit(q, req, 'delivery.pincodes.bulk', 'delivery_zone', req.body.zoneId, { count: list.length })
    return { submitted: req.body.pincodes.length, unique: list.length, added: list.length - existing, moved: existing }
  })
  res.status(201).json(out)
})

deliveryRouter.delete('/pincodes/:pincode', validate({ params: z.object({ pincode }) }), async (req, res) => {
  await tx(async (q) => {
    const r = await q(`delete from delivery_zone_pincodes where pincode = $1`, [req.params.pincode])
    if (!r.rowCount) throw notFound('Pincode is not mapped')
    await audit(q, req, 'delivery.pincode.delete', 'delivery_zone_pincode', req.params.pincode)
  })
  res.json({ ok: true })
})

// ---------- settings ----------
settingsRouter.get('/', async (_req, res) => {
  const { rows } = await query(`select key, value from settings order by key`)
  res.json({ settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) })
})

settingsRouter.put('/', validate({ body: z.object({ settings: z.record(z.string().regex(/^[a-z][a-z0-9_.-]{0,48}$/), z.json()).refine((o) => Object.keys(o).length >= 1 && Object.keys(o).length <= 20, '1-20 keys') }) }), async (req, res) => {
  // store / home / invoice have strict schemas (400 VALIDATION_ERROR, paths like settings.store.phone); other keys stay free-form JSON
  const entries = Object.entries(validateSettings(req.body.settings))
  if (JSON.stringify(req.body.settings).length > 20_000) throw unprocessable('Settings payload too large')
  await tx(async (q) => {
    for (const [k, v] of entries) await q(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [k, JSON.stringify(v)])
    await audit(q, req, 'settings.update', 'settings', null, { keys: entries.map(([k]) => k) })
  })
  const { rows } = await query(`select key, value from settings order by key`)
  res.json({ settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) })
})
