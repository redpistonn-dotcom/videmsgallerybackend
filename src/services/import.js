// Bulk CSV import: validate (set-based, no per-row DB round trips) -> store validated rows in import_batches.summary
// -> apply all valid rows in ONE transaction using batched unnest() statements. Upsert key = SKU.
import { parse } from 'csv-parse/sync'
import { query, tx } from '../db/index.js'
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js'
import { slugify } from '../lib/slug.js'
import { logger } from '../lib/logger.js'
import { removeUnusedImages, urlsOf } from './images.js'
import { copyRemoteImage, urlCopyEnabled } from './remoteImage.js'
import { removeImages } from './storage.js'

export const MAX_ROWS = 20000
const CHUNK = 1000

export const COLUMNS = {
  products: ['sku', 'name', 'slug', 'category', 'price', 'mrp', 'material', 'description', 'tag', 'kind', 'tone', 'status', 'stock', 'low_stock_threshold', 'image_urls'],
  stock: ['sku', 'stock', 'low_stock_threshold', 'finish'],
  prices: ['sku', 'price', 'mrp'],
}
const REQUIRED = { products: ['sku', 'name', 'category', 'price', 'mrp'], stock: ['sku', 'stock'], prices: ['sku', 'price'] }
const ALIASES = { category_slug: 'category', image_url: 'image_urls', images: 'image_urls', qty: 'stock', stock_qty: 'stock', selling_price: 'price' }

export const DOC = {
  products: 'Required: sku, name, category (category slug), price, mrp (rupees, max 2 decimals, mrp >= price). Optional: slug (defaults from name), material, description, tag, kind, tone (#rrggbb), status (draft|active|archived, default draft), stock, low_stock_threshold, image_urls (http(s) URLs separated by | ; the first is the primary image and the list REPLACES existing images). Existing SKU = update (blank cells keep current values); new SKU = create.',
  stock: 'Required: sku (must exist), stock (absolute on-hand quantity, not below reserved units). Optional: low_stock_threshold, finish (required for products that count stock per finish: one row per finish).',
  prices: 'Required: sku (must exist), price. Optional: mrp (kept as-is when blank; must stay >= price).',
}

export function templateCsv(kind) {
  const rows = {
    products: ['VG-1001,Aria Bench,aria-bench,sofas,12900,16800,Teak wood,Upholstered bench,New,sofa,#7B1E2E,active,10,3,https://example.com/img/aria-1.jpg|https://example.com/img/aria-2.jpg', 'VG-0001,,,,38900,52900,,,,,,,25,,'],
    stock: ['VG-0001,25,3,'],
    prices: ['VG-0001,38900,52900'],
  }[kind]
  return [COLUMNS[kind].join(','), ...rows].join('\n') + '\n'
}

export function parseCsv(buffer, kind) {
  let records
  try {
    records = parse(buffer, {
      bom: true, columns: (h) => h.map((x) => { const k = String(x).trim().toLowerCase().replace(/\s+/g, '_'); return ALIASES[k] || k }),
      skip_empty_lines: true, trim: true, relax_quotes: false, relax_column_count: false, max_record_size: 200_000,
    })
  } catch (e) {
    throw badRequest(`Could not read the CSV: ${String(e.message).slice(0, 200)}`, undefined, 'INVALID_CSV')
  }
  if (!records.length) throw badRequest('The CSV has no data rows', undefined, 'INVALID_CSV')
  if (records.length > MAX_ROWS) throw new AppError(413, 'TOO_MANY_ROWS', `At most ${MAX_ROWS} rows per file`)
  const missing = REQUIRED[kind].filter((c) => !(c in records[0]))
  if (missing.length) throw badRequest(`Missing required column(s): ${missing.join(', ')}`, { required: REQUIRED[kind], found: Object.keys(records[0]) }, 'INVALID_CSV')
  return records
}

const MONEY = /^\d{1,9}(\.\d{1,2})?$/
const toPaise = (s) => Math.round(Number(s) * 100)
const intIn = (s, lo, hi) => (/^\d{1,9}$/.test(s) && Number(s) >= lo && Number(s) <= hi ? Number(s) : null)

function parseUrls(s) {
  const out = []
  for (const part of s.split('|').map((x) => x.trim()).filter(Boolean)) {
    let u
    try { u = new URL(part) } catch { return { error: `Invalid image URL: ${part.slice(0, 80)}` } }
    if (!['http:', 'https:'].includes(u.protocol) || part.length > 2048) return { error: `Image URL must be http(s) and under 2048 chars: ${part.slice(0, 80)}` }
    if (out.includes(part)) return { error: `Duplicate image URL: ${part.slice(0, 80)}` }
    out.push(part)
  }
  if (out.length > 20) return { error: 'At most 20 images per product' }
  return { urls: out }
}

