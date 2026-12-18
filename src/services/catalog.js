// Read-side catalogue queries and the public JSON shapes (same shape the storefront used to hard-code; money in rupees).
import { query } from '../db/index.js'
import { rupees } from '../lib/money.js'
import { srcsetOf } from './images.js'

const AVAIL = 'greatest(coalesce(i.qty_on_hand, 0) - coalesce(i.qty_reserved, 0), 0)'
export const STOCK_SQL = `(case
  when ${AVAIL} = 0 and not coalesce(i.allow_backorder, false) then 'out'
  when ${AVAIL} <= coalesce(i.low_stock_threshold, 3) then 'low'
  else 'in' end)`

const IMAGES_SQL = `coalesce((select json_agg(pi.url order by pi.is_primary desc, pi.sort_order, pi.created_at) from product_images pi where pi.product_id = p.id), '[]'::json)`
// phase 3 (BE-B): responsive image objects, same order as `images`
const MEDIA_SQL = `coalesce((select json_agg(json_build_object('url', pi.url, 'alt', pi.alt, 'width', pi.width, 'height', pi.height, 'variants', pi.variants)
  order by pi.is_primary desc, pi.sort_order, pi.created_at) from product_images pi where pi.product_id = p.id), '[]'::json)`
const toMedia = (m) => ({ url: m.url, alt: m.alt ?? null, width: m.width ?? null, height: m.height ?? null, srcset: srcsetOf(m.variants) })

export const PRODUCT_COLS = `p.id, p.sku, p.status, p.slug, p.name, p.description, p.kind, p.tone, p.material, p.price_paise, p.mrp_paise, p.tag,
  p.rating_avg, p.rating_count, p.specs, p.meta_title, p.meta_description, p.category_id, c.slug as category_slug, c.name as category_name,
  ${STOCK_SQL} as stock, ${AVAIL} as available, ${IMAGES_SQL} as images, ${MEDIA_SQL} as media`
export const PRODUCT_FROM = `from products p join categories c on c.id = p.category_id left join inventory i on i.product_id = p.id`

// SEO block for the page <title> / meta description: the admin-entered values, else a sensible fallback so the storefront never has to invent one.
export const seo = (r, name, description) => ({
  title: r.meta_title || name,
  description: r.meta_description || (description ? String(description).replace(/\s+/g, ' ').trim().slice(0, 160) : null),
})

export function toProduct(r) {
  const images = r.images || []
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    category: r.category_slug,
    categoryName: r.category_name,
    kind: r.kind,
    tone: r.tone,
    price: rupees(r.price_paise),
    mrp: rupees(r.mrp_paise),
    material: r.material,
    rating: Number(r.rating_avg),
    reviews: r.rating_count,
    tag: r.tag,
    stock: r.stock,
    images,
    image: images[0] || null,
    media: (r.media || []).map(toMedia),
  }
}

export async function listCategories(q = query) {
  const { rows } = await q(
    `select c.id, c.slug, c.name, c.description, c.kind, c.tone, c.image_url, c.sort_order, c.meta_title, c.meta_description, p.slug as parent,
            (select count(*)::int from products x where x.category_id = c.id and x.status = 'active') as product_count
     from categories c left join categories p on p.id = c.parent_id
     where c.is_active order by c.sort_order, c.name`)
  return rows.map((r) => ({ id: r.id, slug: r.slug, name: r.name, description: r.description, kind: r.kind, tone: r.tone, image: r.image_url, parent: r.parent, productCount: r.product_count, seo: seo(r, r.name, r.description) }))
}

const SORTS = {
  pop: 'p.rating_count desc, p.name',
  low: 'p.price_paise asc, p.name',
  high: 'p.price_paise desc, p.name',
  off: '((p.mrp_paise - p.price_paise)::float / nullif(p.mrp_paise, 0)) desc nulls last, p.name',
}

