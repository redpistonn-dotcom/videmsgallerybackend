// /api/me/*  The signed-in customer: profile, saved addresses, wishlist, orders, cart. Every route needs a customer access token;
// every query is scoped by req.customer.id taken from the verified token, never from the URL or body, so one customer can
// never read or change another's data (ids from other accounts simply answer 404).
import { Router } from 'express'
import { z } from 'zod'
import { query, tx } from '../../db/index.js'
import { sendSession } from '../../lib/authCookie.js'
import { ORDER_STATUSES, STATES } from '../../lib/constants.js'
import { conflict, isUniqueViolation, notFound, unprocessable } from '../../lib/errors.js'
import { rupees } from '../../lib/money.js'
import { passwordProblems } from '../../lib/password.js'
import { emptyToUndef, pagination, phone, pincode, uuid, validate } from '../../lib/validate.js'
import { authenticateCustomer } from '../../middleware/customerAuth.js'
import { limiters } from '../../middleware/rateLimit.js'
import * as accounts from '../../services/accounts.js'
import { PRODUCT_COLS, PRODUCT_FROM, toProduct } from '../../services/catalog.js'
import { ORDER_NO_RE, getOrderForAccount, listOrdersForAccount } from '../../services/orders.js'
import { meCommerceRouter } from './meCommerce.js'

export const meRouter = Router()
meRouter.use(authenticateCustomer)

const MAX_ADDRESSES = 10
const MAX_WISHLIST = 200
const addressLocation = z.object({
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
})

// ---------------------------------------------------------------------------------------------------------------
// profile
// ---------------------------------------------------------------------------------------------------------------
meRouter.get('/', async (req, res) => {
  res.json(await accounts.loadProfile(query, req.customer.id))
})

// Login e-mail and verified phone are credentials and are not editable here. `phone` is the contact number for deliveries.
meRouter.patch(
  '/',
  validate({ body: z.object({
    name: z.string().trim().min(2).max(100).optional(),
    phone: phone.optional(),
    whatsappOptIn: z.boolean().optional(),
    marketingOptIn: z.boolean().optional(),
  }).refine((b) => Object.keys(b).length > 0, 'Nothing to update') }),
  async (req, res) => {
    const b = req.body
    await query(
      `update customers set
         name = coalesce($2, name),
         phone = coalesce($3, phone),
         whatsapp_opt_in = coalesce($4::boolean, whatsapp_opt_in),
         whatsapp_opt_in_at = case when $4::boolean is not null and $4::boolean is distinct from whatsapp_opt_in then now() else whatsapp_opt_in_at end,
         marketing_opt_in = coalesce($5::boolean, marketing_opt_in),
         marketing_opt_in_at = case when $5::boolean is not null and $5::boolean is distinct from marketing_opt_in then now() else marketing_opt_in_at end
       where id = $1`, [req.customer.id, b.name ?? null, b.phone ?? null, b.whatsappOptIn ?? null, b.marketingOptIn ?? null])
    res.json(await accounts.loadProfile(query, req.customer.id))
  },
)

// Changing the password signs every device out; this response carries fresh tokens for the current one.
meRouter.post(
  '/password',
  limiters.customerAuth,
  validate({ body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().max(200) }) }),
  async (req, res) => {
    const { currentPassword, newPassword } = req.body
    const session = await accounts.changePassword({
      customerId: req.customer.id, currentPassword, newPassword,
      problemsFor: (identifier) => [...passwordProblems(newPassword, { email: identifier }), ...(currentPassword === newPassword ? ['The new password must differ from the current one'] : [])],
    }, req.ip)
    res.json(sendSession(res, session)) // new refresh token goes into the HttpOnly cookie (phase 3, BE-B)
  },
)

// ---------------------------------------------------------------------------------------------------------------
// addresses
// ---------------------------------------------------------------------------------------------------------------
const addrFields = {
  label: z.string().trim().min(1).max(40),
  name: z.string().trim().min(2).max(100),
  phone,
  line1: z.string().trim().min(5).max(200),
  line2: emptyToUndef(z.string().trim().max(200).nullable().optional()),
  landmark: emptyToUndef(z.string().trim().max(100).nullable().optional()),
  city: z.string().trim().min(2).max(80),
  state: z.enum(STATES),
  pincode,
  location: addressLocation.nullable().optional(),
  isDefault: z.boolean(),
}
const toAddress = (a) => ({
  id: a.id, label: a.label, name: a.name, phone: a.phone, line1: a.line1, line2: a.line2, landmark: a.landmark,
  city: a.city, state: a.state, pincode: a.pincode, isDefault: a.is_default, createdAt: a.created_at,
  location: a.latitude == null ? null : { latitude: Number(a.latitude), longitude: Number(a.longitude) },
})

meRouter.get('/addresses', async (req, res) => {
  const { rows } = await query(`select * from customer_addresses where customer_id = $1 order by is_default desc, created_at, id`, [req.customer.id])
  res.json({ items: rows.map(toAddress) })
})

