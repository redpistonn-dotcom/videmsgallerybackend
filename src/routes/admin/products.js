import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { config } from '../../config.js'
import { query, tx } from '../../db/index.js'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js'
import { paise, rupees } from '../../lib/money.js'
import { slugify } from '../../lib/slug.js'
import { jsonb, like, updateRow } from '../../lib/sql.js'
import { emptyToUndef, hex, pagination, rupeeAmount, slugField, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { GST_RATES } from '../../lib/gst.js'
import { removeUnusedImages, srcsetOf, storeUploads, urlsOf } from '../../services/images.js'
import { copyRemoteImage, urlCopyEnabled } from '../../services/remoteImage.js'
import { removeImages } from '../../services/storage.js'
import { removeTempFiles, tmpUploadDir } from '../../middleware/tempFiles.js'

export const productsRouter = Router()
// images: up to 10 files in "images" (plus the legacy single "file" field), streamed to a temp dir and processed one by one
const upload = multer({ dest: tmpUploadDir, defParamCharset: 'utf8', limits: { fileSize: config.uploadMaxBytes, files: 11, fields: 10, fieldSize: 1024 } })
  .fields([{ name: 'images', maxCount: 10 }, { name: 'file', maxCount: 1 }])

const idParam = z.object({ id: uuid })
const specs = z.record(z.string().max(60), z.union([z.string().max(300), z.number(), z.boolean()])).refine((o) => Object.keys(o).length <= 40, 'at most 40 spec fields')

const fields = {
  sku: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/, 'SKU: 2-40 letters, digits, . _ -'),
  slug: slugField,
  name: z.string().trim().min(2).max(200),
  description: z.string().max(5000).nullable(),
  categoryId: uuid,
  material: z.string().trim().max(200).nullable(),
  kind: z.string().trim().max(40).nullable(),
  tone: hex.nullable(),
  price: rupeeAmount,
  mrp: rupeeAmount,
  tag: z.string().trim().max(30).nullable(),
  status: z.enum(['draft', 'active', 'archived']),
  specs,
  metaTitle: z.string().max(200).nullable(),
  metaDescription: z.string().max(400).nullable(),
  // GST invoice classification (phase 3 BE-A); null / '' = use the store defaults (settings.invoice)
  hsnCode: z.preprocess((v) => (v === '' ? null : v), z.string().trim().regex(/^\d{4,8}$/, 'HSN code: 4-8 digits').nullable()),
  gstRate: z.number().refine((n) => GST_RATES.includes(n), `GST rate: one of ${GST_RATES.join(', ')}`).nullable(),
}
const createBody = z.object({
  ...fields,
  slug: fields.slug.optional(),
  description: fields.description.optional(),
  material: fields.material.optional(),
  kind: fields.kind.optional(),
  tone: fields.tone.optional(),
  tag: fields.tag.optional(),
  status: fields.status.default('draft'),
  specs: fields.specs.default({}),
  metaTitle: fields.metaTitle.optional(),
  metaDescription: fields.metaDescription.optional(),
  hsnCode: fields.hsnCode.optional(),
  gstRate: fields.gstRate.optional(),
  stock: z.number().int().min(0).max(100000).default(0),
  lowStockThreshold: z.number().int().min(0).max(10000).default(3),
})
const updateBody = z.object(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])))

const COLS = (b) => [
  ['sku', b.sku], ['slug', b.slug], ['name', b.name], ['description', b.description], ['category_id', b.categoryId], ['material', b.material], ['kind', b.kind],
  ['tone', b.tone], ['price_paise', b.price === undefined ? undefined : paise(b.price)], ['mrp_paise', b.mrp === undefined ? undefined : paise(b.mrp)], ['tag', b.tag],
  ['status', b.status], ['specs', jsonb(b.specs), 'jsonb'], ['meta_title', b.metaTitle], ['meta_description', b.metaDescription],
  ['hsn_code', b.hsnCode], ['gst_rate', b.gstRate],
]

