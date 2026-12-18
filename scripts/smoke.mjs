// HTTP smoke test against a RUNNING API:  SMOKE_BASE=http://localhost:4000 ADMIN_EMAIL=.. ADMIN_PASSWORD=.. node scripts/smoke.mjs
// Places one real (test) order in whatever database the API is attached to; use it on PGlite / a staging database.
const base = (process.env.SMOKE_BASE || 'http://localhost:4000').replace(/\/$/, '') + '/api'
const email = process.env.ADMIN_EMAIL
const password = process.env.ADMIN_PASSWORD

const call = async (method, path, { body, token, raw } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, body: json }
}
const show = (title, r, pick) => console.log(`\n# ${title}\n  HTTP ${r.status}  ${pick ? JSON.stringify(pick(r.body)) : ''}`)

const list = await call('GET', '/products?category=sofas&sort=low&limit=3')
show('GET /products?category=sofas&sort=low', list, (b) => ({ total: b.total, items: b.items.map((p) => `${p.name} Rs ${p.price} (${p.stock})`) }))

const detail = (await call('GET', '/products/aria-3-seater-sofa')).body
const combo = (await call('GET', '/combos/the-living-room-suite')).body
const pid = (slug) => combo.products.find((p) => p.slug === slug)?.id
const sofa = combo.slots.find((s) => s.label === 'Sofa').id
const table = combo.slots.find((s) => s.label === 'Coffee table').id
const picks = { [sofa]: pid('milano-l-shape-sofa'), [table]: pid('marlo-glass-coffee-table') }

const cq = await call('POST', '/combos/the-living-room-suite/quote', { body: { picks } })
show('POST /combos/the-living-room-suite/quote (Milano sofa + Marlo table)', cq, (b) => ({ original: b.originalPrice, final: b.finalPrice, lines: b.lines.map((l) => `${l.label}:${l.delta}`) }))

const cartBody = { items: [{ type: 'product', productId: detail.id, qty: 1 }, { type: 'combo', comboSlug: combo.slug, picks, qty: 1 }], couponCode: 'videm10', zone: 'in' }
const quote = await call('POST', '/cart/quote', { body: cartBody })
show('POST /cart/quote (sofa + combo, VIDEM10)', quote, (b) => ({ subtotal: b.subtotal, coupon: b.coupon.applied, discount: b.discount, shipping: b.shipping, total: b.total }))

const forged = await call('POST', '/orders', {
  body: { customer: { name: 'Smoke Test', phone: '9000012345' }, address: { line1: '1 Test Street', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }, zone: 'in', visitorId: 'smoke-visitor-1', ...cartBody, total: 1, price: 1 },
})
show('POST /orders (client sent total=1 / price=1: must be ignored)', forged, (b) => (b.error ? b.error : { orderNo: b.orderNo, status: b.status, totals: b.totals }))

const lookup = await call('GET', `/orders/${forged.body.orderNo}?phone=9000012345`)
show('GET /orders/:no?phone= (matching phone)', lookup, (b) => ({ status: b.status, total: b.totals?.total, timeline: b.timeline?.length }))
show('GET /orders/:no?phone= (wrong phone)', await call('GET', `/orders/${forged.body.orderNo}?phone=9000099999`), (b) => b.error)

const login = await call('POST', '/admin/auth/login', { body: { email, password } })
show('POST /admin/auth/login', login, (b) => (b.token ? { token: '<jwt, not shown>', role: b.admin.role } : b.error))
const token = login.body.token
show('POST /admin/auth/login (wrong password)', await call('POST', '/admin/auth/login', { body: { email, password: 'not-the-password' } }), (b) => b.error)

const conf = await call('PATCH', `/admin/orders/${forged.body.orderNo}/status`, { token, body: { status: 'confirmed', note: 'smoke' } })
show('PATCH /admin/orders/:no/status -> confirmed', conf, (b) => ({ status: b.status, allowedNext: b.allowedNext, notifications: b.notifications?.map((n) => `${n.template}:${n.status}`) }))
show('PATCH /admin/orders/:no/status -> pending_payment (illegal)', await call('PATCH', `/admin/orders/${forged.body.orderNo}/status`, { token, body: { status: 'pending_payment' } }), (b) => b.error)

const csv = ['sku,name,slug,category,price,mrp,stock,image_urls', 'SMK-1,Smoke Stool,,chairs,2999,3999,5,https://cdn.example.com/s.jpg', 'SMK-1,Dup,,chairs,2999,3999,5,', 'SMK-2,Bad Price,,chairs,abc,3999,5,', 'SMK-3,Bad Cat,,nowhere,100,200,1,'].join('\n')
const form = new FormData()
form.append('file', new Blob([csv], { type: 'text/csv' }), 'smoke.csv')
const v = await fetch(base + '/admin/import/products/validate', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form })
const vj = await v.json()
console.log(`\n# POST /admin/import/products/validate\n  HTTP ${v.status}  ${JSON.stringify({ total: vj.totalRows, ok: vj.okRows, errors: vj.errorRows, first: vj.errors?.map((e) => `row ${e.row} ${e.field}: ${e.message}`) })}`)
show('POST /admin/import/:batch/apply', await call('POST', `/admin/import/${vj.batchId}/apply`, { token, body: {} }), (b) => b.error || b)
show('GET /admin/dashboard', await call('GET', '/admin/dashboard', { token }), (b) => ({ todayOrders: b.todayOrders, todayRevenue: b.todayRevenue, pending: b.pendingOrders, lowStock: b.lowStockCount }))
show('GET /admin/analytics/overview', await call('GET', '/admin/analytics/overview', { token }), (b) => ({ visitors: b.visitors, orders: b.totalOrders, revenue: b.revenue, pendingPaymentValue: b.pendingPaymentValue, aov: b.averageOrderValue }))
show('POST /payments/juspay/session (not configured)', await call('POST', '/payments/juspay/session', { body: {} }), (b) => b.error)