meRouter.post('/addresses', validate({ body: z.object({ ...addrFields, label: addrFields.label.default('Home'), isDefault: z.boolean().optional() }) }), async (req, res) => {
  const b = req.body
  const created = await tx(async (q) => {
    // serialise address edits of one customer (the customers row is the lock) so the "at most 10" and "one default" rules hold under concurrency
    await q(`select 1 from customers where id = $1 for update`, [req.customer.id])
    const n = (await q(`select count(*)::int n from customer_addresses where customer_id = $1`, [req.customer.id])).rows[0].n
    if (n >= MAX_ADDRESSES) throw unprocessable(`You can save up to ${MAX_ADDRESSES} addresses`, undefined, 'ADDRESS_LIMIT')
    const makeDefault = b.isDefault === true || n === 0
    if (makeDefault) await q(`update customer_addresses set is_default = false where customer_id = $1 and is_default`, [req.customer.id])
    try {
      return (await q(
        `insert into customer_addresses (customer_id, label, name, phone, line1, line2, landmark, city, state, pincode, is_default, latitude, longitude)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
        [req.customer.id, b.label, b.name, b.phone, b.line1, b.line2 || null, b.landmark || null, b.city, b.state, b.pincode, makeDefault,
          b.location?.latitude ?? null, b.location?.longitude ?? null])).rows[0]
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('You already have an address with this label', undefined, 'ADDRESS_LABEL_EXISTS')
      throw e
    }
  })
  res.status(201).json(toAddress(created))
})

const idParam = z.object({ id: uuid })
const optionalAddr = Object.fromEntries(Object.entries(addrFields).map(([k, v]) => [k, v.optional()]))

meRouter.patch('/addresses/:id', validate({ params: idParam, body: z.object(optionalAddr).refine((b) => Object.keys(b).length > 0, 'Nothing to update') }), async (req, res) => {
  const b = req.body
  const updated = await tx(async (q) => {
    await q(`select 1 from customers where id = $1 for update`, [req.customer.id])
    const cur = (await q(`select * from customer_addresses where id = $1 and customer_id = $2`, [req.params.id, req.customer.id])).rows[0]
    if (!cur) throw notFound('Address not found')
    if (b.isDefault === true) await q(`update customer_addresses set is_default = false where customer_id = $1 and is_default and id <> $2`, [req.customer.id, cur.id])
    if (b.isDefault === false && cur.is_default) throw unprocessable('Choose another address as the default instead', undefined, 'DEFAULT_REQUIRED')
    const pick = (k, col = k) => (b[k] === undefined ? cur[col] : b[k])
    try {
      return (await q(
        `update customer_addresses set label = $3, name = $4, phone = $5, line1 = $6, line2 = $7, landmark = $8, city = $9, state = $10, pincode = $11, is_default = $12, latitude = $13, longitude = $14
          where id = $1 and customer_id = $2 returning *`,
        [cur.id, req.customer.id, pick('label'), pick('name'), pick('phone'), pick('line1'), b.line2 === undefined ? cur.line2 : b.line2 || null, b.landmark === undefined ? cur.landmark : b.landmark || null,
          pick('city'), pick('state'), pick('pincode'), b.isDefault ?? cur.is_default,
          b.location === undefined ? cur.latitude : b.location?.latitude ?? null,
          b.location === undefined ? cur.longitude : b.location?.longitude ?? null])).rows[0]
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('You already have an address with this label', undefined, 'ADDRESS_LABEL_EXISTS')
      throw e
    }
  })
  res.json(toAddress(updated))
})

meRouter.delete('/addresses/:id', validate({ params: idParam }), async (req, res) => {
  await tx(async (q) => {
    await q(`select 1 from customers where id = $1 for update`, [req.customer.id])
    const gone = (await q(`delete from customer_addresses where id = $1 and customer_id = $2 returning is_default`, [req.params.id, req.customer.id])).rows[0]
    if (!gone) throw notFound('Address not found')
    if (gone.is_default) { // keep exactly one default: promote the oldest remaining address
      await q(`update customer_addresses set is_default = true where id = (select id from customer_addresses where customer_id = $1 order by created_at, id limit 1)`, [req.customer.id])
    }
  })
  res.status(204).end()
})

// ---------------------------------------------------------------------------------------------------------------
// wishlist (products)
// ---------------------------------------------------------------------------------------------------------------
async function wishlistState(customerId) {
  const { rows } = await query(
    `select ${PRODUCT_COLS}, w.created_at as added_at ${PRODUCT_FROM.replace('from products p', 'from wishlist_items w join products p on p.id = w.product_id')}
      where w.customer_id = $1 and p.status = 'active' and c.is_active order by w.created_at desc, p.id`, [customerId])
  const all = (await query(`select count(*)::int n from wishlist_items where customer_id = $1`, [customerId])).rows[0].n
  return { items: rows.map((r) => ({ productId: r.id, addedAt: r.added_at, product: toProduct(r) })), ids: rows.map((r) => r.id), count: rows.length, savedCount: all }
}

meRouter.get('/wishlist', async (req, res) => {
  res.json(await wishlistState(req.customer.id))
})

const productParam = z.object({ productId: uuid })

meRouter.put('/wishlist/:productId', validate({ params: productParam }), async (req, res) => {
  const out = await tx(async (q) => {
    await q(`select 1 from customers where id = $1 for update`, [req.customer.id])
    const p = (await q(`select 1 from products where id = $1 and status = 'active'`, [req.params.productId])).rows[0]
    if (!p) throw notFound('Product not found')
    const has = (await q(`select 1 from wishlist_items where customer_id = $1 and product_id = $2`, [req.customer.id, req.params.productId])).rows.length > 0
    if (has) return { added: false }
    const n = (await q(`select count(*)::int n from wishlist_items where customer_id = $1`, [req.customer.id])).rows[0].n
    if (n >= MAX_WISHLIST) throw unprocessable(`Your wishlist can hold up to ${MAX_WISHLIST} products`, undefined, 'WISHLIST_LIMIT')
    await q(`insert into wishlist_items (customer_id, product_id) values ($1, $2)`, [req.customer.id, req.params.productId])
    return { added: true }
  })
  const count = (await query(`select count(*)::int n from wishlist_items where customer_id = $1`, [req.customer.id])).rows[0].n
  res.json({ productId: req.params.productId, wishlisted: true, added: out.added, count })
})

meRouter.delete('/wishlist/:productId', validate({ params: productParam }), async (req, res) => {
  const r = await query(`delete from wishlist_items where customer_id = $1 and product_id = $2`, [req.customer.id, req.params.productId])
  const count = (await query(`select count(*)::int n from wishlist_items where customer_id = $1`, [req.customer.id])).rows[0].n
  res.json({ productId: req.params.productId, wishlisted: false, removed: r.rowCount > 0, count })
})

// After login the storefront sends the product ids it kept in the browser; unknown / archived ids are ignored, duplicates merged.
meRouter.post('/wishlist/merge', validate({ body: z.object({ productIds: z.array(uuid).max(500) }) }), async (req, res) => {
  const ids = [...new Set(req.body.productIds)]
  const out = await tx(async (q) => {
    await q(`select 1 from customers where id = $1 for update`, [req.customer.id])
    const valid = ids.length ? (await q(`select id from products where id = any($1::uuid[]) and status = 'active'`, [ids])).rows.map((r) => r.id) : []
    const have = new Set((await q(`select product_id from wishlist_items where customer_id = $1`, [req.customer.id])).rows.map((r) => r.product_id))
    const fresh = valid.filter((id) => !have.has(id))
    const room = Math.max(0, MAX_WISHLIST - have.size)
    const add = fresh.slice(0, room)
    if (add.length) await q(`insert into wishlist_items (customer_id, product_id) select $1::uuid, unnest($2::uuid[]) on conflict (customer_id, product_id) do nothing`, [req.customer.id, add])
    return { added: add.length, alreadySaved: valid.length - fresh.length, ignored: ids.length - valid.length, overLimit: fresh.length - add.length }
  })
  res.json({ ...out, ...(await wishlistState(req.customer.id)) })
})

// ---------------------------------------------------------------------------------------------------------------
// orders
// ---------------------------------------------------------------------------------------------------------------
meRouter.get('/orders', validate({ query: z.object({ page: pagination.page, limit: pagination.limit, status: z.enum(ORDER_STATUSES).optional() }) }), async (req, res) => {
  res.json(await listOrdersForAccount(req.customer.id, req.validQuery))
})

// Attaches earlier guest orders (same VERIFIED phone or e-mail) to this account. 403 VERIFICATION_REQUIRED until a number is verified via
// POST /auth/otp/request + /auth/otp/verify with purpose "verify_phone". Optional orderNo limits the claim to one order.
meRouter.post('/orders/claim', limiters.customerAuth, validate({ body: z.object({ orderNo: z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number').optional() }) }), async (req, res) => {
  res.json(await accounts.claimOrders(req.customer.id, req.body, req.ip))
})

meRouter.get('/orders/:orderNo', validate({ params: z.object({ orderNo: z.string().trim().toUpperCase().regex(ORDER_NO_RE, 'Invalid order number') }) }), async (req, res) => {
  res.json(await getOrderForAccount(req.params.orderNo, req.customer.id))
})

// ---------------------------------------------------------------------------------------------------------------
// cart (stored by PUT /cart/sync with the Bearer token; this brings it to another device)
// ---------------------------------------------------------------------------------------------------------------
meRouter.get('/cart', async (req, res) => {
  const c = (await query(
    `select items, item_count, subtotal_paise, updated_at from carts where customer_id = $1 and status = 'active' and item_count > 0 order by updated_at desc limit 1`, [req.customer.id])).rows[0]
  res.json(c ? { items: c.items, itemCount: c.item_count, subtotal: rupees(c.subtotal_paise), updatedAt: c.updated_at } : { items: [], itemCount: 0, subtotal: 0, updatedAt: null })
})


// reviews (eligible, mine, submit) and my order invoice (phase 3, routes/public/meCommerce.js)
meRouter.use(meCommerceRouter)