const toAdmin = (r) => ({
  id: r.id, sku: r.sku, slug: r.slug, name: r.name, description: r.description, categoryId: r.category_id, category: r.category_slug, categoryName: r.category_name,
  material: r.material, kind: r.kind, tone: r.tone, price: rupees(r.price_paise), mrp: rupees(r.mrp_paise), tag: r.tag, status: r.status, specs: r.specs || {},
  metaTitle: r.meta_title, metaDescription: r.meta_description, createdAt: r.created_at, updatedAt: r.updated_at,
  hsnCode: r.hsn_code ?? null, gstRate: r.gst_rate ?? null,
  stockByFinish: !!r.stock_by_finish,
  ...(r.qty_on_hand !== undefined ? { stock: { onHand: r.qty_on_hand ?? 0, reserved: r.qty_reserved ?? 0, available: Math.max((r.qty_on_hand ?? 0) - (r.qty_reserved ?? 0), 0), lowStockThreshold: r.low_stock_threshold ?? 3, allowBackorder: !!r.allow_backorder } } : {}),
})

const SELECT = `select p.*, c.slug as category_slug, c.name as category_name, i.qty_on_hand, i.qty_reserved, i.low_stock_threshold, i.allow_backorder
                from products p join categories c on c.id = p.category_id left join inventory i on i.product_id = p.id`

async function detail(q, id) {
  const p = (await q(`${SELECT} where p.id = $1`, [id])).rows[0]
  if (!p) throw notFound('Product not found')
  const [im, fin] = await Promise.all([
    q(`select id, url, alt, sort_order, is_primary, variants, width, height from product_images where product_id = $1 order by is_primary desc, sort_order, created_at`, [id]),
    q(`select id, name, swatch_hex, price_delta_paise, sort_order, is_active, qty_on_hand, qty_reserved from product_variants where product_id = $1 order by sort_order, name`, [id]),
  ])
  return {
    ...toAdmin(p),
    images: im.rows.map((i) => ({ id: i.id, url: i.url, alt: i.alt, sortOrder: i.sort_order, isPrimary: i.is_primary, width: i.width, height: i.height, variants: i.variants, srcset: srcsetOf(i.variants) })),
    finishes: fin.rows.map((f) => ({
      id: f.id, name: f.name, tone: f.swatch_hex, priceDelta: rupees(f.price_delta_paise), sortOrder: f.sort_order, isActive: f.is_active,
      ...(p.stock_by_finish ? { stock: { onHand: f.qty_on_hand, reserved: f.qty_reserved, available: Math.max(f.qty_on_hand - f.qty_reserved, 0) } } : {}),
    })),
  }
}

function checkPrices(price, mrp) {
  if (price !== undefined && mrp !== undefined && mrp < price) throw unprocessable('MRP must be greater than or equal to the selling price', [{ path: 'mrp', message: 'MRP must be >= price' }], 'INVALID_PRICE')
}

async function guardArchive(q, productId) {
  const { rows } = await q(
    `select distinct cb.slug, cb.name from combos cb join combo_slots s on s.combo_id = cb.id left join combo_slot_options o on o.slot_id = s.id
     where cb.status = 'active' and (s.default_product_id = $1 or o.product_id = $1)`, [productId])
  if (rows.length) throw conflict('This product is used by active combos; remove it from them first', rows, 'PRODUCT_IN_COMBO')
}

// ---------- list / detail ----------
const AVAIL = 'greatest(coalesce(i.qty_on_hand, 0) - coalesce(i.qty_reserved, 0), 0)'
const SORTS = { newest: 'p.created_at desc, p.name', name: 'p.name', price_asc: 'p.price_paise, p.name', price_desc: 'p.price_paise desc, p.name', stock_asc: `${AVAIL} asc, p.name` }

