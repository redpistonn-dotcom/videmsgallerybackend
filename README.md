# Videm's Gallery - Backend (API + PostgreSQL)

Node.js (ESM) + Express 5 + PostgreSQL. Serves the customer storefront (`../frontend`) and the admin dashboard (`../admin`, built separately).
Prices, stock, coupons, delivery and order totals are always recalculated on the server; the browser is never trusted.

* Interactive-friendly API reference: [`docs/openapi.yaml`](docs/openapi.yaml) (OpenAPI 3.0, every endpoint, request/response schemas, error shape).
* Database: versioned SQL migrations in [`db/`](db/) (`001` schema, `002` sample data, `003`-`007` hardening, indexes, read-model views, Supabase lock-down, comments, `008`-`009` customer accounts). Full guide with ERD, naming standard, index catalogue, retention and restore: [`docs/DATABASE.md`](docs/DATABASE.md). Money is stored in **paise**; the public JSON uses **rupees**.

## Quick start (no Supabase needed: embedded Postgres)
```bash
cd backend
npm install
npm run dev:local          # API on http://localhost:4000, data in .data/pglite (schema + sample catalogue loaded on first start)
```
Create an admin login for the local database (no default password exists anywhere):
```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-passphrase-12+' ADMIN_NAME='Owner' npm run admin:create -- --pglite
```
(stop the API first: the embedded database is a single-process store). Then `POST /api/admin/auth/login`.

Other commands: `npm run db:gen-seed` (regenerates `db/002_seed.sql` from `db/seed-data/catalog.sample.js`, the demo catalogue formerly hard-coded in the storefront), `npm test` (136 tests, in-memory PGlite, never touches real services), `npm run db:check` (applies every migration twice, ~230 constraint/trigger/view checks, upgrade test, then the linter), `npm run db:lint` (schema linter), `npm run db:perf` (throw-away large-dataset timings, in memory), `node scripts/smoke.mjs` (HTTP walkthrough against a running API; see the header of the file).

Reset the local database: stop the API and delete `backend/.data/`.

## Run against Supabase
1. Supabase -> Project Settings -> Database -> Connection string -> **Session pooler**. Put it in `backend/.env` as `DATABASE_URL` (the password only ever lives in `.env`, which is gitignored; never in code, logs, chat or the frontend/admin apps).
2. `npm run db:migrate` (tables, constraints, indexes, triggers, views, RLS; each file runs once, in order, in its own transaction) and optionally `npm run db:seed` (19 sample products, 5 combos, 3 coupons, 2 zones; skip for a clean production DB).
3. Create the first admin: `ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run admin:create`.
4. `npm start` (or `npm run dev` with auto-reload). With `DATABASE_URL` set and no `DB_DRIVER`, the `pg` driver (TLS on) is used.

Every table has Row Level Security enabled with no policies, so Supabase's public anon key can read nothing; only this backend (direct Postgres connection) can.

## Environment variables
Validated at boot with zod (`src/config.js`); invalid values stop the process and only variable *names* are reported.

