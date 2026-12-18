import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { conflict, notFound, unprocessable } from '../../lib/errors.js'
import { like } from '../../lib/sql.js'
import { boolQ, pagination, uuid, validate } from '../../lib/validate.js'
import { audit } from '../../services/audit.js'
import { ADMINS, requireRole } from '../../middleware/auth.js'

export const inventoryRouter = Router()

const AVAIL = 'i.qty_available' // generated column = greatest(qty_on_hand - qty_reserved, 0), indexed (ix_inventory__qty_available)
const toFinish = (v) => ({ id: v.id, name: v.name, tone: v.swatch_hex, isActive: v.is_active, onHand: v.qty_on_hand, reserved: v.qty_reserved, available: Math.max(v.qty_on_hand - v.qty_reserved, 0) })
const toRow = (r, finishes) => ({
  productId: r.product_id, sku: r.sku, name: r.name, status: r.status, onHand: r.qty_on_hand, reserved: r.qty_reserved, available: Math.max(r.qty_on_hand - r.qty_reserved, 0),
  lowStockThreshold: r.low_stock_threshold, allowBackorder: r.allow_backorder, low: Math.max(r.qty_on_hand - r.qty_reserved, 0) <= r.low_stock_threshold,
  stockByFinish: !!r.stock_by_finish, ...(r.stock_by_finish ? { finishes: (finishes || []).map(toFinish) } : {}),
})

/** Finish rows (with counters) for the products that count stock per finish, keyed by product id. */
async function finishesOf(q, rows) {
  const ids = rows.filter((r) => r.stock_by_finish).map((r) => r.product_id)
  if (!ids.length) return new Map()
  const { rows: vs } = await q(`select * from product_variants where product_id = any($1::uuid[]) order by sort_order, name`, [ids])
  const m = new Map()
  for (const v of vs) m.set(v.product_id, [...(m.get(v.product_id) || []), v])
  return m
}
const ROW_SQL = `select i.*, p.sku, p.name, p.status, p.stock_by_finish from inventory i join products p on p.id = i.product_id where i.product_id = $1`
async function loadRow(q, productId) {
  const r = (await q(ROW_SQL, [productId])).rows[0]
  if (!r) throw notFound('Product not found')
  return toRow(r, (await finishesOf(q, [r])).get(r.product_id))
}

inventoryRouter.get('/', validate({ query: z.object({ low: boolQ.optional(), q: z.string().trim().max(100).optional(), page: pagination.page, limit: pagination.limit }) }), async (req, res) => {
  const f = req.validQuery
  const where = [`p.status <> 'archived'`]
  const params = []
  if (f.low) where.push(`i.stock_status <> 'in'`) // generated: low or out, i.e. available <= low_stock_threshold (partial index ix_inventory__needs_attention)
  if (f.q) { params.push(like(f.q)); where.push(`(p.name ilike $${params.length} or p.sku ilike $${params.length})`) }
  const w = where.join(' and ')
  const from = `from inventory i join products p on p.id = i.product_id where ${w}`
  const total = (await query(`select count(*)::int n ${from}`, params)).rows[0].n
  const { rows } = await query(`select i.*, p.sku, p.name, p.status, p.stock_by_finish ${from} order by ${AVAIL} asc, p.name limit ${f.limit} offset ${(f.page - 1) * f.limit}`, params)
  const fin = await finishesOf(query, rows)
  res.json({ items: rows.map((r) => toRow(r, fin.get(r.product_id))), page: f.page, limit: f.limit, total, totalPages: Math.max(1, Math.ceil(total / f.limit)) })
})

const adjustBody = z
  .object({
    delta: z.number().int().min(-100000).max(100000).refine((n) => n !== 0, 'delta must not be 0').optional(),
    setTo: z.number().int().min(0).max(1000000).optional(),
    reason: z.enum(['restock', 'adjustment', 'return']),
    note: z.string().trim().max(300).optional(),
    finishId: uuid.optional(), // required for products that count stock per finish
  })
  .refine((b) => (b.delta === undefined) !== (b.setTo === undefined), { message: 'Provide exactly one of delta or setTo' })