// Pure-ish validation. `db` = { categories: Map(slug -> id), bySku: Map, bySlug: Map(slug -> sku) } loaded with 2-3 set-based queries.
export function validateRecords(kind, records, db) {
  const errors = []
  const valid = []
  let errorRows = 0
  const seenSku = new Map()
  const seenSlug = new Map()
  records.forEach((r, i) => {
    const row = i + 2
    const errs = []
    const bad = (field, message) => errs.push({ row, field, message })

    const sku = r.sku || ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/.test(sku)) bad('sku', 'SKU is required (2-40 letters, digits, . _ -)')
    // stock files may list a SKU once per finish; everything else once per SKU
    else if (seenSku.has(kind === 'stock' ? `${sku}|${String(r.finish || '').trim().toLowerCase()}` : sku)) bad('sku', `Duplicate ${kind === 'stock' && r.finish ? 'SKU and finish' : 'SKU'} in file (first seen on row ${seenSku.get(kind === 'stock' ? `${sku}|${String(r.finish || '').trim().toLowerCase()}` : sku)})`)
    else seenSku.set(kind === 'stock' ? `${sku}|${String(r.finish || '').trim().toLowerCase()}` : sku, row)
    const ex = db.bySku.get(sku)

    let out = { sku }
    const price = r.price ?? ''
    const mrp = r.mrp ?? ''
    if (price !== '' && !MONEY.test(price)) bad('price', 'Price must be a positive number with at most 2 decimals')
    if (mrp !== '' && !MONEY.test(mrp)) bad('mrp', 'MRP must be a positive number with at most 2 decimals')
    if (price !== '' && MONEY.test(price) && toPaise(price) <= 0) bad('price', 'Price must be greater than 0')
    const pricePaise = price !== '' && MONEY.test(price) ? toPaise(price) : null
    const mrpPaise = mrp !== '' && MONEY.test(mrp) ? toPaise(mrp) : null
    const effPrice = pricePaise ?? (ex ? ex.price_paise : null)
    const effMrp = mrpPaise ?? (ex ? ex.mrp_paise : null)
    if (effPrice !== null && effMrp !== null && effMrp < effPrice && !errs.some((e) => e.field === 'price' || e.field === 'mrp')) bad('mrp', 'MRP must be greater than or equal to the price')
    out = { ...out, pricePaise, mrpPaise }

    if (kind === 'products') {
      const isNew = !ex
      if (isNew) {
        for (const f of ['name', 'category', 'price', 'mrp']) if (!r[f]) bad(f, `${f} is required for a new product`)
      }
      if (r.name && (r.name.length < 2 || r.name.length > 200)) bad('name', 'Name must be 2-200 characters')
      let categoryId = null
      if (r.category) {
        categoryId = db.categories.get(r.category.toLowerCase()) || null
        if (!categoryId) bad('category', `Unknown category "${r.category.slice(0, 60)}"`)
      }
      let slug = null
      if (r.slug) {
        slug = r.slug.toLowerCase()
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 120) bad('slug', 'Slug: lowercase letters, digits and hyphens only')
      } else if (isNew && r.name) slug = slugify(r.name)
      if (slug && !errs.some((e) => e.field === 'slug')) {
        const owner = db.bySlug.get(slug)
        if (owner && owner !== sku) bad('slug', `Slug "${slug}" is already used by SKU ${owner}`)
        else if (seenSlug.has(slug) && seenSlug.get(slug).sku !== sku) bad('slug', `Duplicate slug in file (row ${seenSlug.get(slug).row})`)
        else seenSlug.set(slug, { sku, row })
      }
      if (r.material && r.material.length > 200) bad('material', 'Material is too long (max 200)')
      if (r.description && r.description.length > 5000) bad('description', 'Description is too long (max 5000)')
      if (r.tag && r.tag.length > 30) bad('tag', 'Tag is too long (max 30)')
      if (r.kind && r.kind.length > 40) bad('kind', 'Kind is too long (max 40)')
      if (r.tone && !/^#[0-9a-fA-F]{6}$/.test(r.tone)) bad('tone', 'Tone must look like #rrggbb')
      if (r.status && !['draft', 'active', 'archived'].includes(r.status)) bad('status', 'Status must be draft, active or archived')
      let images = null
      if (r.image_urls) {
        const p = parseUrls(r.image_urls)
        if (p.error) bad('image_urls', p.error)
        else images = p.urls
      }
      out = { ...out, name: r.name || null, slug, categoryId, material: r.material || null, description: r.description || null, tag: r.tag || null, kind: r.kind || null, tone: r.tone || null, status: r.status || (isNew ? 'draft' : null), images }
    }

    if (kind === 'stock' || kind === 'products') {
      let stock = null
      if (r.stock !== undefined && r.stock !== '') {
        stock = intIn(r.stock, 0, 1_000_000)
        if (stock === null) bad('stock', 'Stock must be a whole number between 0 and 1,000,000')
        else if (ex?.stock_by_finish && kind === 'products') bad('stock', 'This product counts stock per finish; use a stock file with a finish column')
        else if (ex && !ex.stock_by_finish && stock < ex.qty_reserved) bad('stock', `Stock cannot be below the ${ex.qty_reserved} unit(s) reserved by open orders`)
      } else if (kind === 'stock') bad('stock', 'stock is required')
      let finishId = null
      if (kind === 'stock' && ex) {
        const name = (r.finish || '').trim().toLowerCase()
        if (ex.stock_by_finish) {
          const f = name ? (ex.finishes || []).find((x) => x.name.toLowerCase() === name) : null
          if (!name) bad('finish', 'This product counts stock per finish; add the finish name')
          else if (!f) bad('finish', `Unknown finish "${r.finish.slice(0, 60)}"`)
          else {
            finishId = f.id
            if (stock !== null && stock < f.qty_reserved) bad('stock', `Stock cannot be below the ${f.qty_reserved} unit(s) of ${f.name} reserved by open orders`)
          }
        } else if (name) bad('finish', 'This product does not count stock per finish; leave finish empty')
      }
      let thr = null
      if (r.low_stock_threshold !== undefined && r.low_stock_threshold !== '') {
        thr = intIn(r.low_stock_threshold, 0, 10000)
        if (thr === null) bad('low_stock_threshold', 'Threshold must be a whole number between 0 and 10,000')
      }
      out = { ...out, stock, threshold: thr, ...(finishId ? { finishId } : {}) }
    }

    if (kind !== 'products') {
      if (!ex && !errs.some((e) => e.field === 'sku')) bad('sku', 'Unknown SKU: it must already exist')
      if (kind === 'prices' && price === '') bad('price', 'price is required')
    }

    if (errs.length) { errorRows++; errors.push(...errs) } else valid.push(out)
  })
  return { valid, errors, errorRows }
}