| Variable | Default | Purpose |
|---|---|---|
| `DB_DRIVER` | `pg` if `DATABASE_URL` set, else `pglite` | `pg` (Supabase/Postgres) or `pglite` (embedded) |
| `DATABASE_URL` | - | Postgres connection string (secret) |
| `DATABASE_SSL` | on | `disable` only for a local non-Supabase Postgres |
| `DB_POOL_MAX` | 10 | pg pool size |
| `PGLITE_DIR` | `.data/pglite` | PGlite data dir (`memory` = throw-away) |
| `PORT` / `NODE_ENV` | 4000 / development | |
| `JWT_SECRET` | random per boot in dev | **Production refuses to start** unless 48+ chars and not a placeholder (`change-me`, `secret`, `password`, `example`) |
| `JWT_EXPIRES_IN` / `BCRYPT_COST` | 15m / 12 | admin access-token lifetime / password hash cost |
| `CORS_ORIGINS` | `http://localhost:5173,http://localhost:5174` | allow-list, comma separated |
| `ADMIN_ORIGINS` | `http://localhost:5174` in development; `STOREFRONT_URL` in production | allowed browser origins for admin refresh/logout cookies |
| `TRUST_PROXY` | false | set to `1` behind a reverse proxy so rate limits see real IPs |
| `IP_HASH_SALT` | derived from `JWT_SECRET` | salt for hashed IPs in analytics |
| `PUBLIC_BASE_URL` | - | absolute URL prefix for locally stored uploads |
| `LOGIN_RATE_MAX` / `ORDER_RATE_MAX` / `ANALYTICS_RATE_MAX` / `GENERAL_RATE_MAX` | 10 per 15 min / 20 per h / 120 per min / 600 per min | per-IP limits |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET` | - / - / `product-images` | image uploads go to Supabase Storage when both URL+key are set, else `uploads/` (served at `/uploads`) |
| `UPLOAD_MAX_MB` | 15 | per uploaded image |
| `CUSTOMER_JWT_SECRET`, `OTP_HASH_SECRET` | derived from `JWT_SECRET` | optional independent secrets for customer access tokens / OTP code hashing (48+ chars in production, `CUSTOMER_JWT_SECRET` must differ from `JWT_SECRET`) |
| `CUSTOMER_ACCESS_TTL_MINUTES` / `CUSTOMER_REFRESH_TTL_DAYS` / `ADMIN_REFRESH_TTL_DAYS` | 15 / 7 / 7 | customer access / customer refresh / admin refresh lifetimes |
| `CUSTOMER_LOCK_MAX_FAILS` / `CUSTOMER_LOCK_MINUTES` | 5 / 15 | password lockout |
| `GOOGLE_CLIENT_ID` | - | optional customer and existing-admin Google Identity Services client ID; credential signatures/audience are verified by the API |
| `OTP_TTL_SECONDS` / `OTP_RESEND_SECONDS` / `OTP_MAX_ATTEMPTS` / `OTP_MAX_PER_HOUR` | 300 / 60 / 5 / 5 | OTP lifetime, resend gap, wrong guesses per code, codes per number per hour |
| `RESET_TTL_MINUTES` / `STOREFRONT_URL` | 30 / first `CORS_ORIGINS` | reset-link lifetime / public shop origin (reset links, canonical URLs, sitemap, payment return). **Required in production** |
| `COOKIE_SECURE` | on in production | `Secure` flag of the customer and admin refresh cookies outside production |
| `STOREFRONT_DIST` / `ADMIN_DIST` | `../frontend/dist` / `../admin/dist` when they exist | built apps served at `/` and `/admin` (`off` disables) |
| `CUSTOMER_AUTH_RATE_MAX` / `OTP_RATE_MAX` | 30 per 15 min / 20 per h | per-IP limits for customer auth and OTP / reset requests |
| `JUSPAY_BASE_URL` | `https://sandbox.juspay.in` | `https://api.juspay.in` = live (https only) |
| `JUSPAY_MERCHANT_ID`, `JUSPAY_API_KEY` (secret), `JUSPAY_PAYMENT_PAGE_CLIENT_ID`, `JUSPAY_WEBHOOK_USERNAME`, `JUSPAY_WEBHOOK_PASSWORD` (secret) | - | all five needed for real Juspay; otherwise the Juspay-specific endpoint answers `501 NOT_CONFIGURED` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (secret), `TWILIO_WHATSAPP_FROM`, `TWILIO_WEBHOOK_URL` | - | absent = WhatsApp notifications stay `queued`, OTP answers 501 |
| `TWILIO_OTP_CONTENT_SID`, `TWILIO_ORDER_CONTENT_SID` | - | approved Content Templates (`HX...`); absent = free-form text (sandbox / 24 h window only) |
| `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` (secret), `MAIL_FROM`, `MAIL_REPLY_TO`, `ORDER_ALERT_EMAIL` | - | e-mail is on when `SMTP_HOST` + `MAIL_FROM` are set |

See `.env.example`.

