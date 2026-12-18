# Requirements traceability (re-verification of the whole product)

Scope: every requirement the client gave **and** every behaviour found in the storefront code (`frontend/src/**`, including everything it keeps only in the browser) is traced to
database tables/columns -> API endpoints -> admin screen -> status -> the automated test that proves it. The check was adversarial: for each storefront behaviour the question was
"can the backend persist it, serve it and let staff manage it?".

Status legend: **Covered** = DB + API + (where the client asked for it) admin are in place and tested. **Partial** = works, but part of the requirement is missing or waits on an external input.
**GAP** = nothing in the backend serves it. "Fixed now" rows list what this task changed. Tests live in `backend/tests/`; `npm test` = 186 tests (phase 3), `npm run db:check` / `db:lint` cover the schema rows.

Two facts that frame everything below:

* The storefront (`frontend/`) now calls this API for the catalogue, combos, delivery, cart quote, orders, customer accounts, wishlist and analytics (see `frontend/README.md`); the old hard-coded catalogue moved to `db/seed-data/catalog.sample.js` and only feeds `npm run db:gen-seed`. Static marketing copy lives in `frontend/src/content/`.
  Section 2 lists exactly which browser-only state each API replaces.
* The admin app has no Customers screen yet (the endpoints exist: `GET/PATCH /api/admin/customers`). That is the next task.

---

## 1. Client requirements

### 1.1 Customer site

