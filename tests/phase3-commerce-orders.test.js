// Phase 3 (BE-A): verified-purchase reviews (eligibility incl. combo pieces, moderation, derived ratings, featured, erasure)
// and GST invoices (gapless numbering per Indian financial year, rollback safety, intra vs inter state, pro-rata coupon,
// paise-exact totals, frozen tax classification, access rules for admin / account / guest).
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'
import { signUp } from './customer-helpers.js'

let t, P
const tok = {}
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const H = (role) => bearer(tok[role])
const paise = (r) => Math.round(r * 100)

before(async () => {
  t = await setup()
  for (const role of ['owner', 'admin', 'staff']) tok[role] = await login(t.request, await createAdmin(t.db, { role }))
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp', 'luna-coffee-table', 'nord-tv-unit', 'torcello-dining-chair', 'aethel-6-seater-dining', 'cora-accent-chair', 'oslo-tv-unit-55')
})
after(() => t.db.close())

const line = (slug, qty = 1) => ({ type: 'product', productId: P[slug], qty })
async function placeOrder(items, { auth, contact = {}, address = {}, couponCode } = {}) {
  let req = api().post('/api/orders')
  if (auth) req = req.set(auth)
  const r = await req.send({ ...customer({ customer: contact, address }), items, ...(couponCode ? { couponCode } : {}) })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return r.body.orderNo
}
const move = async (orderNo, ...statuses) => {
  for (const status of statuses) {
    const r = await api().patch(`/api/admin/orders/${orderNo}/status`).set(H('admin')).send({ status })
    assert.equal(r.status, 200, `${status}: ${JSON.stringify(r.body)}`)
  }
}
const deliver = (orderNo) => move(orderNo, 'confirmed', 'processing', 'packed', 'out_for_delivery', 'delivered')
const product = async (slug) => (await api().get(`/api/products/${slug}`)).body
const longText = (s) => `${s} The finish is beautiful and the delivery team assembled it carefully.`