productsRouter.get('/', validate({ query: z.object({ q: z.string().trim().max(100).optional(), status: z.enum(['draft', 'active', 'archived']).optional(), category: slugField.optional(), stock: z.enum(['in', 'low', 'out']).optional(), sort: z.enum(Object.keys(SORTS)).default('newest'), page: pagination.page, limit: pagination.limit }) }), async (req, res) => {
  const f = req.validQuery
  const where = ['true']
  const params = []
  if (f.q) { params.push(like(f.q)); where.push(`(p.name ilike $${params.length} or p.sku ilike $${params.length} or p.slug ilike $${params.length})`) }
  if (f.status) { params.push(f.status); where.push(`p.status = $${params.length}`) }
  if (f.category) { params.push(f.category); where.push(`c.slug = $${params.length}`) }
  if (f.stock === 'out') where.push(`${AVAIL} = 0`)
  if (f.stock === 'low') where.push(`${AVAIL} > 0 and ${AVAIL} <= coalesce(i.low_stock_threshold, 3)`)
  if (f.stock === 'in') where.push(`${AVAIL} > coalesce(i.low_stock_threshold, 3)`)
  const w = where.join(' and ')
  const total = (await query(`select count(*)::int n from products p join categories c on c.id = p.category_id left join inventory i on i.product_id = p.id where ${w}`, params)).rows[0].n
  const { rows } = await query(`${SELECT} where ${w} order by ${SORTS[f.sort]} limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
  res.json({ items: rows.map(toAdmin), page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) })
})

productsRouter.get('/:id', validate({ params: idParam }), async (req, res) => res.json(await detail(query, req.params.id)))

// ---------- create / update / archive ----------
productsRouter.post('/', validate({ body: createBody }), async (req, res) => {
  const b = req.body
  checkPrices(b.price, b.mrp)
  const out = await tx(async (q) => {
    const cat = (await q(`select 1 from categories where id = $1`, [b.categoryId])).rows[0]
    if (!cat) throw unprocessable('Category does not exist', [{ path: 'categoryId', message: 'Unknown category' }])
    const row = (await q(
      `insert into products (sku, slug, name, description, category_id, material, kind, tone, price_paise, mrp_paise, tag, status, specs, meta_title, meta_description)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15) returning id`,
      [b.sku, b.slug || slugify(b.name), b.name, b.description ?? null, b.categoryId, b.material ?? null, b.kind ?? null, b.tone ?? null, paise(b.price), paise(b.mrp), b.tag ?? null, b.status, JSON.stringify(b.specs), b.metaTitle ?? null, b.metaDescription ?? null])).rows[0]
    await q(`insert into inventory (product_id, qty_on_hand, low_stock_threshold) values ($1,$2,$3)`, [row.id, b.stock, b.lowStockThreshold])
    if (b.hsnCode != null || b.gstRate != null) await updateRow(q, 'products', row.id, [['hsn_code', b.hsnCode ?? undefined], ['gst_rate', b.gstRate ?? undefined]])
    if (b.stock > 0) await q(`insert into inventory_movements (product_id, delta, reason, admin_id, note) values ($1,$2,'initial',$3,'created with product')`, [row.id, b.stock, req.admin.id])
    await audit(q, req, 'product.create', 'product', row.id, { sku: b.sku, name: b.name })
    return detail(q, row.id)
  })
  res.status(201).json(out)
})

productsRouter.put('/:id', validate({ params: idParam, body: updateBody }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    const cur = (await q(`select * from products where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Product not found')
    checkPrices(b.price ?? rupees(cur.price_paise), b.mrp ?? rupees(cur.mrp_paise))
    if (b.status === 'archived' && cur.status !== 'archived') await guardArchive(q, cur.id)
    if (b.categoryId && !(await q(`select 1 from categories where id = $1`, [b.categoryId])).rows[0]) throw unprocessable('Category does not exist', [{ path: 'categoryId', message: 'Unknown category' }])
    await updateRow(q, 'products', cur.id, COLS(b))
    await audit(q, req, 'product.update', 'product', cur.id, b)
    return detail(q, cur.id)
  })
  res.json(out)
})