## How things work
* **Combo price** = `base + sum((chosen - default) x slot qty)`, only eligible, in-stock options.
* **Cart quote** (`POST /api/cart/quote`) is the single source of truth: lines, coupon (window, minimum, max discount, usage limits, first-order, `rules` JSON), delivery, total, stock problems.
* **Delivery**: free at or above the zone's threshold (INR 25,000), else the zone charge (INR 1,500); outside the radius the charge is `null` = "to be confirmed" and is *not* in the total. Zone precedence: pincode mapped to a zone > client `zone` (`in`/`out`) > unmapped pincode = outside > default within. Turn on `settings.delivery.strictPincode` (via `PUT /api/admin/settings`) once the client's pincode list is loaded, so the client's `zone` is no longer trusted.
* **Orders** (`POST /api/orders`): one DB transaction. It re-quotes on the server, locks `inventory` rows `FOR UPDATE` (in id order), refuses insufficient stock, reserves stock (`qty_reserved`) with movement rows, upserts the customer by phone, writes order + items (combo config snapshot) + status history + coupon redemption, allocates `VG-YYYYMMDD-XXXX` (retry on collision) and marks the visitor's cart converted. Orders start `pending_payment`.
* **Stock ledger**: `reserve`/`release` move `qty_reserved`; `sale`/`return`/`restock`/`adjustment`/`import` move `qty_on_hand`. Confirming an order converts reserved to sold; cancelling releases (unpaid) or returns (after confirmation).
* **Status transitions**: `pending_payment -> confirmed|cancelled`, `confirmed -> processing|cancelled`, `processing -> packed|cancelled`, `packed -> out_for_delivery|cancelled`, `out_for_delivery -> delivered|cancelled`, `delivered -> refunded`. Anything else is `409 INVALID_TRANSITION`. Status changes queue WhatsApp rows in `notifications`.
* **Payments**: Juspay HyperCheckout, see "Payments (Juspay)" below.
* **WhatsApp**: `services/whatsapp.js` always writes `notifications` rows; sends through the Twilio REST API (`fetch`) only when `TWILIO_*` are set; stores provider sid/status/error. `POST /api/webhooks/twilio/status` verifies `X-Twilio-Signature`.
* **Analytics** are first-party: sessions + events + carts. No PII: IPs only as salted SHA-256, user agents reduced to mobile/tablet/desktop, query strings stripped from paths/referrers, PII-like prop keys rejected.
* **Admin** (`/api/admin/*`, Bearer JWT, roles `owner`/`admin`/`staff`): access JWTs last 15 minutes and are tied to a refresh-session family. A rotating, hashed refresh token stays in the HttpOnly `vg_admin_rt` cookie for 7 days; refresh and logout require `X-VG-Client: admin` plus an allowed `Origin` when present. Replay revokes the family, and logout/password change revoke its access tokens immediately. Staff read everything, update orders, adjust stock; admins/owners write the catalogue, coupons, delivery, settings and import. Every write is recorded in `audit_log` inside the same transaction. Login: generic error for every failure, 5 failures lock the account for 15 minutes.
* **Bulk import** (`/api/admin/import/...`): CSV -> `validate` (set-based; per-row errors with row/field/message, first 200 returned) -> `apply` (all valid rows in ONE transaction using batched `unnest()` statements; any failure rolls everything back and the batch is marked `failed`). Kinds: `products` (upsert by SKU; `image_urls` pipe-separated), `stock`, `prices`. Template: `GET /api/admin/import/template.csv`. 5,000 rows validate in ~0.1 s and apply in ~0.4 s on PGlite.

