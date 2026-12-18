// Per-route <head> for the storefront HTML: title, description, canonical, robots, Open Graph, Twitter card and JSON-LD
// (Product + BreadcrumbList on product / combo pages, BreadcrumbList on category pages, FurnitureStore on the home page).
// Every value is escaped for its context (HTML attribute / text, or JSON inside <script>). aggregateRating is emitted only
// when the product has approved reviews (products.rating_count is derived from approved reviews only).
import { config } from '../config.js'
import { query } from '../db/index.js'
import { PRODUCT_COLS, PRODUCT_FROM, loadCombos, seo, toCombo } from '../services/catalog.js'
import { publicStore } from '../services/settings.js'

export const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
// JSON that is safe inside <script type="application/ld+json">: no "</script>", no HTML comment openers, no line separators
export const jsonLd = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

const base = () => config.storefrontUrl
const abs = (u) => (!u ? null : /^https?:\/\//i.test(u) ? u : `${base()}${u.startsWith('/') ? '' : '/'}${u}`)
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t }
const money = (paise) => (Number(paise) / 100).toFixed(2)

// Pages that are private or per-person: rendered normally, never indexed.
const PRIVATE = /^\/(cart|checkout|wishlist|login|register|forgot-password|reset-password|track|unsubscribe|account(\/.*)?|order\/[^/]+(\/invoice)?)\/?$/
const PAGE_TITLES = {
  '/cart': 'Your cart', '/checkout': 'Checkout', '/wishlist': 'Wishlist', '/login': 'Sign in', '/register': 'Create an account',
  '/forgot-password': 'Forgot password', '/reset-password': 'Reset password', '/track': 'Track your order', '/unsubscribe': 'Unsubscribe',
}

async function storeInfo() {
  const row = (await query(`select value from settings where key = 'store'`)).rows[0]
  const s = publicStore(row?.value)
  return { ...s, name: s.name || "Videm's Gallery" }
}

function furnitureStore(store) {
  const a = store.address || {}
  const street = [a.line1, a.line2].filter(Boolean).join(', ')
  const address = street || a.city || a.pincode
    ? { '@type': 'PostalAddress', ...(street ? { streetAddress: street } : {}), ...(a.city ? { addressLocality: a.city } : {}), ...(a.state ? { addressRegion: a.state } : {}), ...(a.pincode ? { postalCode: a.pincode } : {}), addressCountry: 'IN' }
    : null
  const sameAs = Object.values(store.social || {}).filter(Boolean)
  return {
    '@context': 'https://schema.org', '@type': 'FurnitureStore', name: store.name, url: `${base()}/`,
    ...(store.tagline ? { description: store.tagline } : {}),
    ...(store.phone ? { telephone: `+91${store.phone}` } : {}),
    ...(store.email ? { email: store.email } : {}),
    ...(address ? { address } : {}),
    ...(store.mapUrl ? { hasMap: store.mapUrl } : {}),
    ...(sameAs.length ? { sameAs } : {}),
  }
}

const crumbs = (items) => ({
  '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: `${base()}${it.path}` })),
})

const AVAILABILITY = { in: 'https://schema.org/InStock', low: 'https://schema.org/InStock', out: 'https://schema.org/OutOfStock' }

async function productMeta(slug, store) {
  const r = (await query(`select ${PRODUCT_COLS}, p.updated_at ${PRODUCT_FROM} where p.slug = $1 and p.status = 'active' and c.is_active`, [slug])).rows[0]
  if (!r) return null
  const s = seo(r, r.name, r.description)
  const path = `/product/${r.slug}`
  const images = (r.images || []).map(abs).filter(Boolean)
  const product = {
    '@context': 'https://schema.org', '@type': 'Product', name: r.name,
    ...(r.description ? { description: clip(r.description, 5000) } : {}),
    ...(images.length ? { image: images } : {}),
    sku: r.sku,
    ...(r.category_name ? { category: r.category_name } : {}),
    brand: { '@type': 'Brand', name: store.name },
    offers: {
      '@type': 'Offer', url: `${base()}${path}`, priceCurrency: 'INR', price: money(r.price_paise),
      availability: AVAILABILITY[r.stock] || AVAILABILITY.in, itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: store.name },
    },
    ...(Number(r.rating_count) > 0 && Number(r.rating_avg) > 0
      ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: Number(r.rating_avg), reviewCount: Number(r.rating_count), bestRating: 5, worstRating: 1 } }
      : {}),
  }
  return {
    title: `${s.title} | ${store.name}`, description: s.description, path, type: 'product', image: images[0] || null,
    price: money(r.price_paise),
    ld: [product, crumbs([{ name: 'Home', path: '/' }, { name: r.category_name, path: `/shop?cat=${encodeURIComponent(r.category_slug)}` }, { name: r.name, path }])],
  }
}