inventoryRouter.post('/:productId/adjust', validate({ params: z.object({ productId: uuid }), body: adjustBody }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    const r = (await q(`select i.*, p.sku, p.name, p.status, p.stock_by_finish from inventory i join products p on p.id = i.product_id where i.product_id = $1 for update of i`, [req.params.productId])).rows[0]
    if (!r) throw notFound('Product not found')
    if (r.stock_by_finish && !b.finishId) throw unprocessable('This product counts stock per finish; choose the finish to adjust', [{ path: 'finishId', message: 'Choose a finish' }], 'FINISH_REQUIRED')
    if (!r.stock_by_finish && b.finishId) throw unprocessable('This product does not count stock per finish', [{ path: 'finishId', message: 'Not counted per finish' }], 'NOT_BY_FINISH')
    // the counter being adjusted: the finish row, or the product row
    let cur = r
    if (b.finishId) {
      cur = (await q(`select * from product_variants where id = $1 and product_id = $2 for update`, [b.finishId, r.product_id])).rows[0]
      if (!cur) throw notFound('Finish not found')
    }
    const target = b.setTo !== undefined ? b.setTo : cur.qty_on_hand + b.delta
    const delta = target - cur.qty_on_hand
    if (target < 0) throw unprocessable('Stock cannot go below zero', undefined, 'NEGATIVE_STOCK')
    if (target < cur.qty_reserved && !r.allow_backorder) throw unprocessable(`${cur.qty_reserved} units are reserved by open orders; stock cannot go below that`, { reserved: cur.qty_reserved }, 'BELOW_RESERVED')
    if (delta === 0) return loadRow(q, r.product_id)
    if (b.finishId) await q(`update product_variants set qty_on_hand = $2 where id = $1`, [cur.id, target])
    await q(`update inventory set qty_on_hand = qty_on_hand + $2 where product_id = $1`, [r.product_id, delta])
    await q(`insert into inventory_movements (product_id, variant_id, delta, reason, admin_id, note) values ($1,$2,$3,$4,$5,$6)`, [r.product_id, b.finishId || null, delta, b.reason, req.admin.id, b.note || null])
    await audit(q, req, 'inventory.adjust', 'product', r.product_id, { from: cur.qty_on_hand, to: target, reason: b.reason, ...(b.finishId ? { finish: cur.name } : {}) })
    return loadRow(q, r.product_id)
  })
  res.json(out)
})

const settingsBody = z.object({ lowStockThreshold: z.number().int().min(0).max(10000).optional(), allowBackorder: z.boolean().optional(), stockByFinish: z.boolean().optional() })

// staff may adjust quantities (POST /adjust); the stock rules (threshold, backorder, per-finish counting) need an admin
inventoryRouter.put('/:productId/settings', requireRole(...ADMINS), validate({ params: z.object({ productId: uuid }), body: settingsBody }), async (req, res) => {
  const b = req.body
  const out = await tx(async (q) => {
    const r = (await q(`select i.*, p.stock_by_finish from inventory i join products p on p.id = i.product_id where i.product_id = $1 for update of i, p`, [req.params.productId])).rows[0]
    if (!r) throw notFound('Product not found')
    await q(`update inventory set low_stock_threshold = coalesce($2, low_stock_threshold), allow_backorder = coalesce($3, allow_backorder) where product_id = $1`, [req.params.productId, b.lowStockThreshold ?? null, b.allowBackorder ?? null])
    if (b.stockByFinish !== undefined && b.stockByFinish !== r.stock_by_finish) {
      // Switching is only safe while no unpaid order holds stock: those reservations were made under the other rule.
      if (r.qty_reserved > 0) throw conflict(`${r.qty_reserved} units are held by unpaid orders; switch after they are paid or cancelled`, { reserved: r.qty_reserved }, 'STOCK_RESERVED')
      const vs = (await q(`select id, name from product_variants where product_id = $1 and is_active order by sort_order, name for update`, [r.product_id])).rows
      await q(`update product_variants set qty_on_hand = 0, qty_reserved = 0 where product_id = $1`, [r.product_id])
      if (b.stockByFinish) {
        if (!vs.length) throw unprocessable('Add at least one active finish first', undefined, 'NO_FINISHES')
        // everything on hand starts on the first finish; the admin then splits it
        await q(`update product_variants set qty_on_hand = $2 where id = $1`, [vs[0].id, r.qty_on_hand])
      }
      await q(`update products set stock_by_finish = $2 where id = $1`, [r.product_id, b.stockByFinish])
    }
    await audit(q, req, 'inventory.settings', 'product', req.params.productId, b)
    return loadRow(q, req.params.productId)
  })
  res.json(out)
})

inventoryRouter.get('/:productId/movements', validate({ params: z.object({ productId: uuid }), query: z.object({ page: pagination.page, limit: pagination.limit }) }), async (req, res) => {
  const { page, limit } = req.validQuery
  const { rows } = await query(
    `select m.id, m.delta, m.reason, m.order_id, m.admin_id, m.note, m.created_at, v.name as finish
     from inventory_movements m left join product_variants v on v.id = m.variant_id
     where m.product_id = $1 order by m.created_at desc, m.id desc limit ${limit} offset ${(page - 1) * limit}`, [req.params.productId])
  res.json({ items: rows.map((m) => ({ id: m.id, delta: m.delta, reason: m.reason, orderId: m.order_id, adminId: m.admin_id, note: m.note, at: m.created_at, finish: m.finish || null })), page, limit })
})