export async function loadValidationContext(q, kind, records) {
  const skus = [...new Set(records.map((r) => r.sku).filter(Boolean))]
  const slugs = [...new Set(records.map((r) => (r.slug ? r.slug.toLowerCase() : (kind === 'products' && r.name ? slugify(r.name) : null))).filter(Boolean))]
  const prods = (await q(
    `select p.sku, p.slug, p.price_paise, p.mrp_paise, p.stock_by_finish, coalesce(i.qty_reserved, 0) as qty_reserved,
            case when p.stock_by_finish then (select jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name, 'qty_reserved', v.qty_reserved)) from product_variants v where v.product_id = p.id) end as finishes
     from products p left join inventory i on i.product_id = p.id where p.sku = any($1::text[]) or p.slug = any($2::text[])`, [skus, slugs])).rows
  const bySku = new Map(prods.filter((p) => skus.includes(p.sku)).map((p) => [p.sku, p]))
  const bySlug = new Map(prods.map((p) => [p.slug, p.sku]))
  const categories = new Map((await q(`select slug, id from categories`)).rows.map((c) => [c.slug.toLowerCase(), c.id]))
  return { bySku, bySlug, categories }
}

export async function validateUpload({ kind, filename, buffer, adminId }) {
  const records = parseCsv(buffer, kind)
  const ctx = await loadValidationContext(query, kind, records)
  const { valid, errors, errorRows } = validateRecords(kind, records, ctx)
  const shown = errors.slice(0, 200)
  const b = (await query(
    `insert into import_batches (admin_id, kind, filename, status, total_rows, ok_rows, error_rows, errors, summary) values ($1,$2,$3,'validated',$4,$5,$6,$7::jsonb,$8::jsonb) returning id`,
    [adminId, kind, String(filename || 'upload.csv').slice(0, 200), records.length, valid.length, errorRows, JSON.stringify(shown), JSON.stringify({ rows: valid })])).rows[0]
  return { batchId: b.id, kind, filename, totalRows: records.length, okRows: valid.length, errorRows, errors: shown, errorsTruncated: errors.length > shown.length }
}