export async function listProducts(f) {
  const where = [`p.status = 'active'`, 'c.is_active']
  const params = []
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)) }
  if (f.category) add('c.slug = ?', f.category)
  if (f.q) {
    params.push(f.q)
    const a = `$${params.length}`
    params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`)
    where.push(`(p.search @@ websearch_to_tsquery('simple', ${a}) or p.name ilike $${params.length} or p.material ilike $${params.length})`)
  }
  if (f.min !== undefined) add('p.price_paise >= ?', Math.round(f.min * 100))
  if (f.max !== undefined) add('p.price_paise <= ?', Math.round(f.max * 100))
  if (f.inStock) where.push(`(${AVAIL} > 0 or coalesce(i.allow_backorder, false))`)
  if (f.sale) where.push('p.mrp_paise > p.price_paise')
  if (f.tag) add('lower(p.tag) = lower(?)', f.tag)
  if (f.ids) add('p.id = any(?::uuid[])', f.ids)
  const w = where.join(' and ')
  const total = (await query(`select count(*)::int n ${PRODUCT_FROM} where ${w}`, params)).rows[0].n
  const offset = (f.page - 1) * f.limit
  const { rows } = await query(
    `select ${PRODUCT_COLS} ${PRODUCT_FROM} where ${w} order by ${SORTS[f.sort]} limit ${Number(f.limit)} offset ${Number(offset)}`, params)
  return { items: rows.map(toProduct), page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) }
}

export async function getProductBySlug(slug) {
  const { rows } = await query(`select ${PRODUCT_COLS} ${PRODUCT_FROM} where p.slug = $1 and p.status = 'active' and c.is_active`, [slug])
  if (!rows[0]) return null
  const p = rows[0]
  const [fin, rel, cmb] = await Promise.all([
    // stock per finish (when the product counts it): in / low / out only, never the unit count
    query(
      `select v.name, v.swatch_hex, v.price_delta_paise, pr.stock_by_finish,
              (case when greatest(v.qty_on_hand - v.qty_reserved, 0) = 0 and not coalesce(i.allow_backorder, false) then 'out'
                    when greatest(v.qty_on_hand - v.qty_reserved, 0) <= coalesce(i.low_stock_threshold, 3) then 'low' else 'in' end) as stock
       from product_variants v join products pr on pr.id = v.product_id left join inventory i on i.product_id = v.product_id
       where v.product_id = $1 and v.is_active order by v.sort_order, v.name`, [p.id]),
    query(
      `select ${PRODUCT_COLS} ${PRODUCT_FROM} where p.status = 'active' and c.is_active and p.id <> $1
       order by (p.category_id = $2) desc, p.rating_count desc limit 8`, [p.id, p.category_id]),
    query(
      `select distinct cb.slug, cb.name, cb.room, cb.sort_order from combos cb
       join combo_slots s on s.combo_id = cb.id join combo_slot_options o on o.slot_id = s.id
       where o.product_id = $1 and cb.status = 'active' order by cb.sort_order, cb.name`, [p.id]),
  ])
  return {
    ...toProduct(p),
    description: p.description,
    seo: seo(p, p.name, p.description),
    specs: p.specs || {},
    finishes: fin.rows.map((f) => ({ name: f.name, tone: f.swatch_hex, priceDelta: rupees(f.price_delta_paise), ...(f.stock_by_finish ? { stock: f.stock } : {}) })),
    related: rel.rows.map(toProduct),
    combos: cmb.rows.map((c) => ({ slug: c.slug, name: c.name, room: c.room })),
  }
}

// ---------- combos ----------
// Loads combos (with slots and options) and the products they reference in 3 queries.
export async function loadCombos(q, { slug, id, onlyActive = true } = {}) {
  const params = []
  const where = []
  if (onlyActive) where.push(`status = 'active'`)
  if (slug) { params.push(slug); where.push(`slug = $${params.length}`) }
  if (id) { params.push(id); where.push(`id = $${params.length}`) }
  const combos = (await q(`select * from combos ${where.length ? 'where ' + where.join(' and ') : ''} order by sort_order, name`, params)).rows
  if (!combos.length) return []
  const ids = combos.map((c) => c.id)
  const slots = (await q(`select * from combo_slots where combo_id = any($1::uuid[]) order by sort_order, label`, [ids])).rows
  const opts = slots.length ? (await q(`select * from combo_slot_options where slot_id = any($1::uuid[]) order by sort_order`, [slots.map((s) => s.id)])).rows : []
  const pids = [...new Set([...slots.map((s) => s.default_product_id), ...opts.map((o) => o.product_id)])]
  const prows = pids.length
    ? (await q(`select ${PRODUCT_COLS} ${PRODUCT_FROM} where p.id = any($1::uuid[])`, [pids])).rows
    : []
  const products = new Map(prows.map((r) => [r.id, r]))
  return combos.map((c) => ({
    ...c,
    slots: slots.filter((s) => s.combo_id === c.id).map((s) => ({
      ...s,
      // the shop only offers products that are on sale; the admin (onlyActive false) sees every option
      options: opts.filter((o) => o.slot_id === s.id).map((o) => o.product_id).filter((id) => !onlyActive || id === s.default_product_id || products.get(id)?.status === 'active'),
    })),
    products,
  }))
}

export function toCombo(c) {
  const used = new Map()
  const slots = c.slots.map((s) => {
    for (const id of s.options) used.set(id, c.products.get(id))
    used.set(s.default_product_id, c.products.get(s.default_product_id))
    return {
      id: s.id,
      label: s.label,
      default: s.default_product_id,
      qty: s.qty,
      options: s.options,
    }
  })
  const productList = [...used.values()].filter(Boolean).map(toProduct)
  const available = c.slots.every((s) => s.options.some((id) => (c.products.get(id)?.available ?? 0) >= s.qty))
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    room: c.room,
    blurb: c.blurb,
    seo: seo(c, c.name, c.blurb),
    image: c.image_url,
    basePrice: rupees(c.base_price_paise),
    mrp: rupees(c.mrp_paise),
    available,
    slots,
    products: productList,
  }
}