| # | Requirement | DB (tables / columns) | API | Admin screen | Status | Automated test |
|---|---|---|---|---|---|---|
| C1 | Homepage content: categories, featured / new / popular, combos | `categories`, `products.tag`, `products.rating_count`, `combos` | `GET /categories`, `GET /products?tag=&sort=&sale=`, `GET /combos` | Categories, Products (tag), Combos | **Partial** (tag filter added now; "popular" sort rides on `rating_count`, see G9) | `pricing.test.js` catalogue filters; `customer-accounts.test.js` "SEO block and tag filter" |
| C2 | Hero banners / promotions, collections / offers, "deal of the day" | none (hero is derived from active combos; offers from `coupons`, but no public coupon list; no banner / collection table) | none | none | **GAP** -> decision G1 | - |
| C3 | Search | `products.search` (tsvector, GIN), trigram indexes (when `pg_trgm`) | `GET /products?q=` (also feeds the header suggestions with `limit=5`) | Products search | Covered | `pricing.test.js` "filters: ... search"; `security.test.js` SQL metacharacters |
| C4 | Catalogue: categories + subcategories | `categories.parent_id` (cycle guard trigger) | `GET /categories` (`parent`) | Categories | Covered | `admin.test.js` "categories: CRUD, parent cycle protection"; `db:check` category tree |
| C5 | Multiple images, specs, finishes, availability | `product_images` (one primary), `products.specs`, `product_variants`, `inventory.stock_status` (generated) | `GET /products`, `GET /products/:slug` (`images`, `specs`, `finishes`, `stock`) | Products (Images, Specs, Finishes, Stock tabs) | Covered | `pricing.test.js` "product detail includes finishes, specs"; `admin.test.js` "images: ..." |
| C6 | Filter / sort | indexes `ix_products__*` | `GET /products` (`category,min,max,inStock,sale,tag,sort`) | - | Covered | `pricing.test.js` "filters: category, price range, search, inStock, sort" |
| C7 | 250-300+ products | indexes; `db:perf` (20k products) | pagination `limit<=60` | Bulk import | Covered | `import.test.js` "5,000 rows validate and apply"; `db:perf` |
| C8 | Cart: add / remove / qty / subtotal | `carts` (mirror) | `POST /cart/quote`, `PUT /cart/sync`, **new** `GET /me/cart` | - | Covered (cart stays in the browser; server mirrors it) | `pricing.test.js` cart quote; `customer-accounts.test.js` "cart follows the customer" |
| C9 | Coupons, discounts, delivery charges, payable amount | `coupons`, `coupon_redemptions` (+ **new** `customer_id`), `delivery_zones` | `POST /cart/quote`, `POST /coupons/validate` (now per customer when signed in) | Coupons, Delivery | Covered | `pricing.test.js` VIDEM10 / COMBO15 / FIRST5 / window / limits; `orders.test.js` "FIRST5 works once per phone number"; `customer-accounts.test.js` "first-order-only coupons are evaluated per customer" |
| C10 | Combos: predefined sets, swap any item, price difference, original vs replacement vs final | `combos`, `combo_slots`, `combo_slot_options` (default-in-options trigger) | `GET /combos(/:slug)`, `POST /combos/:slug/quote`, cart lines with `picks` | Combos (slot builder, live preview) | Covered | `pricing.test.js` "combo swap pricing" (up / down / qty / ineligible); `orders.test.js` "combo orders snapshot"; `db:check` combo slot rules |
| C11 | Checkout: name, phone, address, validation, summary | `orders` (snapshot + format checks) | `POST /orders` | Orders | Covered | `orders.test.js` "validates input" |
| C12 | Juspay payment | `payments` (idempotent per txn), `orders.payment_status` | `POST /payments/juspay/webhook` done; `POST /payments/juspay/session` is an honest `501` stub | Orders (payment status) | **Partial** (blocked on the client's Juspay contract / credentials) -> G10 | `payments.test.js` (webhook confirm, replay, amount mismatch, failure) |
| C13 | Unique order ids, saved order, confirmation | `orders.order_no` (`VG-YYYYMMDD-XXXX`, unique, retry on collision) | `POST /orders` -> `GET /orders/:no?phone=`; **new** `GET /me/orders(/:no)` | Orders | Covered | `orders.test.js` creation / lookup; `customer-journey.test.js` step 7 |
| C14 | Delivery: own delivery ~200 km, configurable charges, zones, outside-zone handled separately | `delivery_zones` (`within`/`outside`, charge, free-above, est. days), `delivery_zone_pincodes`, `settings.delivery` | `GET /delivery/check`, quote `delivery`, **new** `GET /settings/public` | Delivery, Settings | Covered (public values for the product-page text added now) | `pricing.test.js` free / flat / outside / pincode precedence; `admin.test.js` delivery + strictPincode |
| C15 | WhatsApp via Twilio: confirmation + updates + status record | `notifications` (queued / sent / delivered / read / failed, provider sid, error), `customers.whatsapp_opt_in` | status changes queue rows; Twilio send + `POST /webhooks/twilio/status` | Orders (message status) | Covered in code, live when `TWILIO_*` set; consent flag added now | `whatsapp.test.js` (stubbed transport); `customer-accounts.test.js` "turned WhatsApp off" |
| C16 | **Customer accounts: login, wishlist, addresses, order history** (the miss) | `customers` lifecycle, `customer_identities`, `customer_sessions`, `customer_otp_challenges`, `customer_password_resets`, `customer_addresses`, `wishlist_items`, `customer_security_events`, `carts.customer_id` | `/auth/*`, `/me/*` (see section 5) | Customers (API only, UI next) | **Fixed now** | `customer-accounts.test.js`, `customer-journey.test.js`, `customer-ratelimit.test.js`, `db:check` "Customer accounts" |

### 1.2 Admin

| # | Requirement | DB | API | Admin screen | Status | Automated test |
|---|---|---|---|---|---|---|
| A1 | Product management: CRUD, multi-image, specs, categories/subcategories, price, availability, combos | `products`, `product_images`, `product_variants`, `categories`, `combos*` | `/admin/products*`, `/admin/categories*`, `/admin/combos*` | Products, Categories, Combos | Covered | `admin.test.js` products / images / finishes / combos |
| A2 | Orders: list, detail, customer info, combo configuration, payment status, status update, delivery info, history | `orders`, `order_items.config`, `order_status_history`, `payments`, `notifications`, `v_order_detail` | `/admin/orders*` | Orders, Order detail | Covered | `orders.test.js` status transitions; `admin.test.js` audit |
| A3 | Inventory: stock, updates, auto-reflect confirmed orders, block unavailable products | `inventory`, `inventory_movements` (append-only ledger) | `/admin/inventory*`; reserve / sale / release inside order + status code | Inventory | Covered | `orders.test.js` stock safety (last unit race), confirm / cancel stock effects; `admin.test.js` inventory |
| A4 | Coupons: percent / fixed, validity, minimum, usage restrictions, dynamic rules | `coupons.rules` JSON, limits, `v_coupon_performance` | `/admin/coupons*` | Coupons | Covered | `pricing.test.js` "coupon window, usage limits, max discount and scoped rules"; `admin.test.js` coupons |
| A5 | Analytics (first-party): visitors, customers who ordered, abandoned carts, most viewed / clicked, popular categories, orders, sales over time, coupon performance | `analytics_sessions`, `analytics_events`, `carts`, views | `/admin/analytics/*`, `/admin/dashboard`, `POST /analytics/events` | Analytics, Dashboard | Covered | `admin.test.js` analytics + dashboard; `admin-extras.test.js` abandoned carts |
| A6 | Bulk import: data, multiple images, product-to-image mapping, category, price / stock updates, validation of missing / duplicate entries, large batches | `import_batches` | `/admin/import/*` (products, stock, prices; image **URLs** mapped by SKU) | Bulk import | **Partial**: URL mapping works; uploading many image **files** at once and matching them to SKUs does not exist -> G11 | `import.test.js` (validation, apply, atomic, 5,000 rows) |
| A7 | **Customers** (needed by accounts) | `customers`, `v_customer_account` | `GET /admin/customers`, `GET /admin/customers/:id`, `PATCH` (deactivate / reactivate) | none yet | **Fixed now** (API); screen = next task | `customer-accounts.test.js` "admin: customers" |
| A8 | Staff accounts and roles | `admin_users.role` | `/admin/auth/*`; role guard | Account (change password) | Covered; creating / disabling staff is CLI-only (`admin:create`) -> R5 | `admin.test.js` authentication, role checks |

### 1.3 Technical

| # | Requirement | Where | Status | Automated test |
|---|---|---|---|---|
| T1 | Separate frontend / backend | three apps, REST only | Covered | - |
| T2 | Well-structured PostgreSQL | `db/001-009`, lint rules, `DATABASE.md` | Covered | `db:lint`, `db:check` |
| T3 | Secure APIs, auth, admin access control | JWT admin, role guard, customer JWT with own secret + audience, RLS, helmet, CORS allow-list, rate limits | Covered | `security.test.js`, `admin.test.js`, `customer-accounts.test.js` isolation tests |
| T4 | Validation, error handling | zod on every input, one error shape, no stack leaks | Covered | `security.test.js` error shape; validation assertions throughout |
| T5 | Image optimisation / storage | upload sniffing + size limit, Supabase Storage or local `uploads/`; **no resized / WebP variants** | **Partial** -> G8 | `admin.test.js` "images: ... upload validates content" |
| T6 | Backup considerations | `DATABASE.md` section 11 (dump / restore, RLS trigger caveat, move hosts) | Covered (procedure; the managed-backup schedule is a Supabase plan setting) | - |
| T7 | SEO URLs / metadata | `slug` (+ format check) on products, categories, combos; `meta_title`, `meta_description` columns; admin SEO tab | Covered; **the public API did not return the metadata, now does** (`seo: { title, description }`, fallback to name / description) | `customer-accounts.test.js` "SEO block and tag filter" |
| T8 | Performance | indexes + `db:perf` | Covered | `db:perf` |

---

## 2. Behaviours found in the storefront code (including browser-only state)

| # | Storefront behaviour (file) | Kept where today | Backend support | Status | Test |
|---|---|---|---|---|---|
| S1 | Cart lines, qty, finish, combo picks (`CartContext`, key `videm-cart`) | `localStorage` | cart lines are ids + qty + finish + picks; server prices them (`POST /cart/quote`); mirror `PUT /cart/sync` (+ account link, `GET /me/cart`) | Covered | `pricing.test.js`; accounts "cart follows the customer" |
| S2 | Coupon code in the cart (`videm-coupon`) | `localStorage` | code is validated in every quote; never trusted | Covered | `pricing.test.js` |
| S3 | **Wishlist** of product ids (`WishlistContext`, `videm-wishlist`; "Add all to cart", "Remove all") | `localStorage` only | **was a GAP**; now `wishlist_items` + `GET/PUT/DELETE /me/wishlist`, `POST /me/wishlist/merge` | **Fixed now** | accounts "wishlist" (3 tests); journey step 4 |
| S4 | **Checkout draft** (name, phone, address, notes; `videm-checkout`) | `localStorage` | convenience only; for accounts replaced by profile + `customer_addresses` (default address prefill) | Covered by design | accounts "logged-in checkout ... prefilled" |
| S5 | **Saved addresses** | none (not in storefront yet) | **was a GAP**; now `customer_addresses` + `/me/addresses` | **Fixed now** | accounts "addresses" (3 tests) |
| S6 | **Orders list / order page** (`lib/orders.js`, `videm-orders`, demo ids generated in the browser) | `localStorage`, last 20 | `POST /orders` (server id), `GET /orders/:no?phone=`, `GET /me/orders` | Covered (page not wired yet) | `orders.test.js`; journey 7 |
| S7 | Zone choice at checkout (`in` / `out`) and "Check delivery" pincode box | component state | `GET /delivery/check`, quote `zone` + pincode precedence, `strictPincode` | Covered | `pricing.test.js`; `admin.test.js` |
| S8 | Stock status badges (`in` / `low` / `out`), "In stock" filter, out-of-stock disables Add to cart | static field in `catalog.js` | `inventory` generated `stock_status`; product JSON `stock`; `inStock` filter; order refuses out-of-stock | Covered | `pricing.test.js` states; `orders.test.js` out-of-stock |
| S9 | Rating stars and "(214 reviews)" on cards / PDP; **Popular sort** = most reviews | static numbers | `product_reviews` (verified purchase, moderated) -> `products.rating_avg / rating_count` (trigger); `GET /products/:slug/reviews` | **Fixed in phase 3** (backend; storefront wiring by STORE) | `phase3-commerce-orders.test.js` reviews suite |
| S10 | **Testimonials** section on Home | static copy | `GET /reviews/featured` (approved, 4+ stars, 40+ characters) | **Fixed in phase 3** (backend) | `phase3-commerce-orders.test.js` "featured" |
| S11 | **Newsletter** e-mail box on Home | not stored (the input does nothing) | `newsletter_subscribers`; `POST /newsletter`, `POST /newsletter/unsubscribe` | **Fixed in phase 3** (backend) | `phase3-commerce.test.js` newsletter suite |
| S12 | Offers / coupons list and "Deal of the day" with a midnight countdown (`OffersDeals`, `secondsToMidnight`) | static `coupons` array | `coupons` exist but no public listing, no per-coupon "show on storefront" flag; the countdown is not tied to any end date | **GAP** -> G1 | - |
| S13 | Hero carousel of combo offers, room explorer, combo price / saving | derived from static combos | `GET /combos` (`basePrice`, `mrp`, `available`) | Covered | `pricing.test.js` "combos mirror the storefront" |
| S14 | Delivery constants printed on pages (`radiusKm 200`, `freeAbove`, flat charge) | hard-coded `delivery` object | `GET /settings/public` (radius, per-zone charge / free-above / estimate) | **Fixed now** | accounts "SEO block and tag filter" |
| S15 | Product page: SEO title / description, breadcrumbs, specs table (dimensions, weight), finishes, related, "in these combos" | static | product JSON: `seo`, `specs`, `finishes`, `related`, `combos` | Covered (SEO **fixed now**) | `pricing.test.js`; accounts SEO test |
| S16 | Shop filters in the URL (`cat`, `q`, `max`, `sale`) and "Shop by budget" | query string | `GET /products` params | Covered | `pricing.test.js` |
| S17 | Order page: "Print / save PDF" | browser print | GST invoice JSON: `GET /me/orders/:no/invoice`, `GET /orders/:no/invoice?phone=`, `GET /admin/orders/:id/invoice` | **Fixed in phase 3** (backend; print views by STORE / ADMIN) | `phase3-commerce-orders.test.js` invoices suite |
| S18 | Order page copy: "We confirm your order on WhatsApp"; consent | static | `notifications`, `customers.whatsapp_opt_in` (+ `POST /orders` `whatsappOptIn`) | **Fixed now** (consent) | accounts opt-out test |
| S19 | Design / finish choice on a product (`fi` state, swatches) and combo swaps | component state -> cart line `finish`, `picks` | `product_variants` price delta; `order_items.finish`, `order_items.config` snapshot | Covered | `admin.test.js` "finishes ... applied to cart pricing"; `orders.test.js` combo snapshot |
| S20 | Analytics events the storefront should emit (view, click, add to cart, search, wishlist add ...) | not emitted yet | `POST /analytics/events` (12 types incl. `wishlist_add`), first-party, no PII | Covered | `admin.test.js` "ingests events" |
| S21 | Footer / "Why Videm's Gallery" / services strips | static copy | content, not data; no CMS (acceptable) | n/a by design | - |

---

## 3. Gap register

| ID | Gap | Severity | Resolution |
|---|---|---|---|
| G0 | **No customer accounts**: guest `customers` rows only; wishlist, addresses and order history browser-only | High | **Fixed now** (Part B) |
| G2 | Order notifications ignored consent; no opt-in record | Medium | **Fixed now**: `customers.whatsapp_opt_in(_at)`, `marketing_opt_in(_at)`; `POST /orders` accepts `whatsappOptIn`; opted-out customers get no WhatsApp |
| G3 | "First order only" and per-customer coupon limits were evaluated by phone only | Medium | **Fixed now**: account **and** phone (`coupon_redemptions.customer_id`) |
| G4 | Public API did not return SEO metadata (`meta_title`, `meta_description`) | Medium | **Fixed now** (`seo` on product, category, combo) |
| G12 | No filter for featured / new / bestseller rails | Low | **Fixed now**: `GET /products?tag=` |
| G13 | Delivery radius / charges only reachable per pincode | Low | **Fixed now**: `GET /settings/public` |
| G14 | Cart not tied to a customer (no cross-device cart) | Low | **Fixed now**: `carts.customer_id`, `GET /me/cart` |
| G1 | **Homepage merchandising**: hero banners / promotions, curated collections, public list of offers, "deal of the day" with a real end time | Medium | **Decision for the client.** Recommend: `banners` (image, title, link, position, `starts_at`, `ends_at`, `is_active`), `collections` (+ items) and `coupons.is_public` with a `GET /api/offers` and an admin screen. About 2 days (tables, endpoints, admin UI). Until then the hero is derived from active combos |
| G9 | **Ratings / reviews have no source of truth**; the "Popular" sort and home "bestsellers" use `rating_count`, which nothing updates; testimonials are static | Medium | **Fixed in phase 3** with option A: `product_reviews` (verified purchase incl. combo pieces, moderated, one per customer per product) drives `rating_avg / rating_count`; featured reviews replace the static testimonials (section 6) |
| G8 | **Image optimisation**: only the original file is stored; no thumbnails / WebP / responsive sizes; page weight grows with 300 products | Medium | **Decision.** Recommend Supabase Storage image transformations (`/render/image` URLs, no code) or resizing with `sharp` at upload and storing `product_images.variants` (url per width). Add a client rule: max original 5 MB (already enforced) |
| G11 | **Bulk image upload with product mapping** (client: "multiple images + product-to-image mapping") works only for image **URLs** in the CSV; there is no multi-file / ZIP upload matched by SKU file name | Medium | **Decision / next task.** Recommend `POST /admin/import/images` accepting a ZIP (`VG-0001.jpg`, `VG-0001-2.jpg`, ...) or multiple files, validated like the other kinds (unknown SKU, duplicates, bad type), stored through `saveImage`, mapped to `product_images` |
| G10 | **Juspay session creation** is a stub (`501`); customers cannot pay online yet | High (launch blocker) | **Blocked on the client**: Juspay merchant contract, API key, return URL and the real webhook payload; then implement `createSession` and align the webhook body |
| G5 | **Invoice / GST data**: no GSTIN, HSN, tax split, invoice number or `invoices` table; prices are "inclusive of taxes" | Medium | **Fixed in phase 3**: `products.hsn_code / gst_rate`, `invoice` setting (GSTIN, state, defaults, prefix), gapless `orders.invoice_no` per financial year issued on `confirmed`, frozen `invoice_snapshot`, invoice JSON for print (section 6). Rates / HSN codes still to be confirmed by the CA |
| G6 | **Newsletter** sign-up has nowhere to store the address | Low | **Fixed in phase 3**: `newsletter_subscribers` (single opt-in as the plan specifies, unsubscribe token, admin list / CSV export / erase) (section 6) |
| G7 | Customer-chosen delivery slot / date | Low | Not required by the client and not offered by the storefront. `orders.delivery_date` is set by staff. Recommendation only (R3) |

---

## 4. Recommendations (professional additions, not client requirements)

| ID | Recommendation | Why |
|---|---|---|
| R1 | E-mail provider (Resend / SES) + verification link at registration, password-reset mail | Password reset is `501 NOT_CONFIGURED` today; unverified e-mails can never claim guest orders; squatting an unverified e-mail is possible until verification exists |
| R2 | Customer self-service: cancel an order while `pending_payment`, request a return | Reduces support load; uses the existing state machine |
| R3 | Delivery slot (morning / afternoon) per order | Common in furniture delivery; needs staff capacity rules first |
| R4 | Abandoned-cart reminders over WhatsApp for signed-in customers with marketing consent | The cart is now linked to the customer; the consent flag exists |
| R5 | Staff management API (`/admin/users`: invite, disable, role) | Today staff are created only with the CLI |
| R6 | Stock alerts ("notify me when back in stock") per customer + product | Uses accounts + wishlist; out-of-stock items are shown today |
| R7 | HttpOnly rotating refresh cookie + CSRF guard | Implemented for customer and admin sessions; access tokens remain short-lived and in memory |
| R8 | Sitemap (`/sitemap.xml`) and product JSON-LD generated from `seo`, slug and price | Completes the SEO requirement for crawlers |
| R9 | Retention jobs (`pg_cron`) from `DATABASE.md` section 12 | Sessions, OTP challenges and security events grow forever otherwise |

---

## 5. Customer accounts (Part B) traceability

| Capability | Tables | Endpoints | Test |
|---|---|---|---|
| Register (enumeration-safe, password policy) | `customers`, `customer_identities(kind=email)` | `POST /auth/register` | accounts "registration and password login" (5) |
| Password login, lockout, generic errors | `customer_identities.failed_attempts / locked_until` | `POST /auth/login` | accounts "brute force", "indistinguishable" |
| Access + rotating refresh, reuse detection, logout, isolation | `customer_sessions` | `POST /auth/refresh`, `/auth/logout` | accounts "sessions: ..." (6); journey 11-12 |
| Phone OTP login / sign-up, phone verification | `customer_otp_challenges`, `customer_identities(kind=phone)` | `POST /auth/otp/request`, `/auth/otp/verify` | accounts "phone OTP" (6); ratelimit test |
| Password reset / change | `customer_password_resets` | `POST /auth/password/forgot`, `/reset`; `POST /me/password` | accounts "password reset and change" (3) |
| Profile + consent | `customers.*_opt_in(_at)` | `GET/PATCH /me` | accounts "profile and consent" (2) |
| Addresses | `customer_addresses` | `GET/POST/PATCH/DELETE /me/addresses` | accounts "addresses" (3); `db:check` |
| Wishlist + merge | `wishlist_items` | `GET /me/wishlist`, `PUT/DELETE /me/wishlist/:productId`, `POST /me/wishlist/merge` | accounts "wishlist" (3); journey 4 |
| Orders of the account, order as logged-in customer | `orders.customer_id` | `GET /me/orders(/:no)`, `POST /orders` (Bearer) | accounts "orders of an account" (4); journey 6-7 |
| Guest-order claim (verified phone / e-mail only) | `customer_identities.verified_at` | `POST /me/orders/claim` | accounts "claim: ..."; journey 10 |
| Per-customer coupons | `coupon_redemptions.customer_id` | quote / order | accounts "first-order-only coupons ..." |
| Cart across devices | `carts.customer_id` | `PUT /cart/sync` (Bearer), `GET /me/cart` | accounts "cart follows the customer" |
| Admin customer management, audit | `v_customer_account`, `audit_log` | `GET /admin/customers(/:id)`, `PATCH /admin/customers/:id` | accounts "admin: customers" (2) |
| Erasure | `fn_anonymise_customer` | SQL procedure (DATABASE.md section 15) | `db:check` "fn_anonymise_customer ..." |
| Whole journey | all | all | `customer-journey.test.js` (13 steps) |

## 6. Phase 3 commerce (BE-A) traceability

Contract: `docs/PHASE3_PLAN.md` sections A-E. Tests: `tests/phase3-commerce.test.js` ("commerce": settings, newsletter, erasure, product tax fields, GST helpers) and
`tests/phase3-commerce-orders.test.js` ("orders": reviews, invoices); schema rows also by `npm run db:check` / `db:lint` (`db/010_phase3_commerce.sql`, DATABASE.md section 16). Admin and storefront screens are built by the ADMIN / STORE agents.

| Requirement | DB | API | Test |
|---|---|---|---|
| Store info, home content and invoice settings validated (A) | `settings` keys `store`, `home`, `invoice` | `PUT /admin/settings` (strict, 400 with `details[].path`), `GET /settings/public` (`store`, `home`) | commerce "settings: ..." |
| Newsletter sign-up (enumeration-safe), unsubscribe by token (B) | `newsletter_subscribers` | `POST /newsletter`, `POST /newsletter/unsubscribe` | commerce "newsletter: ..." |
| Newsletter admin list, CSV export (formula-safe), erase (B) | same, `audit_log` | `GET /admin/newsletter`, `GET /admin/newsletter/export.csv`, `DELETE /admin/newsletter/:id` | commerce "newsletter: ..." |
| Verified-purchase reviews incl. combo pieces, one per product (C) | `product_reviews` | `GET /me/reviews/eligible`, `GET / POST /me/reviews` | orders "reviews: ..." |
| Moderation, shop reply, delete, audit; rating derived (C) | `trg_product_reviews__sync_rating` -> `products.rating_avg / rating_count` | `GET /admin/reviews`, `PATCH / DELETE /admin/reviews/:id` | orders "reviews: ..." |
| Public reviews with summary; featured reviews (C) | same | `GET /products/:slug/reviews`, `GET /reviews/featured` | orders "reviews: ..." |
| HSN code / GST rate per product (D) | `products.hsn_code / gst_rate` | admin product create / update / read | commerce "products: hsnCode / gstRate" |
| Gapless invoice number per Indian financial year, issued on first confirmation (D) | `invoice_counters`, `orders.invoice_no / invoice_date / invoice_snapshot` | `services/orderStatus.js` | orders "numbers are sequential ...", "financial-year rollover ..." |
| GST invoice: intra / inter state, pro-rata coupon, shipping, paise-exact totals, amount in words (D) | frozen snapshot + order lines | `GET /admin/orders/:id/invoice`, `GET /me/orders/:no/invoice`, `GET /orders/:no/invoice?phone=` | orders "GST invoices: ..."; commerce "GST helpers" |
| Owner-only customer erasure with open-order guard (E) | `fn_anonymise_customer` (since 010 also reviews and newsletter) | `POST /admin/customers/:id/erase` | commerce "admin customer erasure"; orders "erasing the author ..." |
