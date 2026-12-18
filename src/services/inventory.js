// Stock ledger helpers. Counters: qty_on_hand (physical), qty_reserved (held for unpaid orders).
// Movement rows: reserve/release move qty_reserved (+/-), sale/return/restock/adjustment/import move qty_on_hand.
// All functions expect to run inside a transaction and lock inventory rows in product-id order (no deadlocks).
// Stock per finish: a demand map may carry `.variants` = Map(variantId -> { productId, qty }). For products with
// stock_by_finish the finish rows move together with the product row (which stays the total), and history rows name the finish.

// Units each product needs for an order: product lines directly, combo lines from their config snapshot x line qty.
export async function stockLinesForOrder(q, orderId) {
  const { rows } = await q(`select item_type, product_id, variant_id, qty, config from order_items where order_id = $1`, [orderId])
  const m = new Map()
  m.variants = new Map()
  const add = (id, n, variantId) => {
    if (!id) return
    m.set(id, (m.get(id) || 0) + n)
    if (variantId) { const v = m.variants.get(variantId) || { productId: id, qty: 0 }; v.qty += n; m.variants.set(variantId, v) }
  }
  for (const r of rows) {
    if (r.item_type === 'product') add(r.product_id, r.qty, r.variant_id)
    else for (const c of r.config || []) add(c.productId, c.qty * r.qty, c.variantId)
  }
  return m
}

const arrays = (m) => {
  const ids = [...m.keys()].sort()
  return [ids, ids.map((i) => m.get(i))]
}

export async function lockInventory(q, ids) {
  if (!ids.length) return
  await q(`select product_id from inventory where product_id = any($1::uuid[]) order by product_id for update`, [[...ids].sort()])
}

/** Finish demand of products that currently count stock per finish: { vids, vqty, tracked: Set(productId) } (rows locked). */
async function trackedVariants(q, m) {
  const entries = [...(m.variants || new Map())].filter(([, v]) => v.qty > 0)
  if (!entries.length) return { vids: [], vqty: [], vpids: [], tracked: new Set() }
  const { rows } = await q(
    `select v.id, v.product_id from product_variants v join products p on p.id = v.product_id
     where v.id = any($1::uuid[]) and p.stock_by_finish order by v.id for update of v`, [entries.map(([id]) => id)])
  const ok = new Map(rows.map((r) => [r.id, r.product_id]))
  const list = entries.filter(([id]) => ok.has(id)).sort(([a], [b]) => (a < b ? -1 : 1))
  return { vids: list.map(([id]) => id), vqty: list.map(([, v]) => v.qty), vpids: list.map(([id]) => ok.get(id)), tracked: new Set(rows.map((r) => r.product_id)) }
}

async function move(q, m, { set, vset, reason, sign, orderId, adminId, note }) {
  if (!m.size) return
  const [ids, qty] = arrays(m)
  await lockInventory(q, ids)
  await q(`update inventory i set ${set} from unnest($1::uuid[], $2::int[]) as v(pid, n) where i.product_id = v.pid`, [ids, qty])
  const fin = await trackedVariants(q, m)
  if (fin.vids.length) await q(`update product_variants pv set ${vset} from unnest($1::uuid[], $2::int[]) as x(vid, n) where pv.id = x.vid`, [fin.vids, fin.vqty])
  // history: one row per finish for products counted per finish, one row per product otherwise
  const plain = ids.map((id, k) => [id, qty[k]]).filter(([id]) => !fin.tracked.has(id))
  const pids = [...plain.map(([id]) => id), ...fin.vpids]
  const ns = [...plain.map(([, n]) => n), ...fin.vqty]
  const vids = [...plain.map(() => null), ...fin.vids]
  await q(
    `insert into inventory_movements (product_id, variant_id, delta, reason, order_id, admin_id, note)
     select pid, vid, n * $4::int, $5, $6::uuid, $7::uuid, $8 from unnest($1::uuid[], $2::uuid[], $3::int[]) as v(pid, vid, n)`,
    [pids, vids, ns, sign, reason, orderId, adminId || null, note || null])
}

export const reserve = (q, m, o) => move(q, m, { ...o, reason: 'reserve', sign: 1, set: 'qty_reserved = i.qty_reserved + v.n', vset: 'qty_reserved = pv.qty_reserved + x.n' })
export const release = (q, m, o) => move(q, m, { ...o, reason: 'release', sign: -1, set: 'qty_reserved = greatest(i.qty_reserved - v.n, 0)', vset: 'qty_reserved = greatest(pv.qty_reserved - x.n, 0)' })
// payment confirmed: reserved units become sold units
export const convertToSale = async (q, m, o) => {
  await move(q, m, {
    ...o, reason: 'sale', sign: -1,
    // greatest(...): with backorder allowed more units can be sold than are on hand; on-hand stops at 0 (restock adds the rest)
    set: 'qty_on_hand = greatest(i.qty_on_hand - v.n, 0), qty_reserved = greatest(i.qty_reserved - v.n, 0)',
    vset: 'qty_on_hand = greatest(pv.qty_on_hand - x.n, 0), qty_reserved = greatest(pv.qty_reserved - x.n, 0)',
  })
}
export const returnSold = (q, m, o) => move(q, m, { ...o, reason: 'return', sign: 1, set: 'qty_on_hand = i.qty_on_hand + v.n', vset: 'qty_on_hand = pv.qty_on_hand + x.n' })
