// Verified-purchase reviews: who may review what, the public author label and the JSON shapes.
// Eligible = the customer has a DELIVERED order containing the product, as a product line or as a piece of a combo
// (order_items.config). Ratings shown on products are maintained by the database (trg_product_reviews__sync_rating).

const UUID_RE = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

// every (product, order) the customer ($1) received: product lines plus the chosen product of each combo slot
const RECEIVED = `
  select x.product_id, o.id as order_id, o.order_no, o.delivered_at
    from orders o
    join order_items i on i.order_id = o.id
    cross join lateral (
      select i.product_id where i.item_type = 'product'
      union all
      select case when c->>'productId' ~ '${UUID_RE}' then (c->>'productId')::uuid end
        from jsonb_array_elements(case when i.item_type = 'combo' and jsonb_typeof(i.config) = 'array' then i.config else '[]'::jsonb end) c
    ) x
   where o.customer_id = $1 and o.status = 'delivered' and x.product_id is not null`

/** Active products the customer received and has not reviewed yet, latest delivery first. */
export async function eligibleProducts(q, customerId) {
  const { rows } = await q(
    `select * from (
       select distinct on (p.id) p.id, p.slug, p.name, r.order_no, r.delivered_at
         from (${RECEIVED}) r join products p on p.id = r.product_id
        where p.status = 'active'
          and not exists (select 1 from product_reviews pr where pr.customer_id = $1 and pr.product_id = p.id)
        order by p.id, r.delivered_at desc
     ) e order by e.delivered_at desc, e.name`, [customerId])
  return rows.map((r) => ({ productId: r.id, slug: r.slug, name: r.name, orderNo: r.order_no, deliveredAt: r.delivered_at }))
}

/** Latest delivered order of the customer that contains the product, or null (= not eligible). */
export async function eligibleOrderFor(q, customerId, productId) {
  const r = (await q(`select r.order_id from (${RECEIVED}) r where r.product_id = $2 order by r.delivered_at desc limit 1`, [customerId, productId])).rows[0]
  return r?.order_id || null
}

/** Public author label: first name + initial of the last name ("Priya S."). */
export function displayName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return 'Customer'
  const cap = (s) => { const c = [...s]; return c[0].toUpperCase() + c.slice(1).join('') }
  const first = [...cap(parts[0])].slice(0, 40).join('')
  return parts.length > 1 ? `${first} ${[...parts[parts.length - 1]][0].toUpperCase()}.` : first
}

const reply = (r) => (r.reply_body ? { body: r.reply_body, at: r.replied_at } : null)

export const publicReview = (r) => ({
  id: r.id, rating: r.rating, title: r.title, body: r.body, author: r.author_name, verified: true, createdAt: r.created_at, reply: reply(r),
})

export const myReview = (r) => ({
  id: r.id, product: { name: r.product_name, slug: r.product_slug }, rating: r.rating, title: r.title, body: r.body, status: r.status, createdAt: r.created_at,
})

export const adminReview = (r) => ({
  id: r.id, rating: r.rating, title: r.title, body: r.body, status: r.status, author: r.author_name, createdAt: r.created_at, updatedAt: r.updated_at,
  product: { id: r.product_id, name: r.product_name, slug: r.product_slug },
  customer: r.customer_id ? { id: r.customer_id, name: r.customer_name } : null,
  orderNo: r.order_no || null, reply: reply(r), rejectReason: r.reject_reason,
})

export const ADMIN_REVIEW_SELECT = `select r.*, p.name as product_name, p.slug as product_slug, c.name as customer_name, o.order_no
  from product_reviews r join products p on p.id = r.product_id
  left join customers c on c.id = r.customer_id left join orders o on o.id = r.order_id`