async function comboMeta(slug, store) {
  const [c] = await loadCombos(query, { slug })
  if (!c) return null
  const combo = toCombo(c)
  const path = `/combo/${combo.slug}`
  const image = abs(combo.image) || abs(combo.products.find((p) => p.image)?.image)
  const product = {
    '@context': 'https://schema.org', '@type': 'Product', name: combo.name,
    ...(combo.blurb ? { description: clip(combo.blurb, 5000) } : {}),
    ...(image ? { image: [image] } : {}),
    brand: { '@type': 'Brand', name: store.name },
    offers: {
      '@type': 'Offer', url: `${base()}${path}`, priceCurrency: 'INR', price: combo.basePrice.toFixed(2),
      availability: combo.available ? AVAILABILITY.in : AVAILABILITY.out, itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: store.name },
    },
  }
  return {
    title: `${combo.seo.title} | ${store.name}`, description: combo.seo.description, path, type: 'product', image, price: combo.basePrice.toFixed(2),
    ld: [product, crumbs([{ name: 'Home', path: '/' }, { name: combo.name, path }])],
  }
}

async function shopMeta(cat, store, defaults) {
  if (cat) {
    const c = (await query(`select slug, name, description, image_url, meta_title, meta_description from categories where slug = $1 and is_active`, [cat])).rows[0]
    if (c) {
      const s = seo(c, c.name, c.description)
      const path = `/shop?cat=${encodeURIComponent(c.slug)}`
      return {
        title: `${s.title} | ${store.name}`, description: s.description || defaults.description, path, image: abs(c.image_url),
        ld: [crumbs([{ name: 'Home', path: '/' }, { name: 'Shop', path: '/shop' }, { name: c.name, path }])],
      }
    }
  }
  return { title: `Shop all furniture | ${store.name}`, description: defaults.description, path: '/shop', ld: [] }
}

/**
 * Head data for a storefront URL. `defaults` = { title, description } taken from the built index.html.
 * Returns { status, title, description, canonical, robots, type, image, price, ld: [] }.
 */
export async function metaFor(pathname, search, defaults) {
  const store = await storeInfo()
  const notFound = { status: 404, title: `Page not found | ${store.name}`, description: defaults.description, canonical: null, robots: 'noindex', ld: [], siteName: store.name }
  let m = null
  let p
  if (pathname === '/' || pathname === '') {
    m = { title: store.tagline ? `${store.name} | ${clip(store.tagline, 70)}` : defaults.title || store.name, description: store.tagline ? clip(store.tagline, 300) : defaults.description, path: '/', ld: [furnitureStore(store)] }
  } else if (pathname === '/shop' || pathname === '/shop/') {
    m = await shopMeta(new URLSearchParams(search).get('cat'), store, defaults)
  } else if ((p = /^\/product\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(pathname))) {
    m = await productMeta(p[1], store)
    if (!m) return notFound
  } else if ((p = /^\/combo\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(pathname))) {
    m = await comboMeta(p[1], store)
    if (!m) return notFound
  } else if (/^\/(product|combo)\//.test(pathname)) {
    return notFound // malformed slug
  } else if (PRIVATE.test(pathname)) {
    const key = pathname.replace(/\/$/, '')
    const label = PAGE_TITLES[key] || (key.startsWith('/account') ? 'Your account' : key.startsWith('/order/') ? 'Your order' : null)
    return { status: 200, title: label ? `${label} | ${store.name}` : defaults.title, description: defaults.description, canonical: null, robots: 'noindex', ld: [], siteName: store.name }
  } else {
    // a page this server does not know (the storefront may have added it): default head, normal status
    return { status: 200, title: defaults.title || store.name, description: defaults.description, canonical: null, robots: null, ld: [], siteName: store.name }
  }
  return { status: 200, robots: null, type: 'website', ...m, description: m.description || defaults.description, canonical: `${base()}${m.path}`, siteName: store.name }
}