productsRouter.delete('/:id', validate({ params: idParam }), async (req, res) => {
  await tx(async (q) => {
    const cur = (await q(`select id from products where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Product not found')
    await guardArchive(q, cur.id)
    await q(`update products set status = 'archived' where id = $1`, [cur.id])
    await audit(q, req, 'product.archive', 'product', cur.id)
  })
  res.json({ ok: true, archived: true })
})

// ---------- bulk status / duplicate / permanent delete ----------
const BULK_STATUS = { activate: 'active', draft: 'draft', archive: 'archived' }

// Each product is changed on its own: one that cannot be archived (used by an active combo) is reported, the rest still change.
productsRouter.post('/bulk', validate({ body: z.object({ ids: z.array(uuid).min(1).max(100), action: z.enum(Object.keys(BULK_STATUS)) }) }), async (req, res) => {
  const to = BULK_STATUS[req.body.action]
  const results = []
  for (const id of [...new Set(req.body.ids)]) {
    try {
      const changed = await tx(async (q) => {
        const cur = (await q(`select id, status from products where id = $1 for update`, [id])).rows[0]
        if (!cur) throw notFound('Product not found')
        if (cur.status === to) return false
        if (to === 'archived') await guardArchive(q, id)
        await q(`update products set status = $2 where id = $1`, [id, to])
        await audit(q, req, to === 'archived' ? 'product.archive' : 'product.update', 'product', id, { status: to, bulk: true })
        return true
      })
      results.push({ id, ok: true, changed })
    } catch (e) {
      if (!(e instanceof AppError)) throw e
      results.push({ id, ok: false, code: e.code, reason: e.message })
    }
  }
  res.json({ updated: results.filter((r) => r.ok && r.changed).length, unchanged: results.filter((r) => r.ok && !r.changed).length, failed: results.filter((r) => !r.ok).length, results })
})

async function freeValue(q, column, wanted, max) {
  for (let n = 1; n < 100; n++) {
    const suffix = n === 1 ? '' : `-${n}`
    const v = `${wanted.slice(0, max - suffix.length)}${suffix}`
    if (!(await q(`select 1 from products where ${column} = $1`, [v])).rows[0]) return v
  }
  throw conflict(`Could not find a free ${column}; set one yourself`, undefined, 'DUPLICATE_NAME_EXHAUSTED')
}

// A draft copy with the same details, finishes and photos (photos are shared, not re-uploaded) and no stock.
productsRouter.post('/:id/duplicate', validate({ params: idParam, body: z.object({ sku: fields.sku.optional(), name: fields.name.optional() }) }), async (req, res) => {
  const out = await tx(async (q) => {
    const cur = (await q(`select * from products where id = $1`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Product not found')
    const name = req.body.name || `${cur.name} (copy)`.slice(0, 200)
    let sku = req.body.sku
    if (sku && (await q(`select 1 from products where sku = $1`, [sku])).rows[0]) throw conflict('That SKU is already used', [{ path: 'sku', message: 'SKU already used' }], 'DUPLICATE_SKU')
    sku ||= await freeValue(q, 'sku', `${cur.sku}-COPY`, 40)
    const slug = await freeValue(q, 'slug', slugify(name) || `${cur.slug}-copy`, 120)
    const row = (await q(
      `insert into products (sku, slug, name, description, category_id, material, kind, tone, price_paise, mrp_paise, tag, status, specs, meta_title, meta_description, hsn_code, gst_rate, stock_by_finish)
       select $2, $3, $4, description, category_id, material, kind, tone, price_paise, mrp_paise, tag, 'draft', specs, meta_title, meta_description, hsn_code, gst_rate, stock_by_finish
       from products where id = $1 returning id`, [cur.id, sku, slug, name])).rows[0]
    await q(`insert into inventory (product_id, qty_on_hand, low_stock_threshold, allow_backorder)
             select $2, 0, coalesce(i.low_stock_threshold, 3), coalesce(i.allow_backorder, false) from (select 1) x left join inventory i on i.product_id = $1`, [cur.id, row.id])
    await q(`insert into product_variants (product_id, name, swatch_hex, price_delta_paise, sort_order, is_active)
             select $2, name, swatch_hex, price_delta_paise, sort_order, is_active from product_variants where product_id = $1`, [cur.id, row.id])
    await q(`insert into product_images (product_id, url, alt, sort_order, is_primary, variants, width, height)
             select $2, url, alt, sort_order, is_primary, variants, width, height from product_images where product_id = $1`, [cur.id, row.id])
    await audit(q, req, 'product.duplicate', 'product', row.id, { from: cur.id, sku })
    return detail(q, row.id)
  })
  res.status(201).json(out)
})

// Only archived products that were never ordered (order lines keep a link to their product) and are in no combo.
// Reviews and wishlist entries of the product are removed with it.
productsRouter.delete('/:id/permanent', validate({ params: idParam }), async (req, res) => {
  const urls = await tx(async (q) => {
    const cur = (await q(`select id, sku, name, status from products where id = $1 for update`, [req.params.id])).rows[0]
    if (!cur) throw notFound('Product not found')
    if (cur.status !== 'archived') throw conflict('Archive the product first; only archived products can be deleted for good', undefined, 'NOT_ARCHIVED')
    const combos = (await q(
      `select distinct cb.slug, cb.name from combos cb join combo_slots s on s.combo_id = cb.id left join combo_slot_options o on o.slot_id = s.id
       where s.default_product_id = $1 or o.product_id = $1`, [cur.id])).rows
    if (combos.length) throw conflict('This product is still part of a combo (also archived ones); remove it from them first', combos, 'PRODUCT_IN_COMBO')
    const sold = (await q(`select count(distinct order_id)::int n from order_items where product_id = $1`, [cur.id])).rows[0].n
    if (sold) throw conflict(`This product is on ${sold} past order${sold === 1 ? '' : 's'}, so it is kept for your records. Archived products stay hidden from the shop.`, { orders: sold }, 'PRODUCT_HAS_ORDERS')
    const imgs = (await q(`select url, variants from product_images where product_id = $1`, [cur.id])).rows
    await q(`delete from products where id = $1`, [cur.id])
    await audit(q, req, 'product.delete', 'product', cur.id, { sku: cur.sku, name: cur.name })
    return imgs.flatMap(urlsOf)
  })
  await removeUnusedImages(query, urls) // photos shared with a duplicate stay
  res.json({ ok: true, deleted: true })
})

productsRouter.put('/:id/specs', validate({ params: idParam, body: z.object({ specs }) }), async (req, res) => {
  await tx(async (q) => {
    if (!(await updateRow(q, 'products', req.params.id, [['specs', jsonb(req.body.specs), 'jsonb']]))) throw notFound('Product not found')
    await audit(q, req, 'product.specs', 'product', req.params.id, req.body.specs)
  })
  res.json({ specs: req.body.specs })
})

// ---------- images ----------
async function setPrimary(q, productId, imageId) {
  await q(`update product_images set is_primary = false where product_id = $1 and is_primary and id <> $2`, [productId, imageId])
  await q(`update product_images set is_primary = true where id = $1`, [imageId])
}

// img: { url, alt?, primary?, variants?, width?, height? } (variants / size come from the image pipeline; null for URL images)
export async function addImage(q, req, productId, img) {
  if (!(await q(`select 1 from products where id = $1 for update`, [productId])).rows[0]) throw notFound('Product not found')
  const n = (await q(`select count(*)::int n, coalesce(max(sort_order), -1) + 1 as next from product_images where product_id = $1`, [productId])).rows[0]
  if (n.n >= 20) throw unprocessable('A product can have at most 20 images', undefined, 'IMAGE_LIMIT')
  const row = (await q(
    `insert into product_images (product_id, url, alt, sort_order, is_primary, variants, width, height) values ($1,$2,$3,$4,false,$5::jsonb,$6,$7) returning id`,
    [productId, img.url, img.alt || null, n.next, img.variants ? JSON.stringify(img.variants) : null, img.width ?? null, img.height ?? null])).rows[0]
  const hasPrimary = (await q(`select 1 from product_images where product_id = $1 and is_primary`, [productId])).rows[0]
  if (img.primary || !hasPrimary) await setPrimary(q, productId, row.id)
  await audit(q, req, 'product.image.add', 'product', productId, { imageId: row.id, ...(img.source ? { source: img.source } : {}) })
  return row.id
}

// Multipart: up to 10 files in "images" (and/or the legacy single "file"). Each file is processed on its own: the ones that are
// not real images are listed in `rejected`, the rest are saved (201). Nothing saved at all -> 400.
productsRouter.post('/:id/images', removeTempFiles, upload, validate({ params: idParam, body: z.object({ alt: z.string().max(200).optional(), primary: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const files = [...(req.files?.images || []), ...(req.files?.file || [])]
  if (!files.length) throw badRequest('Attach images in the "images" field (up to 10) or one image in "file"', undefined, 'FILE_REQUIRED')
  const have = (await query(`select (select count(*)::int from product_images where product_id = p.id) as n from products p where p.id = $1`, [req.params.id])).rows[0]
  if (!have) throw notFound('Product not found')
  if (have.n + files.length > 20) throw unprocessable(`A product can have at most 20 images (this one has ${have.n})`, undefined, 'IMAGE_LIMIT')
  const { ready, rejected } = await storeUploads(files)
  if (!ready.length) {
    const one = rejected.length === 1 ? rejected[0] : null
    throw badRequest(one ? one.reason : 'None of the files is a usable JPEG, PNG, WebP or GIF image', { rejected }, one ? one.code : 'NO_VALID_IMAGES')
  }
  const uploaded = []
  try {
    await tx(async (q) => {
      for (const [k, r] of ready.entries()) {
        const imageId = await addImage(q, req, req.params.id, { ...r.image, alt: req.body.alt, primary: req.body.primary === 'true' && k === 0 })
        uploaded.push({ file: r.file, imageId })
      }
    })
  } catch (e) {
    await removeUnusedImages(query, ready.flatMap((r) => urlsOf(r.image)))
    throw e
  }
  res.status(201).json({ ...(await detail(query, req.params.id)), uploaded, rejected })
})

// With IMAGE_URL_COPY (default on) the photo is downloaded, resized and stored like an upload; otherwise the address is linked as-is.
productsRouter.post('/:id/images/url', validate({ params: idParam, body: z.object({ url: z.url({ protocol: /^https?$/ }).max(2048), alt: z.string().max(200).optional(), primary: z.boolean().optional() }) }), async (req, res) => {
  if (!(await query(`select 1 from products where id = $1`, [req.params.id])).rows[0]) throw notFound('Product not found')
  const img = urlCopyEnabled() ? await copyRemoteImage(req.body.url) : { url: req.body.url }
  try {
    await tx((q) => addImage(q, req, req.params.id, { ...img, alt: req.body.alt, primary: req.body.primary, source: img.source ? 'url' : undefined }))
  } catch (e) {
    if (img.variants) await removeImages(urlsOf(img))
    throw e
  }
  res.status(201).json({ ...(await detail(query, req.params.id)), copied: !!img.variants })
})

// `isPrimary: true` is the documented name; `primary: true` keeps working.
productsRouter.patch('/:id/images/:imageId', validate({ params: z.object({ id: uuid, imageId: uuid }), body: z.object({ alt: z.string().max(200).nullable().optional(), sortOrder: z.number().int().min(0).max(1000).optional(), primary: z.literal(true).optional(), isPrimary: z.literal(true).optional() }) }), async (req, res) => {
  await tx(async (q) => {
    const im = (await q(`select id from product_images where id = $1 and product_id = $2 for update`, [req.params.imageId, req.params.id])).rows[0]
    if (!im) throw notFound('Image not found')
    await updateRow(q, 'product_images', im.id, [['alt', req.body.alt], ['sort_order', req.body.sortOrder]])
    if (req.body.primary || req.body.isPrimary) await setPrimary(q, req.params.id, im.id)
    await audit(q, req, 'product.image.update', 'product', req.params.id, req.body)
  })
  res.json(await detail(query, req.params.id))
})

productsRouter.delete('/:id/images/:imageId', validate({ params: z.object({ id: uuid, imageId: uuid }) }), async (req, res) => {
  let gone
  await tx(async (q) => {
    const im = (await q(`delete from product_images where id = $1 and product_id = $2 returning url, is_primary, variants`, [req.params.imageId, req.params.id])).rows[0]
    if (!im) throw notFound('Image not found')
    gone = im
    if (im.is_primary) {
      const next = (await q(`select id from product_images where product_id = $1 order by sort_order, created_at limit 1`, [req.params.id])).rows[0]
      if (next) await setPrimary(q, req.params.id, next.id)
    }
    await audit(q, req, 'product.image.delete', 'product', req.params.id, { imageId: req.params.imageId })
  })
  await removeUnusedImages(query, urlsOf(gone)) // stored files only, and only when no other image row still uses them
  res.json(await detail(query, req.params.id))
})

// ---------- finishes ----------
const finishFields = { name: z.string().trim().min(1).max(60), tone: hex.nullable(), priceDelta: z.number().min(-10_000_000).max(10_000_000), sortOrder: z.number().int().min(0).max(100), isActive: z.boolean() }
const finishBody = z.object({ ...finishFields, tone: finishFields.tone.optional(), priceDelta: finishFields.priceDelta.default(0), sortOrder: finishFields.sortOrder.default(0), isActive: finishFields.isActive.default(true) })
// an update changes only what it sends (no defaults: a missing field is left as it is)
const finishUpdate = z.object(Object.fromEntries(Object.entries(finishFields).map(([k, v]) => [k, v.optional()])))

async function checkFinishPrice(q, productId, priceDelta) {
  if (priceDelta === undefined || priceDelta >= 0) return
  const p = (await q(`select price_paise from products where id = $1`, [productId])).rows[0]
  if (p && Number(p.price_paise) + paise(priceDelta) < 0) throw unprocessable('The finish would make the price negative', [{ path: 'priceDelta', message: `At least -${rupees(p.price_paise)}` }], 'INVALID_PRICE')
}

productsRouter.post('/:id/finishes', validate({ params: idParam, body: finishBody }), async (req, res) => {
  const b = req.body
  await tx(async (q) => {
    if (!(await q(`select 1 from products where id = $1`, [req.params.id])).rows[0]) throw notFound('Product not found')
    await checkFinishPrice(q, req.params.id, b.priceDelta)
    const f = (await q(`insert into product_variants (product_id, name, swatch_hex, price_delta_paise, sort_order, is_active) values ($1,$2,$3,$4,$5,$6) returning id`, [req.params.id, b.name, b.tone ?? null, paise(b.priceDelta), b.sortOrder, b.isActive])).rows[0]
    await audit(q, req, 'product.finish.add', 'product', req.params.id, { finishId: f.id, name: b.name })
  })
  res.status(201).json(await detail(query, req.params.id))
})

productsRouter.put('/:id/finishes/:fid', validate({ params: z.object({ id: uuid, fid: uuid }), body: finishUpdate }), async (req, res) => {
  const b = req.body
  await tx(async (q) => {
    const f = (await q(`select id from product_variants where id = $1 and product_id = $2`, [req.params.fid, req.params.id])).rows[0]
    if (!f) throw notFound('Finish not found')
    await checkFinishPrice(q, req.params.id, b.priceDelta)
    await updateRow(q, 'product_variants', f.id, [['name', b.name], ['swatch_hex', b.tone], ['price_delta_paise', b.priceDelta === undefined ? undefined : paise(b.priceDelta)], ['sort_order', b.sortOrder], ['is_active', b.isActive]])
    await audit(q, req, 'product.finish.update', 'product', req.params.id, { finishId: f.id, ...b })
  })
  res.json(await detail(query, req.params.id))
})

productsRouter.delete('/:id/finishes/:fid', validate({ params: z.object({ id: uuid, fid: uuid }) }), async (req, res) => {
  await tx(async (q) => {
    const f = (await q(`select v.qty_on_hand, v.qty_reserved, p.stock_by_finish from product_variants v join products p on p.id = v.product_id where v.id = $1 and v.product_id = $2 for update of v`, [req.params.fid, req.params.id])).rows[0]
    if (!f) throw notFound('Finish not found')
    if (f.stock_by_finish && (f.qty_on_hand > 0 || f.qty_reserved > 0)) throw conflict('This finish still has stock; move its units to another finish (set it to 0) first', { onHand: f.qty_on_hand, reserved: f.qty_reserved }, 'FINISH_HAS_STOCK')
    await q(`delete from product_variants where id = $1`, [req.params.fid])
    await audit(q, req, 'product.finish.delete', 'product', req.params.id, { finishId: req.params.fid })
  })
  res.json(await detail(query, req.params.id))
})
