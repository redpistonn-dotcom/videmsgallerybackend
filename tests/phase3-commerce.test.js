// Phase 3 (BE-A): store / home / invoice settings, public settings, newsletter, admin customer erasure, product tax fields,
// and the pure GST / CSV helpers. Reviews and invoices (which need delivered / confirmed orders) are in phase3-commerce-orders.test.js.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bearer, createAdmin, customer, ids, login, setup } from './helpers.js'
import { signUp } from './customer-helpers.js'

let t, P
const tok = {}
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const H = (role) => bearer(tok[role])

before(async () => {
  t = await setup()
  for (const role of ['owner', 'admin', 'staff']) tok[role] = await login(t.request, await createAdmin(t.db, { role }))
  P = await ids(t.request, 'aria-3-seater-sofa', 'halo-floor-lamp')
})
after(() => t.db.close())

const putSettings = (settings, role = 'owner') => api().put('/api/admin/settings').set(H(role)).send({ settings })
const paths = (r) => (r.body.error?.details || []).map((d) => d.path)

describe('settings: strict store / home / invoice schemas (other keys stay free-form)', () => {
  test('a valid store block is normalised (phones to 10 digits, e-mail lower-case, state canonical) and stored', async () => {
    const r = await putSettings({ store: {
      name: "Videm's Gallery", tagline: 'Handcrafted furniture', phone: '+91 98765-43210', whatsapp: '040 2345 6789', email: ' Hello@Example.COM ',
      address: { line1: '12 MG Road', line2: '', city: 'Hyderabad', state: 'telangana', pincode: '500001' },
      mapUrl: 'https://maps.google.com/?q=videms', hours: 'Mon-Sat 10:00-20:00\nSun 11:00-18:00',
      social: { instagram: 'https://instagram.com/videms', facebook: '', youtube: null }, currency: 'INR',
    } })
    assert.equal(r.status, 200)
    const s = r.body.settings.store
    assert.equal(s.phone, '9876543210')
    assert.equal(s.whatsapp, '4023456789')
    assert.equal(s.email, 'hello@example.com')
    assert.equal(s.address.state, 'Telangana')
    assert.equal(s.social.youtube, '', 'null is stored as an empty field (form friendly)')
  })

  test('invalid store values answer 400 VALIDATION_ERROR with field paths; nothing is stored', async () => {
    const r = await putSettings({ store: { name: '', phone: '12345', email: 'nope', mapUrl: 'http://maps.example.com', social: { instagram: 'javascript:alert(1)' }, address: { pincode: '012345', state: 'Atlantis' }, extra: 1 } })
    assert.equal(r.status, 400)
    assert.equal(r.body.error.code, 'VALIDATION_ERROR')
    for (const p of ['settings.store.name', 'settings.store.phone', 'settings.store.email', 'settings.store.mapUrl', 'settings.store.social.instagram', 'settings.store.address.pincode', 'settings.store.address.state', 'settings.store']) {
      assert.ok(paths(r).includes(p), `missing ${p} in ${paths(r)}`)
    }
    assert.equal((await api().get('/api/admin/settings').set(H('owner'))).body.settings.store.phone, '9876543210')
    assert.equal((await putSettings({ store: { tagline: 'no name' } })).status, 400, 'name is required')
  })

  test('home: announcement / offer chips / trust limits', async () => {
    const ok = await putSettings({ home: {
      announcement: { text: 'Free delivery above ₹25,000', href: '/shop', active: true },
      offerChips: [{ code: 'videm10', title: '10% off', note: 'On orders above ₹20,000' }], trust: ['Own delivery & assembly', 'Solid wood'],
    } })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.settings.home.offerChips[0].code, 'VIDEM10')
    const bad = await putSettings({ home: {
      announcement: { text: 'x'.repeat(121), href: '//evil.example', active: true },
      offerChips: Array.from({ length: 7 }, () => ({ code: 'A1', title: 'T' })), trust: ['a', 'b', 'c', 'd', 'e'],
    } })
    assert.equal(bad.status, 400)
    for (const p of ['settings.home.announcement.text', 'settings.home.announcement.href', 'settings.home.offerChips', 'settings.home.trust']) assert.ok(paths(bad).includes(p), p)
    assert.equal((await putSettings({ home: { offerChips: [{ code: 'BAD CODE!', title: 'x' }] } })).status, 400)
    assert.equal((await putSettings({ home: { announcement: { text: '', active: true } } })).status, 400, 'an active announcement needs text')
    assert.equal((await putSettings({ home: { announcement: { text: 'Sale', href: 'https://example.com/sale', active: true } } })).status, 200)
  })

  test('invoice: GSTIN format and state agreement, GST rate set, 2-character prefix; state code filled from the name', async () => {
    const ok = await putSettings({ invoice: { legalName: 'Videm Furniture LLP', gstin: '36abcde1234f1z5', address: 'Plot 1, Hyderabad', stateName: 'Telangana', defaultGstRate: 18, defaultHsn: '9403', invoicePrefix: 'vg', footerNote: '' } })
    assert.equal(ok.status, 200)
    assert.deepEqual([ok.body.settings.invoice.gstin, ok.body.settings.invoice.stateCode, ok.body.settings.invoice.invoicePrefix], ['36ABCDE1234F1Z5', '36', 'VG'])
    const bad = await putSettings({ invoice: { gstin: '29ABCDE1234F1Z5', stateName: 'Telangana', stateCode: '29', defaultGstRate: 15, defaultHsn: '94', invoicePrefix: 'VGX' } })
    assert.equal(bad.status, 400)
    for (const p of ['settings.invoice.gstin', 'settings.invoice.stateCode', 'settings.invoice.defaultGstRate', 'settings.invoice.defaultHsn', 'settings.invoice.invoicePrefix']) assert.ok(paths(bad).includes(p), p)
    assert.equal((await putSettings({ invoice: { gstin: 'NOT-A-GSTIN' } })).status, 400)
    assert.equal((await putSettings({ invoice: { gstin: '' } })).status, 200, 'an empty GSTIN is allowed (not registered yet)')
  })

  test('other keys keep working as free JSON; staff cannot write; validation runs before anything is stored', async () => {
    assert.equal((await putSettings({ delivery: { radiusKm: 200, strictPincode: false }, misc: [1, 2] })).status, 200)
    assert.equal((await putSettings({ store: { name: 'X' } }, 'staff')).status, 403)
    const mixed = await putSettings({ delivery: { radiusKm: 1 }, store: { name: 'Y', phone: 'bad' } })
    assert.equal(mixed.status, 400)
    assert.equal((await api().get('/api/admin/settings').set(H('owner'))).body.settings.delivery.radiusKm, 200, 'the whole request was rejected')
  })

  test('GET /settings/public: store shows filled-in fields only, home only while active, delivery unchanged, showroom only if set', async () => {
    await putSettings({ store: { name: "Videm's Gallery", phone: '9876543210', email: '', address: { line1: '12 MG Road', line2: '', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }, social: { instagram: 'https://instagram.com/videms', facebook: '' } } })
    await putSettings({ home: { announcement: { text: 'Free delivery above ₹25,000', href: '/shop', active: true }, offerChips: [{ code: 'VIDEM10', title: '10% off' }], trust: ['Solid wood'] } })
    let r = await api().get('/api/settings/public')
    assert.equal(r.status, 200)
    assert.deepEqual(r.body.store, { name: "Videm's Gallery", phone: '9876543210', address: { line1: '12 MG Road', city: 'Hyderabad', state: 'Telangana', pincode: '500001' }, social: { instagram: 'https://instagram.com/videms' } })
    assert.deepEqual(r.body.home, { announcement: { text: 'Free delivery above ₹25,000', href: '/shop' }, offerChips: [{ code: 'VIDEM10', title: '10% off', note: null }], trust: ['Solid wood'] })
    assert.ok(r.body.delivery.zones.length >= 2)
    assert.equal('showroom' in r.body, false, 'the seeded showroom is JSON null: not published')
    await putSettings({ home: { announcement: { text: 'Hidden', active: false } }, showroom: { name: 'Banjara Hills' } })
    r = await api().get('/api/settings/public')
    assert.equal(r.body.home.announcement, null)
    assert.deepEqual(r.body.home.offerChips, [])
    assert.deepEqual(r.body.showroom, { name: 'Banjara Hills' })
  })
})