export async function getBatch(id) {
  const b = (await query(`select id, kind, filename, status, total_rows, ok_rows, error_rows, errors, created_at, applied_at, summary - 'rows' as summary from import_batches where id = $1`, [id])).rows[0]
  if (!b) throw notFound('Import batch not found')
  return { id: b.id, kind: b.kind, filename: b.filename, status: b.status, totalRows: b.total_rows, okRows: b.ok_rows, errorRows: b.error_rows, errors: b.errors, summary: b.summary, createdAt: b.created_at, appliedAt: b.applied_at }
}

const col = (rows, f) => rows.map(f)

async function applyProducts(q, rows, adminId, copies = new Map(), unsafe = new Set()) {
  const out = { created: 0, updated: 0, imagesSet: 0, stockChanged: 0 }
  const replaced = []
  const skus = rows.map((r) => r.sku)
  const existing = new Map((await q(`select id, sku from products where sku = any($1::text[])`, [skus])).rows.map((p) => [p.sku, p.id]))
  const creates = rows.filter((r) => !existing.has(r.sku))
  const updates = rows.filter((r) => existing.has(r.sku))
  const ids = new Map(existing)

  for (let i = 0; i < creates.length; i += CHUNK) {
    const c = creates.slice(i, i + CHUNK)
    const res = await q(
      `insert into products (sku, slug, name, description, category_id, material, kind, tone, price_paise, mrp_paise, tag, status)
       select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::text[], $8::text[], $9::bigint[], $10::bigint[], $11::text[], $12::text[]) returning id, sku`,
      [col(c, (r) => r.sku), col(c, (r) => r.slug), col(c, (r) => r.name), col(c, (r) => r.description), col(c, (r) => r.categoryId), col(c, (r) => r.material), col(c, (r) => r.kind), col(c, (r) => r.tone),
        col(c, (r) => r.pricePaise), col(c, (r) => r.mrpPaise), col(c, (r) => r.tag), col(c, (r) => r.status || 'draft')])
    for (const p of res.rows) ids.set(p.sku, p.id)
    const bySku = new Map(c.map((r) => [r.sku, r]))
    await q(
      `insert into inventory (product_id, qty_on_hand, low_stock_threshold) select * from unnest($1::uuid[], $2::int[], $3::int[])`,
      [res.rows.map((p) => p.id), res.rows.map((p) => bySku.get(p.sku).stock ?? 0), res.rows.map((p) => bySku.get(p.sku).threshold ?? 3)])
    await q(
      `insert into inventory_movements (product_id, delta, reason, admin_id, note) select pid, qty, 'import', $3::uuid, 'bulk import' from unnest($1::uuid[], $2::int[]) as t(pid, qty) where qty > 0`,
      [res.rows.map((p) => p.id), res.rows.map((p) => bySku.get(p.sku).stock ?? 0), adminId])
    out.created += res.rows.length
  }

  for (let i = 0; i < updates.length; i += CHUNK) {
    const c = updates.slice(i, i + CHUNK)
    await q(
      `update products p set name = coalesce(v.name, p.name), slug = coalesce(v.slug, p.slug), description = coalesce(v.description, p.description), category_id = coalesce(v.cat, p.category_id),
         material = coalesce(v.material, p.material), kind = coalesce(v.kind, p.kind), tone = coalesce(v.tone, p.tone), price_paise = coalesce(v.price, p.price_paise),
         mrp_paise = coalesce(v.mrp, p.mrp_paise), tag = coalesce(v.tag, p.tag), status = coalesce(v.status, p.status)
       from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::text[], $8::text[], $9::bigint[], $10::bigint[], $11::text[], $12::text[]) as v(sku, slug, name, description, cat, material, kind, tone, price, mrp, tag, status)
       where p.sku = v.sku`,
      [col(c, (r) => r.sku), col(c, (r) => r.slug), col(c, (r) => r.name), col(c, (r) => r.description), col(c, (r) => r.categoryId), col(c, (r) => r.material), col(c, (r) => r.kind), col(c, (r) => r.tone),
        col(c, (r) => r.pricePaise), col(c, (r) => r.mrpPaise), col(c, (r) => r.tag), col(c, (r) => r.status)])
    out.updated += c.length
  }
  out.stockChanged = await applyStock(q, updates.map((r) => ({ ...r, id: ids.get(r.sku) })), adminId)

  // image_urls replaces the product's images; the first URL becomes the primary image
  const withImages = rows.filter((r) => r.images && r.images.some((src) => !unsafe.has(src)))
  for (let i = 0; i < withImages.length; i += CHUNK) {
    const c = withImages.slice(i, i + CHUNK)
    const flat = c.flatMap((r) => r.images.filter((src) => !unsafe.has(src)).map((src, n) => ({ pid: ids.get(r.sku), img: copies.get(src) || { url: src }, n })))
    if (!flat.length) continue // every address in these rows was refused: keep the current photos
    const gone = await q(`delete from product_images where product_id = any($1::uuid[]) returning url, variants`, [c.map((r) => ids.get(r.sku))])
    replaced.push(...gone.rows.flatMap(urlsOf))
    await q(
      `insert into product_images (product_id, url, sort_order, is_primary, variants, width, height)
       select * from unnest($1::uuid[], $2::text[], $3::int[], $4::boolean[], $5::jsonb[], $6::int[], $7::int[])`,
      [flat.map((f) => f.pid), flat.map((f) => f.img.url), flat.map((f) => f.n), flat.map((f) => f.n === 0),
        flat.map((f) => (f.img.variants ? JSON.stringify(f.img.variants) : null)), flat.map((f) => f.img.width ?? null), flat.map((f) => f.img.height ?? null)])
    out.imagesSet += c.length
  }
  return { ...out, replaced }
}