## Customer accounts (login, wishlist, addresses, order history)
Guest checkout is unchanged and needs no login. Customers may additionally register; the identity model is separate from `admin_users` (tables `customer_identities`, `customer_sessions`, `customer_otp_challenges`, `customer_password_resets`, `customer_addresses`, `wishlist_items`, `customer_security_events`; see `docs/DATABASE.md` section 15).
* **Login methods**: e-mail + password (`POST /api/auth/register`, `/login`), Google (`/auth/google`), and mobile OTP over WhatsApp (`/auth/otp/request` + `/verify`: signs in, or signs up when the number is new). Google ID tokens are verified server-side against `GOOGLE_CLIENT_ID`; first-time Google accounts must provide a delivery phone number. A verified Google e-mail links to the matching password account without removing password login or password recovery. `register` always answers 202 (no account enumeration); then call `login`.
* **Tokens**: access JWT (15 min, own secret + audience `videm-customer`, ends the moment the login is revoked; JSON body) + opaque refresh token (7 days, single use, stored hashed) in the HttpOnly cookie `vg_rt` (`SameSite=Strict; Path=/api/auth`, `Secure` in production). `/auth/refresh` and `/auth/logout` read the cookie and require the header `X-VG-Client: web` plus an allowed `Origin` when the browser sends one (else `403 CSRF_REJECTED`). `/auth/refresh` rotates; replaying a used refresh token revokes the whole login. `/auth/logout` revokes (`all: true` = every device). A customer token never works on `/api/admin/*`, an admin token never on `/api/me/*`.
* **Brute force**: 5 wrong passwords lock the account for 15 min (generic 401 for every failure); OTP: 5-minute codes, 5 guesses per code, 1 code per number per minute, 5 per number per hour, per-IP limits on every auth endpoint. Codes and tokens are never logged or returned; only hashes are stored.
* **Providers**: Google sign-in is enabled by setting `GOOGLE_CLIENT_ID`. In Google Cloud, add the storefront origin (local Vite: `http://localhost:5173`) to **Authorized JavaScript origins**; the popup-based Identity Services flow needs no redirect URI. The admin app origin is `http://localhost:5174`, but authorizing it alone does not enable admin Google login. OTP uses WhatsApp/Twilio (`501 NOT_CONFIGURED` until `TWILIO_*` are set); password reset is e-mailed over SMTP (`501 NOT_CONFIGURED` until `SMTP_HOST` + `MAIL_FROM` are set). Mail senders sit behind `src/services/senders.js`; tests inject fakes with `setSenders()`.
* **Account data**: `/api/me` (profile, consent), `/me/addresses` (labelled, one default, max 10), `/me/wishlist` (+ `PUT`/`DELETE` per product and `POST /me/wishlist/merge` for the browser's local list), `/me/orders`, `/me/cart`.
* **Orders**: `POST /api/orders` with a customer Bearer token links the order to the account and fills contact + address from the profile / default saved address; coupons with first-order or per-customer limits are checked on the account and the phone.
* **Guest orders -> account**: `POST /api/me/orders/claim` moves guest orders of a **verified** phone (or e-mail) to the account. A phone typed at registration is never enough.
* **Admin**: `GET /api/admin/customers` (search, paging, order count, lifetime value), `GET /api/admin/customers/:id`, `PATCH` to deactivate / reactivate (audit-logged, revokes sessions). Erasure: `select fn_anonymise_customer('<id>')` (see DATABASE.md).

### Storefront integration contract (what replaces localStorage)

All bodies are JSON, money is rupees, errors are `{ "error": { "code", "message", "details?" } }`. Send `Authorization: Bearer <accessToken>` on every `/api/me/*` call and, when signed in, on `/cart/quote`, `/coupons/validate`, `/cart/sync` and `POST /orders`.
A present-but-invalid token is a **401** (`TOKEN_EXPIRED` = refresh and retry, anything else = sign in again), never a silent guest.

| Browser state today | Replace with | Request -> response |
|---|---|---|
| (no accounts) | register, then login | `POST /api/auth/register { name, email, phone, password, whatsappOptIn?, marketingOptIn? }` -> `202 { ok, message }` (always); `POST /api/auth/login { email, password }` -> `200 { accessToken, tokenType: "Bearer", expiresIn: 900, customer: { id, name, email, phone, status, login, consent } }` + cookie `vg_rt` |
| (no accounts) | phone login | `POST /api/auth/otp/request { phone }` -> `202 { ok, expiresInSeconds, resendAfterSeconds }`; `POST /api/auth/otp/verify { phone, code, name? }` -> same body as login plus `isNewAccount` |
| token upkeep | refresh before expiry or on `TOKEN_EXPIRED` | `POST /api/auth/refresh {}` with `X-VG-Client: web` (cookie sent by the browser) -> `{ accessToken, tokenType, expiresIn }` + rotated cookie; `POST /api/auth/logout {}` (`{ all: true }` + Bearer = every device) clears the cookie |
| `videm-wishlist` (array of product ids) | server list; after the first login send the local array once, then clear it | `GET /api/me/wishlist` -> `{ items: [{ productId, addedAt, product }], ids: [uuid], count, savedCount }`; `PUT /api/me/wishlist/:productId` / `DELETE ...` -> `{ productId, wishlisted, count }`; `POST /api/me/wishlist/merge { productIds: [uuid] }` -> `{ added, alreadySaved, ignored, overLimit, items, ids, count }`. Signed-out visitors keep using localStorage |
| `videm-cart` (+ `videm-coupon`) | keep the lines in the browser as `{ type, productId | comboSlug, finish?, picks?, qty }`; price them with `POST /api/cart/quote { items, couponCode?, pincode?, zone? }`; when signed in also `PUT /api/cart/sync { visitorId, items }`; on another device `GET /api/me/cart` -> `{ items, itemCount, subtotal, updatedAt }` and merge | |
| `videm-checkout` (draft) + typed address | `GET /api/me/addresses` -> `{ items: [{ id, label, name, phone, line1, line2, landmark, city, state, pincode, isDefault }] }`; `POST` (same fields, `isDefault?`) -> 201 address; `PATCH /:id`; `DELETE /:id` -> 204. Guests keep the localStorage draft | |
| `videm-orders` (demo orders) | `POST /api/orders`: **guest** `{ customer: { name, phone, email? }, address: { line1, line2?, landmark?, city, state, pincode }, zone?, notes?, items, couponCode?, visitorId?, whatsappOptIn? }`; **signed in** the same body with `customer` / `address` omitted (uses the profile and the default address) or `addressId`. -> `201 { orderNo, status, paymentStatus, placedAt, totals, items }`. Then `GET /api/me/orders?page&limit&status` -> `{ items: [{ orderNo, status, paymentStatus, placedAt, total, itemCount, items: [{ name, qty, type }] }], page, limit, total, totalPages }` and `GET /api/me/orders/:orderNo` (same shape as `GET /api/orders/:orderNo?phone=`) | |
| (no equivalent) | attach earlier guest orders | `POST /api/auth/otp/request { phone, purpose: "verify_phone" }` + `/otp/verify { phone, code, purpose: "verify_phone" }` (Bearer) -> `{ verified, phone }`, then `POST /api/me/orders/claim { orderNo? }` -> `{ claimed, orderNos }` (`403 VERIFICATION_REQUIRED` before verification) |
| hard-coded `delivery`, SEO | `GET /api/settings/public`; `seo: { title, description }` on product detail, `/categories`, `/combos`; `GET /api/products?tag=New` for home rails; `GET /api/products?ids=<uuid>,<uuid>` (max 60) lists a guest's locally saved products | |

Keep the access token in memory only; the refresh token never reaches JavaScript (HttpOnly cookie). Use `credentials: 'same-origin'` (`'include'` when the API is on another origin listed in `CORS_ORIGINS`). Never put a token in a URL or log. On logout clear the local cart / checkout draft on shared devices.

## Phase 3 platform (images, payments, e-mail, WhatsApp templates, serving)

### Product images
`POST /api/admin/products/:id/images` (multipart, up to 10 files in `images`; the old single `file` field still works; optional `alt`, `primary=true`).
Each file is sniffed (JPEG/PNG/WebP/GIF), decoded by sharp (max 50 megapixels, `UPLOAD_MAX_MB` per file), auto-rotated from EXIF,
stripped of all metadata (EXIF/GPS) and re-encoded to WebP quality 80 at widths 480 / 960 / 1600 (never wider than the original).
Response: admin product detail + `uploaded: [{ file, imageId }]`, `rejected: [{ file, code, reason }]` (400 when none was saved).
Public product JSON keeps `images: string[]` and adds `media: [{ url, alt, width, height, srcset }]`. Deleting an image deletes all its files.

ZIP import: `POST /api/admin/import/images?dryRun=true|false` (default: dry run), multipart field `archive`. Names `<SKU>.jpg`
(position 1 = primary), `<SKU>-2.png`, `<SKU>_3.webp`, any folder; images are appended (max 20 per product). Limits: 500 entries,
15 MB per image, 500 MB uncompressed; a `..` or absolute name refuses the whole archive (`UNSAFE_ARCHIVE`); entries are read into
memory one at a time, never extracted to disk. Behind nginx set `client_max_body_size 520m;` and `proxy_read_timeout 300s;`.

### Payments (Juspay)
`PAYMENT_MODE=auto` (default) uses a clearly labelled, no-charge simulator in development when Juspay credentials are incomplete,
and Juspay in production. Set `PAYMENT_MODE=mock` to force the simulator locally; the backend refuses to start with that setting in
production. Set `PAYMENT_MODE=juspay` to require the real provider. The simulator offers success/failure outcomes to exercise checkout;
successful test payments follow the normal order/inventory flow and are stored with provider `mock`. They do not contact a bank or move money.

Flow: `POST /api/payments/juspay/session { orderNo, phone }` -> `{ paymentUrl }` (redirect the shopper there) -> Juspay sends the shopper to
`GET /api/payments/juspay/return?order_id=...` -> the server calls the **Order Status API**, records the transaction and redirects to
`STOREFRONT_URL/order/<orderNo>?payment=success|failed|pending`. `POST /api/payments/juspay/webhook` (HTTP Basic auth =
`JUSPAY_WEBHOOK_USERNAME` / `JUSPAY_WEBHOOK_PASSWORD`) also re-fetches the status; the body only names the order. An order is confirmed only
for `CHARGED` with amount == order total and currency INR; replays and duplicate events change nothing (one `payments` row per Juspay
`txn_id`). A mismatched amount leaves the order unpaid (`payments.status = pending`, logged) for the shop to resolve.
API calls: `Authorization: Basic base64(API_KEY + ":")`, `x-merchantid`, `x-routing-id` (we send the order id; the docs suggest the
customer id for signed-in shoppers - **verify against docs**). Session body: `order_id`, `amount` ("1234.00"), `currency` INR,
`customer_id` ("" for guests), `customer_phone`, `customer_email?`, `payment_page_client_id`, `action` "paymentPage",
`return_url` (no query string), `description`. Never stored or forwarded: `sdk_payload` / client auth tokens, card data, raw bodies.
Docs used:
- https://juspay.io/in/docs/hyper-checkout/iframe-web/base-sdk-integration/session
- https://juspay.io/in/docs/hyper-checkout/iframe-web/base-sdk-integration/order-status-api
- https://juspay.io/in/docs/hyper-checkout/web/resources/transaction-status
- https://juspay.io/in/docs/hyper-checkout/web/base-sdk-integration/handle-payment-response
- https://juspay.io/in/docs/resources/docs/common-resources/webhooks
- https://docs.juspay.io/resources/docs/common-resources/webhook-events-and-sample-payloads

Juspay dashboard: webhook URL `https://<shop>/api/payments/juspay/webhook` with the Basic-auth pair; return URL
`https://<shop>/api/payments/juspay/return`. Not yet tried against the real sandbox (no credentials): do one sandbox payment before going live.

### E-mail (SMTP)
`services/mailer.js` (nodemailer). On when `SMTP_HOST` + `MAIL_FROM` are set (+ `SMTP_USER` / `SMTP_PASS` when the server needs a login;
Gmail: app password on port 587). Sends the password-reset link (branded, button, expiry), "order received" to the customer (when an
e-mail was given) and a new-order alert to `ORDER_ALERT_EMAIL`, after the order has committed and without delaying it. Every message is
a `notifications` row (`channel = email`, no address stored; a failure keeps the SMTP error code only).

### WhatsApp Content Templates (Twilio Console > Messaging > Content Template Builder, then submit for WhatsApp approval)
- `TWILIO_OTP_CONTENT_SID`: type **Authentication** (WhatsApp category Authentication), "Copy code" button, code expiry 5 minutes.
  Meta's fixed text: "{{1}} is your verification code. For your security, do not share this code." Variable 1 = the 6-digit code.
- `TWILIO_ORDER_CONTENT_SID`: type **Text**, category **Utility**:
  "Hello {{1}}, your Videm's Gallery order {{2}} {{3}}. Reply to this message if you have any questions."
  Samples: {{1}} Asha, {{2}} VG-20261205-AB12, {{3}} is confirmed (total ₹12,500). We will message you when it is out for delivery
  {{3}} is the status text from `templateVariables()` in `services/whatsapp.js` (confirmed / out for delivery / delivered / cancelled).
Without the SIDs the same texts go out free-form, which WhatsApp only delivers in the Twilio sandbox or inside a 24 h customer session.

### Integrations status
`GET /api/admin/integrations/status` -> `{ payments: { provider, configured, mode }, whatsapp: { configured, otpTemplate, orderTemplate }, email: { configured, from }, storage: { driver }, publicBaseUrl }` (booleans and public values only).

### Production serving, SEO, security headers
With `STOREFRONT_DIST` / `ADMIN_DIST` (defaults `../frontend/dist`, `../admin/dist` when built) this process serves the storefront at `/`
(SPA fallback; per-route `<title>`, description, canonical, Open Graph / Twitter, JSON-LD Product / BreadcrumbList / FurnitureStore;
unknown product or combo = 404; private pages noindex; heads cached 60 s) and the admin at `/admin` (noindex). `/sitemap.xml` and
`/robots.txt` are generated. Hashed `assets/*` are cached 1 year, other files 1 hour, HTML `no-cache`. CSP, HSTS, Referrer-Policy and
frame denial are set by helmet in `src/app.js`. Deployment guide: `../docs/DEPLOYMENT.md`.

### Real-Postgres oversell check
`DATABASE_URL=postgres://user:pass@localhost:5432/postgres npm run db:oversell` creates a throw-away database on a **local** server
(any other host is refused), applies every migration, sets one product's stock to 1, fires 25 concurrent orders through the app on the
pg driver (pool of 10) and checks: exactly one 201, the rest 409 `INSUFFICIENT_STOCK`, stock never negative, one reserve movement.
Last run (embedded PostgreSQL, 2026-12-05): PASS, 1 x 201 and 24 x 409.

## Project layout
```
src/server.js  app.js  config.js
src/db/index.js            query / tx / close over pg or PGlite (+ migrations for PGlite)
src/middleware/            auth (admin JWT), customerAuth (customer JWT + live session check), rate limits, error handler
src/routes/public/         catalog, cart, orders, integrations (payments, twilio, analytics), auth (customer login / OTP / reset), me (account)
src/routes/admin/          auth, products, catalog (categories, combos), inventory, commerce (coupons, delivery, settings), orders, analytics, import, customers
src/services/              pricing, coupons, delivery, orders, orderStatus, inventory, import, juspay, whatsapp, analytics, storage, audit, catalog, accounts (customer auth), senders (OTP / reset delivery interface)
src/lib/                   errors, validation (zod), money, slug, sql helpers, logger
tests/                     node:test + supertest on in-memory PGlite (one database per test file)
docs/openapi.yaml
```

## Moving the data to another database later
The schema is plain PostgreSQL 15+ (no Supabase-only features besides optional RLS roles that are skipped when absent).
* **Postgres -> Postgres**: `pg_dump --no-owner --no-privileges "$OLD_URL" > dump.sql`, then `psql "$NEW_URL" -f dump.sql`.
* **Fresh database + re-import**: point `DATABASE_URL` at the new database and run `npm run db:migrate` (replays `db/*.sql`), then load products with the CSV import or `npm run db:seed` for the sample data.
* **From the local PGlite database**: run the API with `DB_DRIVER=pglite`, then dump through any Postgres client against the migrated target, or simply re-run the migrations on the target and re-import the catalogue by CSV (orders in a dev database are normally throw-away).
* Keep `backend/.env` out of git and rotate the database password after any hand-over.

## Tables
| Area | Tables |
|---|---|
| Catalogue | `categories` (with parent), `products` (+ full-text `search`, `specs` JSON), `product_images`, `product_variants` (finishes) |
| Stock | `inventory` (on hand / reserved / low-stock threshold), `inventory_movements` (ledger) |
| Combos | `combos`, `combo_slots` (default product + qty), `combo_slot_options` (eligible swaps) |
| Selling | `coupons`, `coupon_redemptions`, `delivery_zones`, `delivery_zone_pincodes` |
| Customer accounts | `customer_identities`, `customer_sessions`, `customer_otp_challenges`, `customer_password_resets`, `customer_addresses`, `wishlist_items`, `customer_security_events`; view `v_customer_account` |
| Orders | `customers`, `orders`, `order_items` (snapshot + combo config), `order_status_history`, `payments`, `notifications` |
| Analytics | `analytics_sessions`, `analytics_events`, `carts`; views `v_daily_sales`, `v_product_funnel`, `v_abandoned_carts` |
| Admin | `admin_users`, `import_batches`, `audit_log`, `settings` |

## Security notes
No secret is hard-coded, printed or logged (request logs carry method, path without query, status, duration only). All SQL is parameterised. Every body/query/param is validated with zod. helmet, CORS allow-list, rate limits on login, orders, analytics and the whole API. Passwords use bcrypt; JWTs are HS256-pinned and revoked on password change or deactivation. Customer accounts: separate secret + audience, refresh rotation with reuse detection, hashed codes / tokens, account lockout, enumeration-safe responses, per-IP and per-number throttles. Uploads are sniffed by magic bytes (JPEG/PNG/WebP/GIF), size-limited, stored under random names.