describe('newsletter: single opt-in, enumeration-safe, unsubscribe token, admin list / export / erase', () => {
  const tokenOf = async (email) => (await q(`select unsubscribe_token from newsletter_subscribers where email = $1`, [email])).rows[0]?.unsubscribe_token

  test('subscribing answers 202 {ok:true} identically for new, repeated and differently-cased addresses', async () => {
    const a = await api().post('/api/newsletter').send({ email: 'reader@example.com', source: 'footer' })
    const b = await api().post('/api/newsletter').send({ email: 'Reader@Example.com', source: 'checkout' })
    assert.equal(a.status, 202)
    assert.deepEqual([b.status, b.body], [a.status, a.body])
    assert.deepEqual(a.body, { ok: true })
    const rows = (await q(`select email, status, source from newsletter_subscribers where email = 'reader@example.com'`)).rows
    assert.deepEqual(rows, [{ email: 'reader@example.com', status: 'subscribed', source: 'footer' }], 'one row; a repeat does not overwrite the source')
    assert.equal((await api().post('/api/newsletter').send({ email: 'not-an-email' })).status, 400)
    assert.equal((await api().post('/api/newsletter').send({ email: 'x@example.com', source: 'popup' })).status, 400)
  })

  test('unsubscribe by token, idempotent; unknown well-formed token also 200; re-subscribing reactivates the same row', async () => {
    const token = await tokenOf('reader@example.com')
    assert.match(token, /^[A-Za-z0-9_-]{43}$/)
    assert.deepEqual((await api().post('/api/newsletter/unsubscribe').send({ token })).body, { ok: true })
    assert.equal((await api().post('/api/newsletter/unsubscribe').send({ token })).status, 200)
    let row = (await q(`select status, unsubscribed_at from newsletter_subscribers where email = 'reader@example.com'`)).rows[0]
    assert.equal(row.status, 'unsubscribed')
    assert.ok(row.unsubscribed_at)
    assert.deepEqual((await api().post('/api/newsletter/unsubscribe').send({ token: 'A'.repeat(43) })).body, { ok: true })
    assert.equal((await api().post('/api/newsletter/unsubscribe').send({ token: 'short' })).status, 400)
    const again = await api().post('/api/newsletter').send({ email: 'reader@example.com', source: 'account' })
    assert.equal(again.status, 202)
    row = (await q(`select status, unsubscribed_at, source from newsletter_subscribers where email = 'reader@example.com'`)).rows[0]
    assert.deepEqual(row, { status: 'subscribed', unsubscribed_at: null, source: 'account' })
    assert.equal(await tokenOf('reader@example.com'), token, 'the unsubscribe link stays valid')
  })

  test('admin list (filters, paging) for every admin role; guests and customer tokens are refused', async () => {
    await api().post('/api/newsletter').send({ email: 'second@example.com' })
    await api().post('/api/newsletter').send({ email: 'gone@example.com' })
    await api().post('/api/newsletter/unsubscribe').send({ token: await tokenOf('gone@example.com') })
    const all = await api().get('/api/admin/newsletter?status=all&limit=2').set(H('staff'))
    assert.equal(all.status, 200)
    assert.equal(all.body.total, 3)
    assert.equal(all.body.items.length, 2)
    assert.deepEqual(Object.keys(all.body.items[0]).sort(), ['email', 'id', 'source', 'status', 'subscribedAt', 'unsubscribedAt'])
    const subs = await api().get('/api/admin/newsletter?status=subscribed').set(H('owner'))
    assert.deepEqual(subs.body.items.map((i) => i.email).sort(), ['reader@example.com', 'second@example.com'])
    assert.equal((await api().get('/api/admin/newsletter?q=SECOND').set(H('owner'))).body.total, 1)
    assert.equal((await api().get('/api/admin/newsletter')).status, 401)
    const cust = await signUp(api())
    assert.equal((await api().get('/api/admin/newsletter').set(cust.auth)).status, 401)
  })

  test('CSV export: subscribed only, formula-looking cells neutralised, unsubscribe link per row, audit-logged', async () => {
    await api().post('/api/newsletter').send({ email: '+sum@example.com' })
    await api().post('/api/newsletter').send({ email: '-2+3@example.com' })
    const r = await api().get('/api/admin/newsletter/export.csv').set(H('admin'))
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /^text\/csv/)
    assert.match(r.headers['content-disposition'], /attachment; filename="newsletter-subscribers-\d{4}-\d{2}-\d{2}\.csv"/)
    const lines = r.text.trim().split('\r\n')
    assert.equal(lines[0], 'email,source,subscribed_at,unsubscribe_url')
    assert.equal(lines.length, 1 + 4)
    assert.ok(!r.text.includes('gone@example.com'))
    assert.ok(lines.some((l) => l.startsWith("'+sum@example.com,")))
    assert.ok(lines.some((l) => l.startsWith("'-2+3@example.com,")))
    assert.ok(lines.every((l, i) => i === 0 || /\/unsubscribe\?token=[A-Za-z0-9_-]{43}$/.test(l)))
    assert.equal((await q(`select count(*)::int n from audit_log where action = 'newsletter.export'`)).rows[0].n, 1)
  })

  test('csvCell: formula prefixes and RFC 4180 quoting', async () => {
    const { csvCell } = await import('../src/routes/admin/newsletter.js')
    assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
    for (const c of ['+1', '-1', '@SUM(A1)', '\tx']) assert.ok(csvCell(c).replace(/^"/, '').startsWith("'"), c)
    assert.equal(csvCell('a,b'), '"a,b"')
    assert.equal(csvCell(null), '')
    assert.equal(csvCell('plain@example.com'), 'plain@example.com')
  })

  test('erase one address: owner / admin only, 404 for unknown, no copy of the address in the audit trail', async () => {
    const id = (await q(`select id from newsletter_subscribers where email = 'second@example.com'`)).rows[0].id
    assert.equal((await api().delete(`/api/admin/newsletter/${id}`).set(H('staff'))).status, 403)
    assert.deepEqual((await api().delete(`/api/admin/newsletter/${id}`).set(H('admin'))).body, { ok: true })
    assert.equal((await api().delete(`/api/admin/newsletter/${id}`).set(H('admin'))).status, 404)
    assert.equal((await q(`select count(*)::int n from newsletter_subscribers where email = 'second@example.com'`)).rows[0].n, 0)
    const audit = JSON.stringify((await q(`select * from audit_log where action like 'newsletter.%'`)).rows)
    assert.ok(audit.includes('newsletter.erase'))
    assert.ok(!audit.includes('second@example.com'))
  })
})

describe('admin customer erasure (POST /admin/customers/:id/erase)', () => {
  let who, orderNo

  before(async () => {
    who = await signUp(api(), { email: 'erase-me@example.com' })
    const o = await api().post('/api/orders').set(who.auth).send({ ...customer({ customer: { name: who.who.name, phone: who.who.phone, email: 'erase-me@example.com' } }), items: [{ type: 'product', productId: P['halo-floor-lamp'], qty: 1 }] })
    assert.equal(o.status, 201)
    orderNo = o.body.orderNo
    await api().post('/api/newsletter').send({ email: 'erase-me@example.com', source: 'account' })
  })

  const erase = (role, body = { confirm: 'ERASE' }, id = who.customer.id) => api().post(`/api/admin/customers/${id}/erase`).set(H(role)).send(body)

  test('owner only, typed confirmation required', async () => {
    assert.equal((await erase('staff')).status, 403)
    assert.equal((await erase('admin')).status, 403)
    assert.equal((await erase('owner', {})).status, 400)
    assert.equal((await erase('owner', { confirm: 'erase' })).status, 400)
    assert.equal((await erase('owner', { confirm: 'ERASE' }, '00000000-0000-4000-8000-000000000000')).status, 404)
  })

  test('409 OPEN_ORDERS while an order is not delivered / cancelled / refunded', async () => {
    const r = await erase('owner')
    assert.equal(r.status, 409)
    assert.equal(r.body.error.code, 'OPEN_ORDERS')
    assert.deepEqual(r.body.error.details.openOrders, [orderNo])
    assert.equal((await api().get('/api/me').set(who.auth)).status, 200, 'nothing changed')
  })

  test('after the order is closed: anonymised record returned, sessions and mailing-list row gone, order kept, audit without personal data', async () => {
    assert.equal((await api().patch(`/api/admin/orders/${orderNo}/status`).set(H('admin')).send({ status: 'cancelled' })).status, 200)
    const r = await erase('owner')
    assert.equal(r.status, 200)
    assert.equal(r.body.id, who.customer.id)
    assert.equal(r.body.status, 'anonymised')
    assert.equal(r.body.name, 'Erased customer')
    assert.equal(r.body.email, null)
    assert.match(r.body.phone, /^erased-/)
    assert.equal(r.body.login.password, false)
    assert.equal((await api().get('/api/me').set(who.auth)).status, 401, 'the access token died with the sessions')
    assert.equal((await q(`select count(*)::int n from newsletter_subscribers where email = 'erase-me@example.com'`)).rows[0].n, 0)
    assert.equal((await q(`select count(*)::int n from orders where order_no = $1`, [orderNo])).rows[0].n, 1)
    const audit = (await q(`select diff from audit_log where action = 'customer.erase'`)).rows
    assert.equal(audit.length, 1)
    assert.ok(!JSON.stringify(audit).includes('erase-me@example.com') && !JSON.stringify(audit).includes(who.who.phone))
    assert.equal((await q(`select count(*)::int n from customer_security_events where customer_id = $1 and event = 'anonymised'`, [who.customer.id])).rows[0].n, 1)
    const again = await erase('owner')
    assert.equal(again.status, 409)
    assert.equal(again.body.error.code, 'CUSTOMER_ERASED')
  })
})

describe('products: hsnCode / gstRate (admin create, update, read)', () => {
  let catId, pid
  before(async () => { catId = (await q(`select id from categories where slug = 'sofas'`)).rows[0].id })

  test('create with tax fields, read them back, clear one, reject bad values', async () => {
    const c = await api().post('/api/admin/products').set(H('admin')).send({ sku: 'TAX-1', name: 'Tax Test Chair', categoryId: catId, price: 1000, mrp: 1200, hsnCode: '9401', gstRate: 12 })
    assert.equal(c.status, 201)
    pid = c.body.id
    assert.deepEqual([c.body.hsnCode, c.body.gstRate], ['9401', 12])
    const plain = await api().post('/api/admin/products').set(H('admin')).send({ sku: 'TAX-2', name: 'No Tax Fields', categoryId: catId, price: 10, mrp: 10 })
    assert.deepEqual([plain.status, plain.body.hsnCode, plain.body.gstRate], [201, null, null])
    const u = await api().put(`/api/admin/products/${pid}`).set(H('admin')).send({ gstRate: null, hsnCode: '' })
    assert.deepEqual([u.status, u.body.hsnCode, u.body.gstRate], [200, null, null])
    assert.equal((await api().put(`/api/admin/products/${pid}`).set(H('admin')).send({ gstRate: 28, hsnCode: '94036000' })).body.gstRate, 28)
    const g = await api().get(`/api/admin/products/${pid}`).set(H('staff'))
    assert.deepEqual([g.body.hsnCode, g.body.gstRate], ['94036000', 28])
    assert.ok((await api().get('/api/admin/products?q=TAX-1').set(H('staff'))).body.items.every((i) => 'hsnCode' in i && 'gstRate' in i))
    for (const bad of [{ hsnCode: '12' }, { hsnCode: '9403x' }, { gstRate: 15 }, { gstRate: '18' }]) {
      assert.equal((await api().put(`/api/admin/products/${pid}`).set(H('admin')).send(bad)).status, 400, JSON.stringify(bad))
    }
  })

  test('the public product JSON is unchanged in shape and the sample ratings are gone (derived from approved reviews only)', async () => {
    const p = await api().get('/api/products/aria-3-seater-sofa')
    assert.deepEqual([p.body.rating, p.body.reviews], [0, 0])
    assert.equal(p.body.hsnCode, undefined)
    assert.equal((await q(`select count(*)::int n from products where rating_count <> 0 or rating_avg <> 0`)).rows[0].n, 0)
  })
})

describe('GST helpers (pure)', () => {
  test('amount in words, Indian numbering', async () => {
    const { amountInWords, indianWords } = await import('../src/lib/gst.js')
    assert.equal(amountInWords(3899000), 'Rupees Thirty-Eight Thousand Nine Hundred Ninety Only')
    assert.equal(amountInWords(12345678950), 'Rupees Twelve Crore Thirty-Four Lakh Fifty-Six Thousand Seven Hundred Eighty-Nine and Fifty Paise Only')
    assert.equal(amountInWords(10000000), 'Rupees One Lakh Only')
    assert.equal(amountInWords(5), 'Rupees Zero and Five Paise Only')
    assert.equal(indianWords(1_00_00_00_000), 'One Hundred Crore')
    assert.equal(indianWords(1011), 'One Thousand Eleven')
  })

  test('financial year boundary in India time; inclusive tax split is exact; pro-rata allocation sums to the total', async () => {
    const g = await import('../src/lib/gst.js')
    assert.deepEqual(g.financialYear(g.istDate('2027-03-31T18:29:59Z')), { startYear: 2026, label: '2026-27' })
    assert.deepEqual(g.financialYear(g.istDate('2027-03-31T18:30:00Z')), { startYear: 2027, label: '2027-28' })
    assert.deepEqual(g.financialYear('2099-12-31'), { startYear: 2099, label: '2099-00' })
    assert.equal(g.formatInvoiceNo('VG', '2026-27', 1), 'VG/2026-27/00001')
    for (const [amount, rate] of [[3890000, 18], [1, 18], [999999, 28], [101, 5], [500, 0], [123457, 12]]) {
      for (const intra of [true, false]) {
        const s = g.splitInclusive(amount, rate, intra)
        assert.equal(s.taxable + s.cgst + s.sgst + s.igst, amount)
        if (intra) assert.equal(s.cgst, s.sgst)
        assert.ok(Math.abs(s.taxable - (amount * 100) / (100 + rate)) <= 1)
      }
    }
    assert.deepEqual(g.allocate(1000, [333, 333, 334]), [333, 333, 334])
    assert.deepEqual(g.allocate(7, [1, 1, 1]), [3, 2, 2])
    assert.equal(g.allocate(123457, [5_000_000_000, 7_000_000_001, 3]).reduce((a, b) => a + b, 0), 123457)
    assert.deepEqual(g.gstState('Jammu & Kashmir'), { name: 'Jammu and Kashmir', code: '01' })
    assert.equal(g.gstState('Atlantis'), null)
  })
})