const COPY_LIMIT = 200 // photos copied per apply; any beyond are linked as-is

/** Downloads + stores every distinct image URL of a products batch, before the transaction. Returns { copies: Map(src -> image), failed: [{ url, reason }] }. */
async function copyBatchImages(rows) {
  const copies = new Map()
  const failed = []
  const unsafe = new Set() // refused for safety (internal address, odd port, credentials): never stored
  if (!urlCopyEnabled()) return { copies, failed, unsafe }
  const urls = [...new Set(rows.flatMap((r) => r.images || []))]
  const todo = urls.slice(0, COPY_LIMIT)
  for (const url of urls.slice(COPY_LIMIT)) failed.push({ url, reason: `more than ${COPY_LIMIT} photos in one file; linked instead` })
  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const url = todo[next++]
      try { copies.set(url, await copyRemoteImage(url)) } catch (e) {
        if (e?.unsafe) unsafe.add(url)
        failed.push({ url, reason: e instanceof AppError ? e.message : 'could not be copied', ...(e?.unsafe ? { dropped: true } : {}) })
      }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  return { copies, failed, unsafe }
}

// rows: [{ id, stock, threshold }] for products that already exist. Returns how many on-hand quantities changed.
async function applyStock(q, rows, adminId) {
  let changed = 0
  // per-finish rows: set the finish, move the product total by the same difference
  for (const r of rows.filter((x) => x.finishId)) {
    await q(`select 1 from inventory where product_id = $1 for update`, [r.id])
    const v = (await q(`select qty_on_hand from product_variants where id = $1 and product_id = $2 for update`, [r.finishId, r.id])).rows[0]
    if (v && r.stock !== null && r.stock !== v.qty_on_hand) {
      const delta = r.stock - v.qty_on_hand
      await q(`update product_variants set qty_on_hand = $2 where id = $1`, [r.finishId, r.stock])
      await q(`update inventory set qty_on_hand = qty_on_hand + $2 where product_id = $1`, [r.id, delta])
      await q(`insert into inventory_movements (product_id, variant_id, delta, reason, admin_id, note) values ($1,$2,$3,$4,$5,'bulk import')`, [r.id, r.finishId, delta, delta > 0 ? 'import' : 'adjustment', adminId])
      changed++
    }
    if (r.threshold !== null) await q(`update inventory set low_stock_threshold = $2 where product_id = $1`, [r.id, r.threshold])
  }
  const list = rows.filter((r) => !r.finishId && (r.stock !== null || r.threshold !== null))
  for (let i = 0; i < list.length; i += CHUNK) {
    const c = list.slice(i, i + CHUNK)
    const ids = col(c, (r) => r.id)
    const qty = col(c, (r) => r.stock)
    const thr = col(c, (r) => r.threshold)
    await q(`insert into inventory (product_id) select unnest($1::uuid[]) on conflict (product_id) do nothing`, [ids])
    await q(`select product_id from inventory where product_id = any($1::uuid[]) order by product_id for update`, [ids])
    const mv = await q(
      `insert into inventory_movements (product_id, delta, reason, admin_id, note)
       select i.product_id, v.qty - i.qty_on_hand, case when v.qty > i.qty_on_hand then 'import' else 'adjustment' end, $3::uuid, 'bulk import' from inventory i join unnest($1::uuid[], $2::int[]) as v(pid, qty) on v.pid = i.product_id
       where v.qty is not null and v.qty <> i.qty_on_hand returning 1`, [ids, qty, adminId])
    changed += mv.rowCount
    await q(
      `update inventory i set qty_on_hand = coalesce(v.qty, i.qty_on_hand), low_stock_threshold = coalesce(v.thr, i.low_stock_threshold)
       from unnest($1::uuid[], $2::int[], $3::int[]) as v(pid, qty, thr) where i.product_id = v.pid`, [ids, qty, thr])
  }
  return changed
}

