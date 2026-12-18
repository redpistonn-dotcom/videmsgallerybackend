// Production serving of the two built single-page apps from this process (one service, one origin):
//   /admin/*            -> admin SPA (ADMIN_DIST, built with base '/admin/'), never indexed
//   everything else     -> storefront SPA (STOREFRONT_DIST) with per-route <head> (seo.js); unknown product / combo -> 404 status
//   /sitemap.xml, /robots.txt are generated from the catalogue.
// /api and /uploads are never touched here. Hashed assets: cached 1 year (immutable); other files 1 hour; HTML: no-cache.
// Rendered heads and the sitemap are kept in memory for 60 s.
import express from 'express'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { logger } from '../lib/logger.js'
import { limiters } from '../middleware/rateLimit.js'
import { headTags, metaFor, robotsTxt, sitemapXml } from './seo.js'

const TTL_MS = 60_000
const HASHED = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/ // Vite output: name-<hash>.ext
const SKIP = /^\/(api|uploads)(\/|$)/
const FILE_LIKE = /\/[^/]+\.[A-Za-z0-9]{1,8}$/

// tiny TTL cache (bounded)
function ttlCache(max = 1000) {
  const m = new Map()
  return {
    get(k) { const e = m.get(k); if (!e || e.exp < Date.now()) { m.delete(k); return undefined } return e.v },
    set(k, v) { if (m.size >= max) m.delete(m.keys().next().value); m.set(k, { v, exp: Date.now() + TTL_MS }) },
  }
}

function staticDir(dir) {
  const serve = express.static(dir, {
    index: false, dotfiles: 'ignore', redirect: false, fallthrough: true,
    setHeaders: (res, file) => {
      const hashed = path.relative(dir, file).split(path.sep)[0] === 'assets' && HASHED.test(path.basename(file)) // Vite puts hashed files in assets/
      res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600')
    },
  })
  // index.html is only ever served through the SPA handlers below (fresh head, no-cache)
  return (req, res, next) => (SKIP.test(req.path) || /(^|\/)index\.html$/.test(req.path) ? next() : serve(req, res, next))
}

const unescapeHtml = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const MANAGED = [
  /<title>[\s\S]*?<\/title>\s*/gi,
  /<meta\b(?=[^>]*\bname=["'](?:description|robots|twitter:[^"']*)["'])[^>]*>\s*/gi,
  /<meta\b(?=[^>]*\bproperty=["'](?:og|product):[^"']*["'])[^>]*>\s*/gi,
  /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>\s*/gi,
  /<script\b(?=[^>]*\btype=["']application\/ld\+json["'])[^>]*>[\s\S]*?<\/script>\s*/gi,
]

// Reads index.html (again whenever the file changes, e.g. after a rebuild) and splits it around the managed head tags.
function template(file) {
  let cache = null
  return () => {
    const st = statSync(file)
    if (cache && cache.mtimeMs === st.mtimeMs) return cache
    const html = readFileSync(file, 'utf8')
    const title = unescapeHtml((/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '').trim()
    const descTag = (/<meta\b(?=[^>]*\bname=["']description["'])[^>]*>/i.exec(html) || [])[0] || ''
    const description = unescapeHtml((/\bcontent=(?:"([^"]*)"|'([^']*)')/i.exec(descTag) || []).slice(1).find((v) => v !== undefined) || '').trim()
    let stripped = html
    for (const re of MANAGED) stripped = stripped.replace(re, '')
    const at = stripped.search(/<\/head>/i)
    cache = { mtimeMs: st.mtimeMs, defaults: { title, description }, head: at < 0 ? stripped : stripped.slice(0, at), tail: at < 0 ? '' : stripped.slice(at), raw: html }
    return cache
  }
}

const sendHtml = (res, status, html, extra = {}) =>
  res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...extra }).send(html)

export function mountWeb(app) {
  const { storefrontDist, adminDist } = config.web
  const sitemapCache = ttlCache(1)

  app.get('/robots.txt', (_req, res) => res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(robotsTxt()))
  app.get('/sitemap.xml', limiters.general, async (_req, res) => {
    let body = sitemapCache.get('x')
    if (!body) { body = await sitemapXml(); sitemapCache.set('x', body) }
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(body)
  })

  if (adminDist) {
    const index = path.join(adminDist, 'index.html')
    if (!existsSync(index)) logger.warn('ADMIN_DIST has no index.html: the admin app is not served')
    else {
      const adminHtml = template(index)
      app.use('/admin', staticDir(adminDist))
      app.use('/admin', limiters.general, (req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || FILE_LIKE.test(req.path)) return next()
        sendHtml(res, 200, adminHtml().raw, { 'X-Robots-Tag': 'noindex, nofollow' })
      })
    }
  }

  if (storefrontDist) {
    const index = path.join(storefrontDist, 'index.html')
    if (!existsSync(index)) { logger.warn('STOREFRONT_DIST has no index.html: the storefront is not served'); return }
    const shopHtml = template(index)
    const heads = ttlCache()
    app.use(staticDir(storefrontDist))
    app.use(async (req, res, next) => {
      const isIndex = req.path === '/index.html'
      if ((req.method !== 'GET' && req.method !== 'HEAD') || SKIP.test(req.path) || (FILE_LIKE.test(req.path) && !isIndex)) return next()
      return limiters.general(req, res, async () => {
        try {
          const t = shopHtml()
          const pathname = isIndex ? '/' : req.path
          const cat = pathname.replace(/\/$/, '') === '/shop' ? new URLSearchParams(req.url.split('?')[1] || '').get('cat') || '' : ''
          const key = `${pathname}|${cat.slice(0, 120)}`
          let m = heads.get(key)
          if (!m) {
            try {
              m = await metaFor(pathname, cat ? `cat=${encodeURIComponent(cat)}` : '', t.defaults)
              heads.set(key, m)
            } catch (e) {
              logger.warn({ code: e?.code }, 'storefront head: falling back to the static index.html')
              return sendHtml(res, 200, t.raw)
            }
          }
          sendHtml(res, m.status, `${t.head}  ${headTags(m)}\n  ${t.tail}`)
        } catch (e) {
          next(e) // e.g. index.html missing during a rebuild
        }
      })
    })
  }
}
