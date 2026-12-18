// First-party analytics ingestion. Privacy: no raw IP (salted SHA-256 only), no user agent stored (reduced to
// mobile/tablet/desktop), no PII fields accepted in props, paths/referrers stripped of query strings.
import crypto from 'node:crypto'
import { config } from '../config.js'
import { query, tx } from '../db/index.js'
import { rupees } from '../lib/money.js'
import { buildQuote } from './pricing.js'

export const hashIp = (ip) => (ip ? crypto.createHash('sha256').update(`${config.ipHashSalt}:${ip}`).digest('hex').slice(0, 32) : null)

export function deviceFromUA(ua = '') {
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) return 'tablet'
  if (/mobi|iphone|ipod|android|blackberry|phone/i.test(ua)) return 'mobile'
  return 'desktop'
}

export const PII_KEYS = /^(phone|mobile|email|name|address|addr|pincode|zip|password|token|otp|card|aadhaar|pan)$/i

const cleanPath = (p) => (p ? String(p).split(/[?#]/)[0].slice(0, 200) : null)
function cleanRef(r) {
  if (!r) return null
  try { const u = new URL(r); return (u.origin + u.pathname).slice(0, 300) } catch { return null }
}

export async function ingestEvents({ visitorId, events, context = {}, ip, ua }) {
  const slugs = (k) => [...new Set(events.map((e) => e[k]).filter(Boolean))]
  const idMap = async (table, slugList) =>
    slugList.length ? new Map((await query(`select slug, id from ${table} where slug = any($1::text[])`, [slugList])).rows.map((r) => [r.slug, r.id])) : new Map()
  const [prod, cat, cmb] = await Promise.all([idMap('products', slugs('productSlug')), idMap('categories', slugs('categorySlug')), idMap('combos', slugs('comboSlug'))])

  return tx(async (q) => {
    let s = (await q(`select id from analytics_sessions where visitor_id = $1 and last_seen_at > now() - interval '30 minutes' order by last_seen_at desc limit 1`, [visitorId])).rows[0]
    if (s) await q(`update analytics_sessions set last_seen_at = now() where id = $1`, [s.id])
    else {
      s = (await q(
        `insert into analytics_sessions (visitor_id, device, referrer, utm_source, utm_medium, utm_campaign, landing_path, ip_hash)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [visitorId, deviceFromUA(ua), cleanRef(context.referrer), context.utmSource || null, context.utmMedium || null, context.utmCampaign || null, cleanPath(context.landingPath || events[0]?.path), hashIp(ip)])).rows[0]
    }
    await q(
      `insert into analytics_events (session_id, visitor_id, event_type, product_id, category_id, combo_id, path, props)
       select $1::uuid, $2, t, p, c, cb, pa, coalesce(pr, '{}')::jsonb
       from unnest($3::text[], $4::uuid[], $5::uuid[], $6::uuid[], $7::text[], $8::text[]) as v(t, p, c, cb, pa, pr)`,
      [s.id, visitorId, events.map((e) => e.type), events.map((e) => prod.get(e.productSlug) || null), events.map((e) => cat.get(e.categorySlug) || null),
        events.map((e) => cmb.get(e.comboSlug) || null), events.map((e) => cleanPath(e.path)), events.map((e) => (e.props ? JSON.stringify(e.props) : null))])
    return { sessionId: s.id, accepted: events.length }
  })
}

// Mirrors the visitor's cart for abandoned-cart analytics (items stored as ids/qty only; subtotal re-priced on the server).
export async function syncCart({ visitorId, items, customerId = null }) {
  if (!items.length) {
    await query(`update carts set items = '[]'::jsonb, item_count = 0, subtotal_paise = 0, customer_id = coalesce($2::uuid, customer_id) where visitor_id = $1 and status = 'active'`, [visitorId, customerId])
    return { itemCount: 0, subtotal: 0 }
  }
  const quote = await buildQuote(query, { items }, {})
  const kept = quote.lines.map((l) => items[l.index])
  const count = kept.reduce((t, i) => t + i.qty, 0)
  await query(
    `insert into carts (visitor_id, items, item_count, subtotal_paise, customer_id) values ($1, $2::jsonb, $3, $4, $5)
     on conflict (visitor_id) where status = 'active' do update set items = excluded.items, item_count = excluded.item_count, subtotal_paise = excluded.subtotal_paise,
       customer_id = coalesce(excluded.customer_id, carts.customer_id)`,
    [visitorId, JSON.stringify(kept), count, quote.subtotalPaise, customerId])
  return { itemCount: count, subtotal: rupees(quote.subtotalPaise) }
}