async function applyPrices(q, rows) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const c = rows.slice(i, i + CHUNK)
    await q(
      `update products p set price_paise = coalesce(v.price, p.price_paise), mrp_paise = coalesce(v.mrp, p.mrp_paise)
       from unnest($1::text[], $2::bigint[], $3::bigint[]) as v(sku, price, mrp) where p.sku = v.sku`, [col(c, (r) => r.sku), col(c, (r) => r.pricePaise), col(c, (r) => r.mrpPaise)])
  }
  return { updated: rows.length }
}

export async function applyBatch(batchId, { adminId, requireClean = false, audit }) {
  // Photos are downloaded before the transaction (slow network work must not hold row locks); copies of a failed apply are removed again.
  let copies = new Map()
  let failed = []
  let unsafe = new Set()
  let replaced = []
  const pre = (await query(`select kind, status, summary from import_batches where id = $1`, [batchId])).rows[0]
  if (pre?.kind === 'products' && pre.status === 'validated') ({ copies, failed, unsafe } = await copyBatchImages(pre.summary?.rows || []))
  try {
    const out = await tx(async (q) => {
      const b = (await q(`select * from import_batches where id = $1 for update`, [batchId])).rows[0]
      if (!b) throw notFound('Import batch not found')
      if (b.status !== 'validated') throw conflict(`This batch is already ${b.status}`, { status: b.status }, 'BATCH_NOT_APPLICABLE')
      if (requireClean && b.error_rows > 0) throw conflict('The file has invalid rows; fix them or apply without requireClean', { errorRows: b.error_rows }, 'BATCH_HAS_ERRORS')
      const rows = b.summary?.rows || []
      let result
      if (b.kind === 'products') {
        ;({ replaced, ...result } = await applyProducts(q, rows, adminId, copies, unsafe))
        if (copies.size || failed.length) Object.assign(result, { imagesCopied: copies.size, imagesLinked: failed.length - unsafe.size, imagesDropped: unsafe.size, imageWarnings: failed.slice(0, 20) })
      }
      else if (b.kind === 'stock') {
        const idRows = (await q(`select id, sku from products where sku = any($1::text[])`, [rows.map((r) => r.sku)])).rows
        const idBySku = new Map(idRows.map((p) => [p.sku, p.id]))
        result = { updated: rows.length, stockChanged: await applyStock(q, rows.map((r) => ({ ...r, id: idBySku.get(r.sku) })).filter((r) => r.id), adminId) }
      } else result = await applyPrices(q, rows)
      const summary = { ...result, skippedInvalidRows: b.error_rows }
      await q(`update import_batches set status = 'applied', applied_at = now(), summary = $2::jsonb where id = $1`, [b.id, JSON.stringify(summary)])
      if (audit) await audit(q, 'import.apply', 'import_batch', b.id, summary)
      return { batchId: b.id, status: 'applied', ...summary }
    })
    if (replaced.length) await removeUnusedImages(query, replaced).catch((e) => logger.warn({ err: String(e?.message) }, 'import: old photo clean-up failed'))
    return out
  } catch (e) {
    if (copies.size) await removeImages([...copies.values()].flatMap(urlsOf))
    if (e instanceof AppError) throw e
    // The transaction has rolled back: nothing from the file was applied. Record the failure for the admin.
    await query(`update import_batches set status = 'failed', summary = summary - 'rows' || $2::jsonb where id = $1 and status = 'validated'`, [batchId, JSON.stringify({ applyError: String(e.message).slice(0, 300) })]).catch(() => {})
    throw new AppError(422, 'IMPORT_FAILED', `Import rolled back, no changes were saved: ${String(e.message).slice(0, 200)}`)
  }
}
