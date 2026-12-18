// Admin: categories and combos.
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { conflict, notFound, unprocessable } from '../../lib/errors.js'
import { paise, rupees } from '../../lib/money.js'
import { slugify } from '../../lib/slug.js'
import { updateRow } from '../../lib/sql.js'
import { hex, rupeeAmount, slugField, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { loadCombos } from '../../services/catalog.js'
import { removeUnusedImages } from '../../services/images.js'

// a web address, or a photo stored on this server in local mode (/uploads/<generated name>)
const imageRef = z.union([z.url({ protocol: /^https?$/ }).max(2048), z.string().regex(/^\/uploads\/[0-9a-f-]{36}(?:-\d{2,5})?\.(?:jpg|png|webp|gif)$/)])

export const categoriesRouter = Router()
export const combosRouter = Router()

// ---------- categories ----------
const catFields = {
  name: z.string().trim().min(2).max(100),
  slug: slugField,
  parentId: uuid.nullable(),
  description: z.string().max(1000).nullable(),
  kind: z.string().trim().max(40).nullable(),
  tone: hex.nullable(),
  imageUrl: imageRef.nullable(),
  sortOrder: z.number().int().min(0).max(10000),
  isActive: z.boolean(),
  metaTitle: z.string().max(200).nullable(),
  metaDescription: z.string().max(400).nullable(),
}
const catCreate = z.object({ ...Object.fromEntries(Object.entries(catFields).map(([k, v]) => [k, v.optional()])), name: catFields.name })
const catUpdate = z.object(Object.fromEntries(Object.entries(catFields).map(([k, v]) => [k, v.optional()])))
const catCols = (b) => [['name', b.name], ['slug', b.slug], ['parent_id', b.parentId], ['description', b.description], ['kind', b.kind], ['tone', b.tone], ['image_url', b.imageUrl], ['sort_order', b.sortOrder], ['is_active', b.isActive], ['meta_title', b.metaTitle], ['meta_description', b.metaDescription]]
const toCat = (r) => ({ id: r.id, slug: r.slug, name: r.name, parentId: r.parent_id, description: r.description, kind: r.kind, tone: r.tone, imageUrl: r.image_url, sortOrder: r.sort_order, isActive: r.is_active, productCount: r.product_count, metaTitle: r.meta_title, metaDescription: r.meta_description })

async function assertNoCycle(q, id, parentId) {
  let cur = parentId
  for (let i = 0; cur && i < 50; i++) {
    if (cur === id) throw unprocessable('A category cannot be its own ancestor', [{ path: 'parentId', message: 'Would create a cycle' }], 'CATEGORY_CYCLE')
    cur = (await q(`select parent_id from categories where id = $1`, [cur])).rows[0]?.parent_id
  }
}

categoriesRouter.get('/', async (_req, res) => {
  const { rows } = await query(`select c.*, (select count(*)::int from products p where p.category_id = c.id) as product_count from categories c order by c.sort_order, c.name`)
  res.json({ items: rows.map(toCat) })
})

categoriesRouter.post('/', validate({ body: catCreate }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    if (b.parentId && !(await q(`select 1 from categories where id = $1`, [b.parentId])).rows[0]) throw unprocessable('Parent category does not exist', [{ path: 'parentId', message: 'Unknown parent' }])
    const r = (await q(
      `insert into categories (name, slug, parent_id, description, kind, tone, image_url, sort_order, is_active, meta_title, meta_description) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [b.name, b.slug || slugify(b.name), b.parentId ?? null, b.description ?? null, b.kind ?? null, b.tone ?? null, b.imageUrl ?? null, b.sortOrder ?? 0, b.isActive ?? true, b.metaTitle ?? null, b.metaDescription ?? null])).rows[0]
    await audit(q, req, 'category.create', 'category', r.id, { name: b.name })
    return r
  })
  res.status(201).json(toCat(out))
})

categoriesRouter.put('/:id', validate({ params: z.object({ id: uuid }), body: catUpdate }), async (req, res) => {
  let oldImage = null
  const out = await tx(async (q) => {
    const cur = (await q(`select image_url from categories where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Category not found')
    oldImage = cur.image_url
    if (req.body.parentId) {
      if (!(await q(`select 1 from categories where id = $1`, [req.body.parentId])).rows[0]) throw unprocessable('Parent category does not exist', [{ path: 'parentId', message: 'Unknown parent' }])
      await assertNoCycle(q, req.params.id, req.body.parentId)
    }
    const r = await updateRow(q, 'categories', req.params.id, catCols(req.body))
    await audit(q, req, 'category.update', 'category', r.id, req.body)
    return r
  })
  if (oldImage && oldImage !== out.image_url) await removeUnusedImages(query, [oldImage]) // replaced photo; kept if anything else uses it
  res.json(toCat(out))
})

categoriesRouter.delete('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  let oldImage = null
  await tx(async (q) => {
    const cur = (await q(`select image_url from categories where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Category not found')
    oldImage = cur.image_url
    const used = (await q(`select (select count(*)::int from products where category_id = $1) as products, (select count(*)::int from categories where parent_id = $1) as children`, [req.params.id])).rows[0]
    if (used.products || used.children) throw conflict('Move or remove the products and sub-categories first', used, 'CATEGORY_IN_USE')
    await q(`delete from categories where id = $1`, [req.params.id])
    await audit(q, req, 'category.delete', 'category', req.params.id)
  })
  if (oldImage) await removeUnusedImages(query, [oldImage])
  res.json({ ok: true })
})

// ---------- combos ----------
const slotBody = z.object({
  label: z.string().trim().min(1).max(80),
  defaultProductId: uuid,
  qty: z.number().int().min(1).max(50).default(1),
  options: z.array(uuid).min(1).max(30),
})
const comboFields = {
  name: z.string().trim().min(2).max(150),
  slug: slugField,
  room: z.string().trim().max(80).nullable(),
  blurb: z.string().max(1000).nullable(),
  imageUrl: imageRef.nullable(),
  basePrice: rupeeAmount,
  mrp: rupeeAmount,
  status: z.enum(['draft', 'active', 'archived']),
  sortOrder: z.number().int().min(0).max(10000),
  metaTitle: z.string().max(200).nullable(),
  metaDescription: z.string().max(400).nullable(),
  slots: z.array(slotBody).min(1).max(12),
}
const optional = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.optional()]))
const comboCreate = z.object({ ...optional(comboFields), name: comboFields.name, basePrice: comboFields.basePrice, mrp: comboFields.mrp, slots: comboFields.slots })
const comboUpdate = z.object(optional(comboFields))

const toAdminCombo = (c) => ({
  id: c.id, slug: c.slug, name: c.name, room: c.room, blurb: c.blurb, imageUrl: c.image_url, basePrice: rupees(c.base_price_paise), mrp: rupees(c.mrp_paise), status: c.status, sortOrder: c.sort_order,
  slots: c.slots.map((s) => ({ id: s.id, label: s.label, defaultProductId: s.default_product_id, qty: s.qty, options: s.options })),
  products: [...c.products.values()].map((p) => ({ id: p.id, sku: p.sku, name: p.name, status: p.status, price: rupees(p.price_paise) })),
})

// Slots must reference existing, non-archived products; an active combo may only use active products. The default must be an option.
async function validateSlots(q, slots, comboStatus) {
  const errs = []
  const ids = [...new Set(slots.flatMap((s) => [s.defaultProductId, ...s.options]))]
  const prods = new Map((await q(`select id, name, status from products where id = any($1::uuid[])`, [ids])).rows.map((p) => [p.id, p]))
  slots.forEach((s, i) => {
    if (!s.options.includes(s.defaultProductId)) errs.push({ path: `slots.${i}.options`, message: 'Options must include the default product' })
    if (new Set(s.options).size !== s.options.length) errs.push({ path: `slots.${i}.options`, message: 'Duplicate options' })
    for (const id of new Set([s.defaultProductId, ...s.options])) {
      const p = prods.get(id)
      if (!p) errs.push({ path: `slots.${i}`, message: `Unknown product ${id}` })
      else if (p.status === 'archived') errs.push({ path: `slots.${i}`, message: `"${p.name}" is archived` })
      else if (comboStatus === 'active' && p.status !== 'active') errs.push({ path: `slots.${i}`, message: `"${p.name}" is not active` })
    }
  })
  if (errs.length) throw unprocessable('Invalid combo slots', errs, 'INVALID_SLOTS')
}

async function writeSlots(q, comboId, slots) {
  await q(`delete from combo_slots where combo_id = $1`, [comboId])
  for (const [i, s] of slots.entries()) {
    const slot = (await q(`insert into combo_slots (combo_id, label, default_product_id, qty, sort_order) values ($1,$2,$3,$4,$5) returning id`, [comboId, s.label, s.defaultProductId, s.qty, i])).rows[0]
    await q(`insert into combo_slot_options (slot_id, product_id, sort_order) select $1::uuid, pid, ord - 1 from unnest($2::uuid[]) with ordinality as t(pid, ord)`, [slot.id, s.options])
  }
}

function checkComboPrices(base, mrp) {
  if (base !== undefined && mrp !== undefined && mrp < base) throw unprocessable('MRP must be greater than or equal to the combo base price', [{ path: 'mrp', message: 'MRP must be >= basePrice' }], 'INVALID_PRICE')
}

combosRouter.get('/', async (_req, res) => {
  const combos = await loadCombos(query, { onlyActive: false })
  res.json({ items: combos.map(toAdminCombo) })
})

combosRouter.get('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  const [c] = await loadCombos(query, { id: req.params.id, onlyActive: false })
  if (!c) throw notFound('Combo not found')
  res.json(toAdminCombo(c))
})

combosRouter.post('/', validate({ body: comboCreate }), async (req, res) => {
  const b = req.body
  checkComboPrices(b.basePrice, b.mrp)
  const id = await tx(async (q) => {
    await validateSlots(q, b.slots, b.status || 'draft')
    const c = (await q(
      `insert into combos (slug, name, room, blurb, image_url, base_price_paise, mrp_paise, status, sort_order, meta_title, meta_description) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
      [b.slug || slugify(b.name), b.name, b.room ?? null, b.blurb ?? null, b.imageUrl ?? null, paise(b.basePrice), paise(b.mrp), b.status || 'draft', b.sortOrder ?? 0, b.metaTitle ?? null, b.metaDescription ?? null])).rows[0]
    await writeSlots(q, c.id, b.slots)
    await audit(q, req, 'combo.create', 'combo', c.id, { name: b.name })
    return c.id
  })
  const [c] = await loadCombos(query, { id, onlyActive: false })
  res.status(201).json(toAdminCombo(c))
})