/** Renders the head tags for a meta object (all values escaped). */
export function headTags(m, siteName = m.siteName) {
  const t = [`<title>${escHtml(m.title)}</title>`]
  if (m.description) t.push(`<meta name="description" content="${escHtml(clip(m.description, 300))}">`)
  if (m.robots) t.push(`<meta name="robots" content="${escHtml(m.robots)}">`)
  if (m.canonical) t.push(`<link rel="canonical" href="${escHtml(m.canonical)}">`)
  if (m.status === 200 && !m.robots) {
    t.push(`<meta property="og:site_name" content="${escHtml(siteName)}">`, `<meta property="og:locale" content="en_IN">`)
    t.push(`<meta property="og:type" content="${m.type === 'product' ? 'product' : 'website'}">`)
    t.push(`<meta property="og:title" content="${escHtml(m.title)}">`)
    if (m.description) t.push(`<meta property="og:description" content="${escHtml(clip(m.description, 300))}">`)
    if (m.canonical) t.push(`<meta property="og:url" content="${escHtml(m.canonical)}">`)
    if (m.image) t.push(`<meta property="og:image" content="${escHtml(m.image)}">`)
    if (m.price) t.push(`<meta property="product:price:amount" content="${escHtml(m.price)}">`, `<meta property="product:price:currency" content="INR">`)
    t.push(`<meta name="twitter:card" content="${m.image ? 'summary_large_image' : 'summary'}">`)
    t.push(`<meta name="twitter:title" content="${escHtml(m.title)}">`)
    if (m.description) t.push(`<meta name="twitter:description" content="${escHtml(clip(m.description, 200))}">`)
    if (m.image) t.push(`<meta name="twitter:image" content="${escHtml(m.image)}">`)
  }
  for (const o of m.ld || []) t.push(`<script type="application/ld+json">${jsonLd(o)}</script>`)
  return t.join('\n    ')
}

// ---------- sitemap.xml / robots.txt ----------
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null)

export async function sitemapXml() {
  const [products, combos, cats] = await Promise.all([
    query(`select p.slug, p.updated_at from products p join categories c on c.id = p.category_id where p.status = 'active' and c.is_active order by p.slug`),
    query(`select slug, updated_at from combos where status = 'active' order by slug`),
    query(`select c.slug, greatest(c.updated_at, max(p.updated_at)) as updated_at from categories c left join products p on p.category_id = c.id and p.status = 'active'
            where c.is_active group by c.slug, c.updated_at order by c.slug`),
  ])
  const newest = [...products.rows, ...combos.rows].reduce((m, r) => (r.updated_at && (!m || new Date(r.updated_at) > m) ? new Date(r.updated_at) : m), null)
  const urls = [
    { loc: '/', lastmod: day(newest) },
    { loc: '/shop', lastmod: day(newest) },
    ...cats.rows.map((c) => ({ loc: `/shop?cat=${encodeURIComponent(c.slug)}`, lastmod: day(c.updated_at) })),
    ...products.rows.map((p) => ({ loc: `/product/${p.slug}`, lastmod: day(p.updated_at) })),
    ...combos.rows.map((c) => ({ loc: `/combo/${c.slug}`, lastmod: day(c.updated_at) })),
  ]
  const body = urls.map((u) => `  <url><loc>${xml(base() + u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

export function robotsTxt() {
  const disallow = ['/account', '/checkout', '/cart', '/admin', '/api', '/order/', '/track', '/login', '/register', '/forgot-password', '/reset-password', '/wishlist', '/unsubscribe']
  return ['User-agent: *', 'Allow: /', ...disallow.map((d) => `Disallow: ${d}`), '', `Sitemap: ${base()}/sitemap.xml`, ''].join('\n')
}
