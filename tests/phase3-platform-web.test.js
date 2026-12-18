// Phase 3 platform: production serving of the built storefront + admin (fixture dist folders made in a temp dir),
// per-route SEO head (escaping, JSON-LD, 404 for unknown product / combo), sitemap.xml, robots.txt, caching,
// security headers (CSP exactly as the plan), and the HttpOnly refresh cookie + CSRF guard.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'

const root = mkdtempSync(path.join(os.tmpdir(), 'vg-dist-'))
const shopDir = path.join(root, 'shop')
const adminDir = path.join(root, 'admin')
mkdirSync(path.join(shopDir, 'assets'), { recursive: true })
mkdirSync(path.join(adminDir, 'assets'), { recursive: true })
writeFileSync(path.join(shopDir, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<title>Videm's Gallery | Handcrafted furniture</title>
<meta name="description" content="Default shop description">
<meta property="og:title" content="stale">
<script type="module" crossorigin src="/assets/index-AbCd1234.js"></script>
</head><body><div id="root"></div></body></html>`)
writeFileSync(path.join(shopDir, 'assets', 'index-AbCd1234.js'), 'console.log(1)')
writeFileSync(path.join(shopDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
writeFileSync(path.join(adminDir, 'index.html'), '<!doctype html><html><head><title>Admin</title></head><body><div id="admin-root"></div></body></html>')
writeFileSync(path.join(adminDir, 'assets', 'app-ZZzz9999.js'), 'console.log(2)')

process.env.STOREFRONT_DIST = shopDir
process.env.ADMIN_DIST = adminDir
process.env.STOREFRONT_URL = 'https://shop.example.test'
process.env.CORS_ORIGINS = 'https://shop.example.test'
const { setup } = await import('./helpers.js')
const { loginReq, logoutReq, refreshCookieOf, refreshReq, signUp } = await import('./customer-helpers.js')

let t
const q = (sql, params) => t.db.query(sql, params)
const api = () => t.request
const BASE = 'https://shop.example.test'
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]))

before(async () => { t = await setup() })
after(async () => { await t.db.close(); rmSync(root, { recursive: true, force: true }) })

describe('serving the built apps', () => {
  test('storefront SPA fallback with a fresh head; managed tags replaced; HTML no-cache; assets cached by hash', async () => {
    const r = await api().get('/shop')
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /text\/html/)
    assert.equal(r.headers['cache-control'], 'no-cache')
    assert.match(r.text, /<div id="root"><\/div>/)
    assert.equal((r.text.match(/<title>/g) || []).length, 1)
    assert.ok(!r.text.includes('content="stale"'), 'template og: tags are replaced')
    assert.match(r.text, /<link rel="canonical" href="https:\/\/shop\.example\.test\/shop">/)
    const js = await api().get('/assets/index-AbCd1234.js')
    assert.equal(js.status, 200)
    assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal((await api().get('/favicon.svg')).headers['cache-control'], 'public, max-age=3600')
    assert.equal((await api().get('/assets/missing-AbCd1234.js')).status, 404, 'missing files are 404, never index.html')
    assert.equal((await api().get('/index.html')).headers['cache-control'], 'no-cache')
  })

  test('/admin/* serves the admin SPA, never indexed; /api and /uploads are untouched', async () => {
    for (const p of ['/admin', '/admin/', '/admin/orders/VG-20260101-AAAA']) {
      const r = await api().get(p)
      assert.equal(r.status, 200, p)
      assert.match(r.text, /admin-root/)
      assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow')
    }
    assert.equal((await api().get('/admin/assets/app-ZZzz9999.js')).headers['cache-control'], 'public, max-age=31536000, immutable')
    const apiMiss = await api().get('/api/nope')
    assert.equal(apiMiss.status, 404)
    assert.equal(apiMiss.body.error.code, 'NOT_FOUND')
    assert.equal((await api().get('/uploads/none.webp')).status, 404)
    assert.equal((await api().post('/shop')).status, 404)
  })

  test('security headers: CSP exactly as the plan, referrer policy, frame denial', async () => {
    const r = await api().get('/')
    assert.equal(r.headers['content-security-policy'],
      "default-src 'self';script-src 'self' https://accounts.google.com/gsi/client;style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style;font-src 'self' https://fonts.gstatic.com;img-src 'self' data: blob: https:;connect-src 'self' https://accounts.google.com/gsi/;frame-src https://accounts.google.com/gsi/;frame-ancestors 'none';base-uri 'self';form-action 'self';object-src 'none'")
    assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin-allow-popups')
    assert.equal(r.headers['referrer-policy'], 'strict-origin-when-cross-origin')
    assert.equal(r.headers['x-frame-options'], 'DENY')
    assert.equal(r.headers['x-content-type-options'], 'nosniff')
    assert.ok(r.headers['strict-transport-security'])
    assert.equal((await api().get('/api/health')).headers['content-security-policy'], r.headers['content-security-policy'])
  })
})

describe('SEO', () => {
  test('product page: escaped title/description, OG, Product + BreadcrumbList JSON-LD with INR offer; no rating without reviews', async () => {
    await q(`update products set name = $1, description = $2, rating_avg = 0, rating_count = 0 where slug = 'aria-3-seater-sofa'`, ['Aria "3" <Sofa> & co', 'Soft </script><script>alert(1)</script> velvet'])
    const r = await api().get('/product/aria-3-seater-sofa')
    assert.equal(r.status, 200)
    assert.ok(!r.text.includes('<script>alert(1)'), 'no script injection')
    assert.match(r.text, /<title>Aria &quot;3&quot; &lt;Sofa&gt; &amp; co \| /)
    assert.match(r.text, /<meta property="og:type" content="product">/)
    assert.match(r.text, /<link rel="canonical" href="https:\/\/shop\.example\.test\/product\/aria-3-seater-sofa">/)
    const [product, crumbs] = ldOf(r.text)
    assert.equal(product['@type'], 'Product')
    assert.equal(product.name, 'Aria "3" <Sofa> & co')
    assert.equal(product.offers.priceCurrency, 'INR')
    assert.equal(product.offers.price, '38900.00')
    assert.match(product.offers.availability, /^https:\/\/schema\.org\/(InStock|OutOfStock)$/)
    assert.equal(product.aggregateRating, undefined)
    assert.equal(crumbs['@type'], 'BreadcrumbList')
    assert.deepEqual(crumbs.itemListElement.map((i) => i.position), [1, 2, 3])
  })

  test('aggregateRating only with real approved reviews (rating_count > 0)', async () => {
    await q(`update products set rating_avg = 4.5, rating_count = 2 where slug = 'milano-l-shape-sofa'`)
    const [product] = ldOf((await api().get('/product/milano-l-shape-sofa')).text)
    assert.deepEqual([product.aggregateRating.ratingValue, product.aggregateRating.reviewCount], [4.5, 2])
  })

  test('unknown product / combo -> 404 noindex; combo, home and private pages', async () => {
    for (const p of ['/product/does-not-exist', '/combo/nope', '/product/Bad%20Slug!']) {
      const r = await api().get(p)
      assert.equal(r.status, 404, p)
      assert.match(r.text, /<meta name="robots" content="noindex">/)
    }
    const combo = await api().get('/combo/the-living-room-suite')
    assert.equal(combo.status, 200)
    assert.equal(ldOf(combo.text)[0].offers.priceCurrency, 'INR')
    const home = await api().get('/')
    assert.equal(ldOf(home.text)[0]['@type'], 'FurnitureStore')
    for (const p of ['/checkout', '/account/orders', '/order/VG-20260101-AAAA', '/order/VG-20260101-AAAA/invoice', '/reset-password']) {
      const r = await api().get(p)
      assert.equal(r.status, 200, p)
      assert.match(r.text, /<meta name="robots" content="noindex">/, p)
      assert.ok(!/og:title/.test(r.text), p)
    }
  })

  test('sitemap.xml and robots.txt', async () => {
    const s = await api().get('/sitemap.xml')
    assert.equal(s.status, 200)
    assert.match(s.headers['content-type'], /application\/xml/)
    for (const u of ['/', '/shop', '/shop?cat=sofas', '/product/aria-3-seater-sofa', '/combo/the-living-room-suite']) assert.ok(s.text.includes(`<loc>${BASE}${u.replace('&', '&amp;')}</loc>`), u)
    assert.match(s.text, /<lastmod>\d{4}-\d{2}-\d{2}/)
    const r = await api().get('/robots.txt')
    for (const d of ['/account', '/checkout', '/cart', '/admin', '/api']) assert.match(r.text, new RegExp(`^Disallow: ${d}`, 'm'))
    assert.match(r.text, /^Sitemap: https:\/\/shop\.example\.test\/sitemap\.xml$/m)
  })
})

describe('refresh token cookie (vg_rt) + CSRF guard', () => {
  test('login sets an HttpOnly SameSite=Strict cookie scoped to /api/auth; the body has no refresh token', async () => {
    const s = await signUp(api())
    const l = await loginReq(api(), s.who)
    const c = [].concat(l.headers['set-cookie']).find((x) => x.startsWith('vg_rt='))
    assert.match(c, /HttpOnly/)
    assert.match(c, /SameSite=Strict/)
    assert.match(c, /Path=\/api\/auth/)
    assert.match(c, /Max-Age=604800/)
    assert.ok(!/Secure/.test(c), 'Secure only in production or with COOKIE_SECURE=true')
    assert.equal(l.body.refreshToken, undefined)
  })

  test('refresh / logout need X-VG-Client: web and an allowed Origin; logout clears the cookie', async () => {
    const s = await signUp(api())
    const rt = s.tokens.refreshToken
    const noHeader = await api().post('/api/auth/refresh').set('Cookie', `vg_rt=${rt}`).send({})
    assert.deepEqual([noHeader.status, noHeader.body.error.code], [403, 'CSRF_REJECTED'])
    const evil = await api().post('/api/auth/refresh').set('Cookie', `vg_rt=${rt}`).set('X-VG-Client', 'web').set('Origin', 'https://evil.example').send({})
    assert.equal(evil.status, 403)
    const ok = await api().post('/api/auth/refresh').set('Cookie', `vg_rt=${rt}`).set('X-VG-Client', 'web').set('Origin', BASE).send({})
    assert.equal(ok.status, 200)
    const next = refreshCookieOf(ok)
    assert.ok(next && next !== rt)
    assert.equal((await refreshReq(api(), null)).status, 401, 'no cookie')
    const out = await logoutReq(api(), next)
    assert.equal(out.status, 200)
    assert.match([].concat(out.headers['set-cookie']).find((x) => x.startsWith('vg_rt=')), /Expires=Thu, 01 Jan 1970/)
    assert.equal((await refreshReq(api(), next)).status, 401)
  })

  test('CORS allows credentials and the X-VG-Client header for allowed origins only', async () => {
    const pre = await api().options('/api/auth/refresh').set('Origin', BASE).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'x-vg-client,content-type')
    assert.equal(pre.headers['access-control-allow-origin'], BASE)
    assert.equal(pre.headers['access-control-allow-credentials'], 'true')
    assert.match(pre.headers['access-control-allow-headers'], /X-VG-Client/)
    const bad = await api().options('/api/auth/refresh').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST')
    assert.equal(bad.headers['access-control-allow-origin'], undefined)
  })
})