describe('reviews: verified purchase, moderation, derived rating', () => {
  let A, B, orderA, reviewA, reviewPiece, reviewB

  before(async () => {
    A = await signUp(api(), { name: 'priya sharma' })
    B = await signUp(api(), { name: 'Ravi' })
    orderA = await placeOrder([line('aria-3-seater-sofa'), { type: 'combo', comboSlug: 'the-dining-set', qty: 1 }], { auth: A.auth, contact: { name: 'Priya Sharma', phone: A.who.phone } })
  })

  test('guests are refused; nothing is eligible before delivery (403 NOT_ELIGIBLE)', async () => {
    assert.equal((await api().get('/api/me/reviews/eligible')).status, 401)
    assert.equal((await api().post('/api/me/reviews').send({ productId: P['aria-3-seater-sofa'], rating: 5, body: 'Lovely sofa indeed' })).status, 401)
    await move(orderA, 'confirmed')
    assert.deepEqual((await api().get('/api/me/reviews/eligible').set(A.auth)).body, { items: [] })
    const r = await api().post('/api/me/reviews').set(A.auth).send({ productId: P['aria-3-seater-sofa'], rating: 5, body: 'Lovely sofa indeed' })
    assert.equal(r.status, 403)
    assert.equal(r.body.error.code, 'NOT_ELIGIBLE')
  })

  test('after delivery: product lines and combo pieces are eligible, with the order number', async () => {
    await move(orderA, 'processing', 'packed', 'out_for_delivery', 'delivered')
    const el = (await api().get('/api/me/reviews/eligible').set(A.auth)).body.items
    assert.deepEqual(el.map((i) => i.slug).sort(), ['aethel-6-seater-dining', 'aria-3-seater-sofa', 'halo-floor-lamp', 'torcello-dining-chair'])
    assert.ok(el.every((i) => i.orderNo === orderA && i.deliveredAt && i.productId && i.name))
  })

  test('submit: 201 pending with "First L." author; duplicate 409; validation 400; unknown 404; not bought 403', async () => {
    const r = await api().post('/api/me/reviews').set(A.auth).send({ productId: P['aria-3-seater-sofa'], rating: 5, title: 'Gorgeous', body: longText('Beautiful velvet and very comfortable.') })
    assert.equal(r.status, 201)
    assert.deepEqual(Object.keys(r.body.review).sort(), ['body', 'createdAt', 'id', 'product', 'rating', 'status', 'title'])
    assert.equal(r.body.review.status, 'pending')
    assert.deepEqual(r.body.review.product, { name: 'Aria 3 Seater Sofa', slug: 'aria-3-seater-sofa' })
    reviewA = r.body.review.id
    assert.equal((await q(`select author_name from product_reviews where id = $1`, [reviewA])).rows[0].author_name, 'Priya S.')
    const dup = await api().post('/api/me/reviews').set(A.auth).send({ productId: P['aria-3-seater-sofa'], rating: 4, body: 'Second try at a review' })
    assert.deepEqual([dup.status, dup.body.error.code], [409, 'ALREADY_REVIEWED'])
    assert.equal((await api().post('/api/me/reviews').set(A.auth).send({ productId: P['halo-floor-lamp'], rating: 6, body: 'Too many stars here' })).status, 400)
    assert.equal((await api().post('/api/me/reviews').set(A.auth).send({ productId: P['halo-floor-lamp'], rating: 4, body: 'short' })).status, 400)
    assert.equal((await api().post('/api/me/reviews').set(A.auth).send({ productId: '00000000-0000-4000-8000-000000000001', rating: 4, body: 'Unknown product here' })).status, 404)
    const nb = await api().post('/api/me/reviews').set(A.auth).send({ productId: P['nord-tv-unit'], rating: 4, body: 'Never bought this one' })
    assert.deepEqual([nb.status, nb.body.error.code], [403, 'NOT_ELIGIBLE'])
    const piece = await api().post('/api/me/reviews').set(A.auth).send({ productId: P['torcello-dining-chair'], rating: 3, title: '', body: 'Chairs are fine but a little hard to sit on.' })
    assert.equal(piece.status, 201, 'a combo piece is reviewable')
    assert.equal(piece.body.review.title, null)
    reviewPiece = piece.body.review.id
    assert.deepEqual((await api().get('/api/me/reviews/eligible').set(A.auth)).body.items.map((i) => i.slug).sort(), ['aethel-6-seater-dining', 'halo-floor-lamp'])
  })

  test('pending reviews are invisible and do not count; /me/reviews lists them with status', async () => {
    const pub = await api().get('/api/products/aria-3-seater-sofa/reviews')
    assert.equal(pub.status, 200)
    assert.deepEqual(pub.body.summary, { average: 0, count: 0, histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } })
    assert.deepEqual(pub.body.items, [])
    assert.deepEqual([(await product('aria-3-seater-sofa')).rating, (await product('aria-3-seater-sofa')).reviews], [0, 0])
    const mine = (await api().get('/api/me/reviews').set(A.auth)).body.items
    assert.equal(mine.length, 2)
    assert.ok(mine.every((m) => m.status === 'pending' && m.product.slug))
    assert.equal((await api().get('/api/products/no-such-product/reviews')).status, 404)
  })

  test('admin list: shape, counts, filters; staff reads but cannot moderate; customers are refused', async () => {
    const r = await api().get('/api/admin/reviews?status=pending').set(H('staff'))
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.counts, { pending: 2, approved: 0, rejected: 0 })
    const item = r.body.items.find((i) => i.id === reviewA)
    assert.deepEqual(item.product, { id: P['aria-3-seater-sofa'], name: 'Aria 3 Seater Sofa', slug: 'aria-3-seater-sofa' })
    assert.deepEqual(item.customer, { id: A.customer.id, name: A.customer.name })
    assert.deepEqual([item.orderNo, item.author, item.reply, item.rejectReason, item.status], [orderA, 'Priya S.', null, null, 'pending'])
    assert.equal((await api().get(`/api/admin/reviews?productId=${P['torcello-dining-chair']}`).set(H('staff'))).body.total, 1)
    assert.equal((await api().get('/api/admin/reviews?q=velvet').set(H('staff'))).body.total, 1)
    assert.equal((await api().patch(`/api/admin/reviews/${reviewA}`).set(H('staff')).send({ status: 'approved' })).status, 403)
    assert.equal((await api().get('/api/admin/reviews').set(A.auth)).status, 401)
  })

  test('approving drives the product rating; a second customer\'s review averages; rejecting recounts; histogram and sorts', async () => {
    const ap = await api().patch(`/api/admin/reviews/${reviewA}`).set(H('admin')).send({ status: 'approved' })
    assert.deepEqual([ap.status, ap.body.status], [200, 'approved'])
    assert.deepEqual([(await product('aria-3-seater-sofa')).rating, (await product('aria-3-seater-sofa')).reviews], [5, 1])
    await api().patch(`/api/admin/reviews/${reviewPiece}`).set(H('admin')).send({ status: 'approved' })
    assert.equal((await product('torcello-dining-chair')).rating, 3)

    const orderB = await placeOrder([line('aria-3-seater-sofa')], { auth: B.auth, contact: { name: 'Ravi', phone: B.who.phone } })
    await deliver(orderB)
    const rb = await api().post('/api/me/reviews').set(B.auth).send({ productId: P['aria-3-seater-sofa'], rating: 4, body: 'Good sofa, the colour is slightly darker than in the photos.' })
    assert.equal(rb.status, 201)
    reviewB = rb.body.review.id
    assert.equal((await q(`select author_name from product_reviews where id = $1`, [reviewB])).rows[0].author_name, 'Ravi')
    await api().patch(`/api/admin/reviews/${reviewB}`).set(H('owner')).send({ status: 'approved' })
    let pub = await api().get('/api/products/aria-3-seater-sofa/reviews?sort=lowest')
    assert.deepEqual(pub.body.summary, { average: 4.5, count: 2, histogram: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 } })
    assert.deepEqual(pub.body.items.map((i) => i.rating), [4, 5])
    assert.deepEqual(Object.keys(pub.body.items[0]).sort(), ['author', 'body', 'createdAt', 'id', 'rating', 'reply', 'title', 'verified'])
    assert.equal(pub.body.items[0].verified, true)
    assert.deepEqual((await api().get('/api/products/aria-3-seater-sofa/reviews?sort=highest&limit=1')).body.items.map((i) => i.rating), [5])
    assert.equal((await product('aria-3-seater-sofa')).rating, 4.5)

    const rj = await api().patch(`/api/admin/reviews/${reviewB}`).set(H('admin')).send({ status: 'rejected', rejectReason: 'Mentions a competitor' })
    assert.deepEqual([rj.status, rj.body.status, rj.body.rejectReason], [200, 'rejected', 'Mentions a competitor'])
    pub = await api().get('/api/products/aria-3-seater-sofa/reviews')
    assert.deepEqual([pub.body.summary.average, pub.body.summary.count], [5, 1])
    const back = await api().patch(`/api/admin/reviews/${reviewB}`).set(H('admin')).send({ status: 'approved' })
    assert.equal(back.body.rejectReason, null, 'the reason is cleared when the review is approved')
    const bad = await api().patch(`/api/admin/reviews/${reviewB}`).set(H('admin')).send({ rejectReason: 'not rejecting' })
    assert.equal(bad.status, 422)
    assert.equal((await api().patch(`/api/admin/reviews/${reviewB}`).set(H('admin')).send({})).status, 400)
    assert.equal((await api().patch('/api/admin/reviews/00000000-0000-4000-8000-000000000002').set(H('admin')).send({ status: 'approved' })).status, 404)
  })

  test('shop reply is public and removable; featured = approved, 4+ stars, 40+ characters, newest first', async () => {
    const rp = await api().patch(`/api/admin/reviews/${reviewA}`).set(H('admin')).send({ reply: 'Thank you, Priya!' })
    assert.equal(rp.body.reply.body, 'Thank you, Priya!')
    let item = (await api().get('/api/products/aria-3-seater-sofa/reviews')).body.items.find((i) => i.id === reviewA)
    assert.equal(item.reply.body, 'Thank you, Priya!')
    assert.ok(item.reply.at)
    await api().patch(`/api/admin/reviews/${reviewA}`).set(H('admin')).send({ reply: null })
    item = (await api().get('/api/products/aria-3-seater-sofa/reviews')).body.items.find((i) => i.id === reviewA)
    assert.equal(item.reply, null)
    const f = await api().get('/api/reviews/featured?limit=6')
    assert.equal(f.status, 200)
    assert.deepEqual(f.body.items.map((i) => i.id), [reviewB, reviewA], 'the 3-star combo-piece review is not featured')
    assert.deepEqual(Object.keys(f.body.items[0]).sort(), ['author', 'body', 'createdAt', 'id', 'product', 'rating', 'title'])
    assert.deepEqual(f.body.items[0].product, { name: 'Aria 3 Seater Sofa', slug: 'aria-3-seater-sofa' })
  })

  test('deleting recounts the rating; every moderation is audit-logged', async () => {
    assert.equal((await api().delete(`/api/admin/reviews/${reviewPiece}`).set(H('staff'))).status, 403)
    assert.deepEqual((await api().delete(`/api/admin/reviews/${reviewPiece}`).set(H('admin'))).body, { ok: true })
    assert.deepEqual([(await product('torcello-dining-chair')).rating, (await product('torcello-dining-chair')).reviews], [0, 0])
    assert.equal((await api().delete(`/api/admin/reviews/${reviewPiece}`).set(H('admin'))).status, 404)
    const actions = (await q(`select action, count(*)::int n from audit_log where entity = 'product_review' group by action`)).rows
    assert.ok(actions.find((a) => a.action === 'review.moderate')?.n >= 5)
    assert.ok(actions.find((a) => a.action === 'review.delete')?.n === 1)
  })

  test('erasing the author keeps the review and the rating but removes the name and the link', async () => {
    const r = await api().post(`/api/admin/customers/${A.customer.id}/erase`).set(H('owner')).send({ confirm: 'ERASE' })
    assert.equal(r.status, 200)
    const row = (await q(`select customer_id, author_name, status from product_reviews where id = $1`, [reviewA])).rows[0]
    assert.deepEqual(row, { customer_id: null, author_name: 'Anonymous', status: 'approved' })
    assert.equal((await product('aria-3-seater-sofa')).reviews, 2)
    const admin = (await api().get(`/api/admin/reviews?productId=${P['aria-3-seater-sofa']}`).set(H('staff'))).body.items.find((i) => i.id === reviewA)
    assert.deepEqual([admin.customer, admin.author], [null, 'Anonymous'])
  })
})

