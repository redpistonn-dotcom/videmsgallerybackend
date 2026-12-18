import { Router } from 'express'
import { z } from 'zod'
import { AppError, notFound } from '../../lib/errors.js'
import { boolQ, pagination, slugField, uuid, validate } from '../../lib/validate.js'
import { query } from '../../db/index.js'
import { rupees } from '../../lib/money.js'
import { getProductBySlug, listCategories, listProducts, loadCombos, toCombo } from '../../services/catalog.js'
import { checkStock, priceCombo, publicComboQuote } from '../../services/pricing.js'
import { publicHome, publicStore } from '../../services/settings.js'
import { publicCommerceRouter } from './commerce.js'

export const catalogRouter = Router()

catalogRouter.get('/categories', async (_req, res) => {
  res.json({ items: await listCategories() })
})

const productsQuery = z.object({
  category: slugField.optional(),
  q: z.string().trim().max(100).optional(),
  min: z.coerce.number().min(0).optional(),
  max: z.coerce.number().min(0).optional(),
  inStock: boolQ.optional(),
  sale: boolQ.optional(),
  tag: z.string().trim().max(40).optional(), // featured / new / bestseller rails, e.g. ?tag=New
  // comma-separated product ids (max 60): lets a guest's saved list (ids kept in the browser) be shown without one request per product
  ids: z.string().trim().max(2400).transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean)).pipe(z.array(uuid).max(60)).optional(),
  sort: z.enum(['pop', 'low', 'high', 'off']).default('pop'),
  page: pagination.page,
  limit: z.coerce.number().int().min(1).max(60).default(24),
})

catalogRouter.get('/products', validate({ query: productsQuery }), async (req, res) => {
  res.json(await listProducts(req.validQuery))
})

catalogRouter.get('/products/:slug', validate({ params: z.object({ slug: slugField }) }), async (req, res) => {
  const p = await getProductBySlug(req.params.slug)
  if (!p) throw notFound('Product not found')
  res.json(p)
})

catalogRouter.get('/combos', async (_req, res) => {
  const combos = await loadCombos(query)
  res.json({ items: combos.map(toCombo) })
})

const slugParams = validate({ params: z.object({ slug: slugField }) })

catalogRouter.get('/combos/:slug', slugParams, async (req, res) => {
  const [c] = await loadCombos(query, { slug: req.params.slug })
  if (!c) throw notFound('Combo not found')
  res.json(toCombo(c))
})

catalogRouter.post('/combos/:slug/quote', validate({ params: z.object({ slug: slugField }), body: z.object({ picks: z.record(z.string(), uuid).default({}) }) }), async (req, res) => {
  const [c] = await loadCombos(query, { slug: req.params.slug })
  if (!c) throw notFound('Combo not found')
  const priced = priceCombo(c, req.body.picks)
  const required = new Map()
  for (const l of priced.lines) required.set(l.chosenProduct.id, { name: l.chosenProduct.name, qty: (required.get(l.chosenProduct.id)?.qty || 0) + l.qty })
  const problems = await checkStock(query, required)
  if (problems.length) throw new AppError(409, 'OUT_OF_STOCK', 'One or more chosen items are out of stock', problems)
  res.json(publicComboQuote(c, priced))
})

// Store-wide values the storefront prints (store name, delivery radius, charges per zone): replaces the constants hard-coded in the browser.
catalogRouter.get('/settings/public', async (_req, res) => {
  const st = Object.fromEntries((await query(`select key, value from settings where key in ('store', 'delivery', 'showroom', 'home')`)).rows.map((r) => [r.key, r.value]))
  const zones = (await query(`select name, zone_type, radius_km, charge_paise, free_above_paise, est_days_min, est_days_max, is_serviceable from delivery_zones where is_active order by sort_order, name`)).rows
  res.json({
    store: publicStore(st.store), // filled-in fields only: the storefront hides what is missing, never invents it
    ...(st.showroom ? { showroom: st.showroom } : {}),
    home: publicHome(st.home), // { announcement: {text, href} | null (only while active), offerChips: [], trust: [] }
    delivery: {
      radiusKm: st.delivery?.radiusKm ?? null,
      zones: zones.map((z) => ({ name: z.name, type: z.zone_type, radiusKm: z.radius_km, charge: rupees(z.charge_paise), freeAbove: rupees(z.free_above_paise), estDays: z.est_days_min === null && z.est_days_max === null ? null : { min: z.est_days_min, max: z.est_days_max }, serviceable: z.is_serviceable })),
    },
  })
})

// newsletter, product reviews, featured reviews, guest invoice (phase 3)
catalogRouter.use(publicCommerceRouter)