combosRouter.put('/:id', validate({ params: z.object({ id: uuid }), body: comboUpdate }), async (req, res) => {
  const b = req.body
  let oldImage = null
  await tx(async (q) => {
    const cur = (await q(`select * from combos where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Combo not found')
    if (b.imageUrl !== undefined && b.imageUrl !== cur.image_url) oldImage = cur.image_url
    checkComboPrices(b.basePrice ?? rupees(cur.base_price_paise), b.mrp ?? rupees(cur.mrp_paise))
    const status = b.status ?? cur.status
    if (b.slots) await validateSlots(q, b.slots, status)
    else if (b.status === 'active') {
      const [c] = await loadCombos(q, { id: cur.id, onlyActive: false })
      await validateSlots(q, c.slots.map((s) => ({ defaultProductId: s.default_product_id, options: s.options, qty: s.qty })), 'active')
    }
    await updateRow(q, 'combos', cur.id, [['name', b.name], ['slug', b.slug], ['room', b.room], ['blurb', b.blurb], ['image_url', b.imageUrl], ['base_price_paise', b.basePrice === undefined ? undefined : paise(b.basePrice)], ['mrp_paise', b.mrp === undefined ? undefined : paise(b.mrp)], ['status', b.status], ['sort_order', b.sortOrder], ['meta_title', b.metaTitle], ['meta_description', b.metaDescription]])
    if (b.slots) await writeSlots(q, cur.id, b.slots)
    await audit(q, req, 'combo.update', 'combo', cur.id, { ...b, slots: b.slots ? `${b.slots.length} slots` : undefined })
  })
  if (oldImage) await removeUnusedImages(query, [oldImage]) // replaced photo; kept if anything else uses it
  const [c] = await loadCombos(query, { id: req.params.id, onlyActive: false })
  res.json(toAdminCombo(c))
})

combosRouter.delete('/:id', validate({ params: z.object({ id: uuid }) }), async (req, res) => {
  await tx(async (q) => {
    const r = await q(`update combos set status = 'archived' where id = $1 returning id`, [req.params.id])
    if (!r.rows[0]) throw notFound('Combo not found')
    await audit(q, req, 'combo.archive', 'combo', req.params.id)
  })
  res.json({ ok: true, archived: true })
})