describe('GST invoices', () => {
  let C, fy, o1, o2, o3

  before(async () => {
    const g = await import('../src/lib/gst.js')
    fy = g.financialYear(g.istDate(new Date())).label
    C = await signUp(api())
    const s = await api().put('/api/admin/settings').set(H('owner')).send({ settings: { invoice: {
      legalName: 'Videm Furniture LLP', gstin: '36ABCDE1234F1Z5', address: 'Plot 1, Jubilee Hills\nHyderabad 500033', stateName: 'Telangana',
      defaultGstRate: 18, defaultHsn: '9403', invoicePrefix: 'VG', footerNote: 'Goods once delivered are covered by our 3-year warranty.',
    } } })
    assert.equal(s.status, 200)
  })

  const adminInvoice = (key) => api().get(`/api/admin/orders/${key}/invoice`).set(H('staff'))
  const cents = (inv) => {
    const all = [...inv.lines, ...(inv.shipping ? [inv.shipping] : [])]
    return {
      lines: all.reduce((a, l) => a + paise(l.total), 0),
      parts: paise(inv.totals.taxableValue) + paise(inv.totals.cgst) + paise(inv.totals.sgst) + paise(inv.totals.igst),
      grand: paise(inv.totals.grandTotal),
    }
  }

  test('409 INVOICE_NOT_AVAILABLE until the order is confirmed (admin, account and guest endpoints)', async () => {
    o1 = await placeOrder([line('luna-coffee-table'), line('torcello-dining-chair', 3)], { auth: C.auth, contact: { name: 'Meera Iyer', phone: C.who.phone } })
    for (const r of [await adminInvoice(o1), await api().get(`/api/me/orders/${o1}/invoice`).set(C.auth), await api().get(`/api/orders/${o1}/invoice?phone=${C.who.phone}`)]) {
      assert.deepEqual([r.status, r.body.error.code], [409, 'INVOICE_NOT_AVAILABLE'])
    }
  })

  test('numbers are sequential per financial year; a rolled-back confirmation gives its number back (no gaps)', async () => {
    const fyStart = Number(fy.slice(0, 4))
    const seq = async () => (await q(`select last_seq from invoice_counters where fy_start_year = $1`, [fyStart])).rows[0]?.last_seq ?? 0
    const num = (n) => `VG/${fy}/${String(n).padStart(5, '0')}`
    const base = await seq() // the review suite above confirmed orders in this database too
    await move(o1, 'confirmed')
    o2 = await placeOrder([line('halo-floor-lamp')], { contact: { name: 'Guest Buyer', phone: '9811100001' } })
    const lost = await placeOrder([line('halo-floor-lamp')], { contact: { name: 'Rolled Back', phone: '9811100002' } })
    const { tx } = await import('../src/db/index.js')
    const { changeStatus } = await import('../src/services/orderStatus.js')
    const lostId = (await q(`select id from orders where order_no = $1`, [lost])).rows[0].id
    await assert.rejects(tx(async (tq) => { await changeStatus(tq, lostId, 'confirmed'); throw new Error('payment provider timeout') }), /timeout/)
    assert.equal((await q(`select invoice_no from orders where id = $1`, [lostId])).rows[0].invoice_no, null)
    await move(o2, 'confirmed')
    const n1 = (await adminInvoice(o1)).body.invoice.number
    const n2 = (await adminInvoice(o2)).body.invoice.number
    assert.deepEqual([n1, n2], [num(base + 1), num(base + 2)])
    await move(lost, 'confirmed')
    assert.equal((await adminInvoice(lost)).body.invoice.number, num(base + 3))
    assert.equal(await seq(), base + 3)
  })

  test('financial-year rollover at midnight 1 April India time restarts the serial', async () => {
    const { tx } = await import('../src/db/index.js')
    const { assignInvoiceNumber } = await import('../src/services/invoices.js')
    const nos = []
    for (const at of ['2041-03-31T18:29:59Z', '2041-03-31T18:30:00Z', '2041-04-02T05:00:00Z']) { // years no other test touches
      const no = await placeOrder([line('halo-floor-lamp')], { contact: { name: 'FY Test', phone: '9811100003' } })
      const id = (await q(`select id from orders where order_no = $1`, [no])).rows[0].id
      await q(`update orders set status = 'confirmed', confirmed_at = now() where id = $1`, [id]) // confirmed outside the API: no number yet
      nos.push(await tx((tq) => assignInvoiceNumber(tq, id, { at })))
      assert.equal(await tx((tq) => assignInvoiceNumber(tq, id, { at })), nos.at(-1), 'assigning again is a no-op')
    }
    assert.deepEqual(nos, ['VG/2040-41/00001', 'VG/2041-42/00001', 'VG/2041-42/00002'])
    const dates = (await q(`select to_char(invoice_date, 'YYYY-MM-DD') d from orders where invoice_no = any($1::text[]) order by invoice_no`, [nos])).rows.map((r) => r.d)
    assert.deepEqual(dates, ['2041-03-31', '2041-04-01', '2041-04-02'])
  })

  test('intra-state (Telangana -> Telangana): CGST = SGST, seller / buyer blocks, totals equal the order total to the paisa', async () => {
    const r = await api().get(`/api/me/orders/${o1}/invoice`).set(C.auth)
    assert.equal(r.status, 200)
    const inv = r.body.invoice
    assert.deepEqual([inv.taxType, inv.placeOfSupply, inv.date.length, inv.orderNo, inv.paymentStatus, inv.orderStatus], ['intra', 'Telangana (36)', 10, o1, 'pending', 'confirmed'])
    assert.deepEqual(inv.seller, { legalName: 'Videm Furniture LLP', gstin: '36ABCDE1234F1Z5', address: 'Plot 1, Jubilee Hills\nHyderabad 500033', stateName: 'Telangana', stateCode: '36' })
    assert.deepEqual(inv.buyer, { name: 'Meera Iyer', phone: C.who.phone, email: 'asha@example.com', address: '12 MG Road, Flat 4\nHyderabad - 500001\nTelangana', stateName: 'Telangana', stateCode: '36' })
    assert.equal(inv.lines.length, 2)
    for (const l of inv.lines) {
      assert.deepEqual([l.hsn, l.gstRate, l.igst, l.discount], ['9403', 18, 0, 0])
      assert.equal(l.cgst, l.sgst)
      assert.equal(paise(l.taxableValue) + paise(l.cgst) + paise(l.sgst), paise(l.total))
      assert.equal(paise(l.total), paise(l.unitPrice) * l.qty)
    }
    const order = (await api().get(`/api/me/orders/${o1}`).set(C.auth)).body
    const c = cents(inv)
    assert.deepEqual([c.lines, c.parts, c.grand], [paise(order.totals.total), paise(order.totals.total), paise(order.totals.total)])
    assert.equal(inv.shipping, null, 'free delivery above the threshold: no shipping line')
    assert.match(inv.totals.amountInWords, /^Rupees .+ Only$/)
    assert.equal(inv.notes, "GST rates and HSN codes to be confirmed by the shop's accountant.")
    assert.equal(inv.footerNote, 'Goods once delivered are covered by our 3-year warranty.')
  })

  test('inter-state (Karnataka buyer): IGST only; shipping is taxed at the default rate and included', async () => {
    o3 = await placeOrder([line('halo-floor-lamp')], { contact: { name: 'Kiran Rao', phone: '9811100004' }, address: { city: 'Bengaluru', state: 'Karnataka', pincode: '560001' } })
    await move(o3, 'confirmed')
    const inv = (await api().get(`/api/orders/${o3}/invoice?phone=9811100004`)).body.invoice
    assert.deepEqual([inv.taxType, inv.placeOfSupply, inv.buyer.stateCode], ['inter', 'Karnataka (29)', '29'])
    assert.ok(inv.lines.every((l) => l.igst > 0 && l.cgst === 0 && l.sgst === 0))
    assert.ok(inv.shipping && inv.shipping.total > 0 && inv.shipping.igst > 0 && inv.shipping.gstRate === 18)
    const order = (await api().get(`/api/orders/${o3}?phone=9811100004`)).body
    assert.equal(inv.shipping.total, order.totals.shipping)
    const c = cents(inv)
    assert.deepEqual([c.lines, c.parts, c.grand], Array(3).fill(paise(order.totals.total)))
    assert.equal(inv.totals.amountInWords, (await import('../src/lib/gst.js')).amountInWords(paise(order.totals.total)))
  })

  test('coupon discount is spread pro rata over the lines; per-product HSN / rate are used and frozen at issue; combos use the defaults', async () => {
    const cp = await api().post('/api/admin/coupons').set(H('admin')).send({ code: 'ODD7', discountType: 'percent', value: 7, minSubtotal: 0 })
    assert.equal(cp.status, 201)
    const pr = await api().put(`/api/admin/products/${P['cora-accent-chair']}`).set(H('admin')).send({ hsnCode: '9401', gstRate: 12 })
    assert.equal(pr.status, 200)
    const no = await placeOrder([line('cora-accent-chair', 3), line('oslo-tv-unit-55'), { type: 'combo', comboSlug: 'the-dining-set', qty: 1 }],
      { contact: { name: 'Coupon Buyer', phone: '9811100005' }, couponCode: 'ODD7' })
    await move(no, 'confirmed')
    await api().put(`/api/admin/products/${P['cora-accent-chair']}`).set(H('admin')).send({ gstRate: 5 }) // after issue: must not change the invoice
    const inv = (await adminInvoice(no)).body.invoice
    const order = (await api().get(`/api/admin/orders/${no}`).set(H('staff'))).body
    assert.ok(order.totals.discount > 0)
    assert.equal(inv.lines.reduce((a, l) => a + paise(l.discount), 0), paise(order.totals.discount), 'line discounts add up to the coupon discount')
    const chair = inv.lines.find((l) => l.description.startsWith('Cora Accent Chair'))
    assert.deepEqual([chair.hsn, chair.gstRate, chair.qty], ['9401', 12, 3])
    const combo = inv.lines.find((l) => l.description.startsWith('The Dining Sanctuary: '))
    assert.deepEqual([combo.hsn, combo.gstRate], ['9403', 18])
    assert.match(combo.description, /4 x Torcello Dining Chair/)
    for (const l of inv.lines) assert.equal(paise(l.total), paise(l.unitPrice) * l.qty - paise(l.discount))
    const c = cents(inv)
    assert.deepEqual([c.lines, c.parts, c.grand], Array(3).fill(paise(order.totals.total)))
    // the same number every time it is printed
    assert.deepEqual((await adminInvoice(no)).body, { invoice: inv })
  })

  test('access: other customers and wrong phones get 404; staff can read; a cancelled order keeps its invoice number', async () => {
    const other = await signUp(api())
    assert.equal((await api().get(`/api/me/orders/${o1}/invoice`).set(other.auth)).status, 404)
    assert.equal((await api().get(`/api/orders/${o1}/invoice?phone=9000000000`)).status, 404)
    assert.equal((await api().get(`/api/orders/${o1}/invoice`)).status, 400)
    assert.equal((await api().get(`/api/me/orders/${o1}/invoice`)).status, 401)
    assert.equal((await api().get(`/api/admin/orders/${o1}/invoice`)).status, 401)
    const id = (await q(`select id from orders where order_no = $1`, [o2])).rows[0].id
    const byId = await adminInvoice(id)
    assert.equal(byId.status, 200)
    await move(o2, 'cancelled')
    const after = (await adminInvoice(o2)).body.invoice
    assert.deepEqual([after.number, after.orderStatus], [byId.body.invoice.number, 'cancelled'])
    assert.equal((await adminInvoice('VG-20990101-ZZZZ')).status, 404)
  })
})
