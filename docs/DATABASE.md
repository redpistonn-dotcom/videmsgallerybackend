# Videm's Gallery · Database

PostgreSQL schema behind the storefront API and the admin dashboard. One schema (`public`), 41 tables, 12 read-model views,
52 foreign keys, 167 CHECK constraints, 4 deferred constraint triggers, versioned SQL migrations in `backend/db/`.

* Production: Supabase PostgreSQL 15+ (direct connection from the Node API; the browser never talks to the database).
* Local dev and tests: PGlite (PostgreSQL compiled to WASM, in-process) running the **same** SQL files.
* Everything in `db/*.sql` must run unchanged on both. Anything engine-specific is guarded (`pg_trgm`, Supabase roles, event triggers).

| File | Purpose |
|---|---|
| `001_schema.sql` | Baseline: tables, first indexes, `updated_at` triggers, first views, RLS |
| `002_seed.sql` | Sample catalogue (19 products, 5 combos, 3 coupons, 2 zones). Optional, `npm run db:seed` |
| `003_hardening.sql` | Reference data (order/payment statuses + legal transitions), constraint renames, new foreign keys, CHECKs, guard triggers, generated stock columns |
| `004_indexes.sql` | Index renames, FK coverage, query-driven composite/partial/covering indexes, optional trigram search |
| `005_read_models.sql` | Views: `v_product_catalog`, `v_order_summary`, ... and the improved 001 reporting views |
| `006_security.sql` | Supabase lock-down: RLS everywhere, revoked default privileges, invoker views/functions, RLS event trigger |
| `007_comments.sql` | `COMMENT ON` for every table, column, view and function |
| `008_customer_accounts.sql` | Customer accounts: identities, refresh sessions, OTP challenges, password resets, saved addresses, wishlist, security trail; `customers` lifecycle + consent; `carts.customer_id`, `coupon_redemptions.customer_id`; `v_customer_account`; `fn_anonymise_customer()` |
| `009_customer_accounts_comments.sql` | `COMMENT ON` for every object added in 008 (and the corrected `admin_users` / `customers` descriptions) |
| `010_phase3_commerce.sql` | Phase 3 commerce: `product_reviews` (verified purchase, moderated; drives `products.rating_avg / rating_count`), `newsletter_subscribers`, `invoice_counters` (gapless GST invoice serial per financial year); `products.hsn_code / gst_rate`; `orders.invoice_no / invoice_date / invoice_snapshot`; `fn_anonymise_customer()` extended to reviews and the mailing list; comments included. See section 16 |
| `011_phase3_platform.sql` | Phase 3 platform: `product_images.variants / width / height` (responsive WebP renditions made by the upload pipeline; null for images added by URL, so old rows keep working); `notifications.channel` accepts `email` and an e-mail row needs no phone (`ck_notifications__recipient`); comments included |
| `012_customer_google_login.sql` | Customer Google identity, `google` session method, Google-aware account read model and erasure |
| `013_delivery_location_pins.sql` | Optional customer-selected map pins on saved addresses and immutable order delivery snapshots |
| `014_redact_delivery_location.sql` | Clears delivery coordinates when optional order PII redaction is requested |
| `015_admin_sessions.sql` | Hashed, rotating admin refresh sessions tied to 15-minute access JWTs |

Tooling (`backend/scripts`): `npm run db:check` (apply twice, behaviour tests, upgrade test, lint), `npm run db:lint`
(schema linter), `npm run db:perf` (throw-away large-dataset timing, in memory), `npm run db:migrate` (apply to the real database).

---

## 1. Conventions

### Naming

| Object | Pattern | Example |
|---|---|---|
| Tables | plural snake_case | `order_items` |
| Columns | snake_case; money `*_paise`; instants `*_at`; booleans `is_*` / `allow_*` | `unit_price_paise`, `placed_at`, `is_active` |
| Primary key | `pk_<table>` | `pk_orders` |
| Foreign key | `fk_<table>__<column(s)>` | `fk_order_items__order_id` |
| Unique (constraint or index) | `uq_<table>__<cols>` | `uq_coupons__code_upper` |
| Check | `ck_<table>__<rule>` | `ck_orders__total_arithmetic` |
| Index | `ix_<table>__<cols>` (+ `_trgm` for trigram) | `ix_orders__status_placed_at` |
| Trigger | `trg_<table>_<purpose>` (the 001 `trg_<table>_updated` names are kept: tests disable them by name) | `trg_orders__guard_status` |
| Function | `fn_<purpose>` | `fn_set_updated_at` |
| View | `v_<read_model>` | `v_order_summary` |

`npm run db:lint` enforces all of it (names are also length-checked: PostgreSQL silently truncates identifiers at 63 characters).
The API never refers to a constraint or index by name except through the unique-violation message: the admin maps a 409 to a form field
by looking for `sku`, `slug`, `code` or `name` inside the constraint name, which the new names preserve (`uq_products__sku`, `uq_coupons__code_upper`, ...).

### Types and units

* **Money** is `bigint` **paise** (1 rupee = 100 paise) in every `*_paise` column, never a float. The public JSON converts to rupees at the edge.
* **Time** is `timestamptz` (UTC). Business days (reports, order dates) are computed in `Asia/Kolkata`: `(ts at time zone 'Asia/Kolkata')::date`.
  The only `date` column is `orders.delivery_date`, a calendar date in India. `timestamp without time zone` is forbidden (lint).
* **Ids** are `uuid` (`gen_random_uuid()`, core since PostgreSQL 13, no extension) except append-only logs, which use `bigserial` for cheap chronological keys
  (`audit_log`, `inventory_movements`, `order_status_history`, `analytics_events`).
* **Enums** are `text` + CHECK (or a reference table when the values form a lifecycle). Adding a value is a one-line migration, no `ALTER TYPE`.
* **JSON** (`jsonb`) is used for genuinely schemaless payloads only, each guarded by `jsonb_typeof`:
  `products.specs` (object), `coupons.rules` (object), `order_items.config` (array, combos only), `carts.items` (array), `analytics_events.props` (object),
  `payments.raw` / `notifications.payload` (object or null), `import_batches.errors` (array) / `summary` (object), `audit_log.diff` (any), `settings.value` (any, JSON null allowed).
* **Text PKs** exist only where the text is the business key: `settings.key`, `delivery_zone_pincodes.pincode`, `schema_migrations.name`,
  and the status reference tables (`code`). Lint has an explicit allow-list.
* **Nullable means something**: `orders.shipping_paise IS NULL` = delivery charge to be confirmed (outside zone), counted as 0 in the total;
  `coupons.max_discount_paise / ends_at / usage_limit_*` NULL = no cap / no expiry / unlimited; `delivery_zones.free_above_paise` NULL = never free.
  Every column comment states its null meaning.

### Delete policy

Nothing that has been sold is deleted. Products and combos are **archived** (`status = 'archived'`), coupons and zones are **deactivated** (`is_active = false`),
categories can be deleted only when empty. The foreign keys below make the database refuse the dangerous deletes even for someone typing SQL by hand.

---

## 2. Entity-relationship diagram

```mermaid
erDiagram
  admin_users ||--o{ audit_log : "performs"
  admin_users ||--o{ admin_sessions : "signs in with"
  admin_users ||--o{ import_batches : "uploads"
  admin_users ||--o{ inventory_movements : "adjusts"
  admin_users ||--o{ order_status_history : "changes"

  categories ||--o{ categories : "parent"
  categories ||--o{ products : "contains"
  products ||--o{ product_images : "has"
  products ||--o{ product_variants : "finishes"
  products ||--|| inventory : "stock"
  products ||--o{ inventory_movements : "ledger"
  combos ||--o{ combo_slots : "has"
  combo_slots ||--o{ combo_slot_options : "offers"
  products ||--o{ combo_slots : "default of"
  products ||--o{ combo_slot_options : "option"

  customers |o--o{ orders : "places"
  delivery_zones |o--o{ orders : "priced by"
  delivery_zones ||--o{ delivery_zone_pincodes : "covers"
  coupons |o--o{ orders : "applied to"
  coupons ||--o{ coupon_redemptions : "redeemed"
  orders ||--o{ coupon_redemptions : "uses"
  orders ||--o{ order_items : "lines"
  products |o--o{ order_items : "sold as"
  combos |o--o{ order_items : "sold as"
  orders ||--o{ order_status_history : "timeline"
  orders ||--o{ payments : "paid by"
  orders |o--o{ notifications : "messages"
  orders |o--o{ inventory_movements : "caused"
  orders |o--o{ carts : "converted from"

  order_statuses ||--o{ orders : "status"
  payment_statuses ||--o{ orders : "payment_status"
  order_statuses ||--o{ order_status_transitions : "from"
  order_statuses ||--o{ order_status_transitions : "to"
  order_status_transitions ||--o{ order_status_history : "legal hop"

  analytics_sessions |o--o{ analytics_events : "contains"
  products |o--o{ analytics_events : "about"
  categories |o--o{ analytics_events : "about"
  combos |o--o{ analytics_events : "about"
  orders |o--o{ analytics_events : "about"

  customers ||--o{ customer_identities : "signs in with"
  customers ||--o| customer_google_identities : "Google sign-in"
  customers ||--o{ customer_sessions : "refresh tokens"
  customers |o--o{ customer_otp_challenges : "verifies phone"
  customers ||--o{ customer_password_resets : "reset tokens"
  customers ||--o{ customer_addresses : "saves"
  customers ||--o{ wishlist_items : "saves"
  products ||--o{ wishlist_items : "saved as"
  customers |o--o{ customer_security_events : "trail"
  customers |o--o{ carts : "owns"
  customers |o--o{ coupon_redemptions : "redeemed by"

  products ||--o{ product_reviews : "reviewed in"
  customers |o--o{ product_reviews : "writes"
  orders |o--o{ product_reviews : "verified by"

  admin_users {
    uuid id PK
    text email UK
    text role
    boolean is_active
  }
  admin_sessions {
    uuid id PK
    uuid admin_id FK
    uuid family_id
    text token_hash UK
    timestamptz expires_at
    timestamptz rotated_at
    timestamptz revoked_at
  }
  categories {
    uuid id PK
    uuid parent_id FK
    text slug UK
    boolean is_active
  }
  products {
    uuid id PK
    text sku UK
    text slug UK
    uuid category_id FK
    bigint price_paise
    bigint mrp_paise
    text status
    jsonb specs
    tsvector search
  }
  product_images {
    uuid id PK
    uuid product_id FK
    boolean is_primary
  }
  product_variants {
    uuid id PK
    uuid product_id FK
    bigint price_delta_paise
  }
  inventory {
    uuid product_id PK
    int qty_on_hand
    int qty_reserved
    int qty_available "generated"
    text stock_status "generated"
  }
  inventory_movements {
    bigint id PK
    uuid product_id FK
    uuid order_id FK
    uuid admin_id FK
    int delta
    text reason
  }
  combos {
    uuid id PK
    text slug UK
    bigint base_price_paise
    bigint mrp_paise
  }
  combo_slots {
    uuid id PK
    uuid combo_id FK
    uuid default_product_id FK
    int qty
  }
  combo_slot_options {
    uuid slot_id PK
    uuid product_id PK
  }
  coupons {
    uuid id PK
    text code UK
    text discount_type
    jsonb rules
    int used_count
  }
  coupon_redemptions {
    uuid id PK
    uuid coupon_id FK
    uuid order_id FK
    text phone
  }
  delivery_zones {
    uuid id PK
    text zone_type
    bigint charge_paise
  }
  delivery_zone_pincodes {
    text pincode PK
    uuid zone_id FK
  }
  customers {
    uuid id PK
    text phone UK
    text email
  }
  orders {
    uuid id PK
    text order_no UK
    uuid customer_id FK
    uuid zone_id FK
    uuid coupon_id FK
    text status FK
    text payment_status FK
    bigint subtotal_paise
    bigint shipping_paise "null = to be confirmed"
    bigint total_paise
    text visitor_id
  }
  order_items {
    uuid id PK
    uuid order_id FK
    text item_type
    uuid product_id FK
    uuid combo_id FK
    jsonb config
  }
  order_status_history {
    bigint id PK
    uuid order_id FK
    text from_status FK
    text to_status FK
    uuid admin_id FK
  }
  order_statuses {
    text code PK
    boolean is_live
    boolean is_sold
  }
  order_status_transitions {
    text from_status PK
    text to_status PK
  }
  payment_statuses {
    text code PK
  }
  payments {
    uuid id PK
    uuid order_id FK
    text provider_txn_id
    bigint amount_paise
    text status
  }
  notifications {
    uuid id PK
    uuid order_id FK
    text template
    text status
    text provider_sid
  }
  carts {
    uuid id PK
    text visitor_id
    jsonb items
    uuid order_id FK
    text status
  }
  analytics_sessions {
    uuid id PK
    text visitor_id
    timestamptz started_at
  }
  analytics_events {
    bigint id PK
    uuid session_id FK
    uuid product_id FK
    uuid category_id FK
    uuid combo_id FK
    uuid order_id FK
    text event_type
    jsonb props
  }
  import_batches {
    uuid id PK
    uuid admin_id FK
    text kind
    text status
  }
  settings {
    text key PK
    jsonb value
  }
  audit_log {
    bigint id PK
    uuid admin_id FK
    text action
    text entity
    text entity_id
  }
  schema_migrations {
    text name PK
    timestamptz applied_at
  }
  customers {
    uuid id PK
    text phone "unique among guests only"
    text email
    text account_status "guest|active|deactivated|anonymised"
    boolean whatsapp_opt_in
    boolean marketing_opt_in
  }
  customer_identities {
    uuid id PK
    uuid customer_id FK
    text kind "email|phone"
    text identifier UK
    text password_hash "email only"
    timestamptz verified_at
    int failed_attempts
    timestamptz locked_until
  }
  customer_google_identities {
    uuid id PK
    uuid customer_id FK UK
    text google_sub UK
    text email
    timestamptz created_at
  }
  customer_sessions {
    uuid id PK
    uuid customer_id FK
    uuid family_id
    text token_hash UK
    timestamptz expires_at
    timestamptz rotated_at
    timestamptz revoked_at
  }
  customer_otp_challenges {
    uuid id PK
    uuid customer_id FK
    text purpose "login|verify_phone"
    text phone
    text code_hash
    int attempts
    timestamptz expires_at
    timestamptz consumed_at
  }
  customer_password_resets {
    uuid id PK
    uuid customer_id FK
    text token_hash UK
    timestamptz expires_at
    timestamptz used_at
  }
  customer_addresses {
    uuid id PK
    uuid customer_id FK
    text label
    text pincode
    boolean is_default "one per customer"
  }
  wishlist_items {
    uuid id PK
    uuid customer_id FK
    uuid product_id FK
  }
  customer_security_events {
    bigint id PK
    uuid customer_id FK
    text event
    jsonb detail
  }
  product_reviews {
    uuid id PK
    uuid product_id FK
    uuid customer_id FK "null after erasure"
    uuid order_id FK "delivered order"
    smallint rating "1-5"
    text status "pending, approved, rejected"
    text author_name "First L."
  }
  newsletter_subscribers {
    uuid id PK
    text email UK
    text status
    text unsubscribe_token UK
  }
  invoice_counters {
    int fy_start_year PK
    int last_seq
  }
```

Only key columns are drawn; every column of every table carries a `COMMENT` in the database (`\d+ table` in psql, or the Supabase table editor).

---

## 3. Modules and tables

| Module | Tables | What it does |
|---|---|---|
| Administration | `admin_users`, `admin_sessions`, `audit_log`, `settings`, `import_batches`, `schema_migrations` | Staff logins (owner/admin/staff), rotating hashed refresh sessions, the append-only trail of every admin write, small key/value configuration, bulk CSV imports, migration bookkeeping |
| Catalogue | `categories`, `products`, `product_images`, `product_variants` | Nested categories; products with paise prices, MRP, `specs` JSON and a generated `tsvector`; images (one primary); finishes with price deltas |
| Stock | `inventory`, `inventory_movements` | One counter row per product (`qty_on_hand`, `qty_reserved`, generated `qty_available` and `stock_status`) and an append-only ledger of every change with its reason |
| Combos | `combos`, `combo_slots`, `combo_slot_options` | Room bundles. Price = base + sum((chosen - default) x slot qty), computed server-side. A slot's default product must be one of its options (checked at commit) |
| Coupons | `coupons`, `coupon_redemptions` | Codes with window, limits, caps and `rules` JSON; one redemption row per order that used one |
| Delivery | `delivery_zones`, `delivery_zone_pincodes` | `within` / `outside` zones with charge and estimates; each pincode maps to at most one zone |
| Customer accounts | `customer_identities`, `customer_google_identities`, `customer_sessions`, `customer_otp_challenges`, `customer_password_resets`, `customer_addresses`, `wishlist_items`, `customer_security_events` | Registered customers (e-mail/password, Google, and/or verified mobile OTP), rotating hashed refresh sessions, hashed one-time codes and reset tokens, saved addresses, server-side wishlist, append-only security trail. Separate from `admin_users`; see section 15 |
| Orders | `customers`, `orders`, `order_items`, `order_status_history`, `order_statuses`, `order_status_transitions`, `payment_statuses` | Customers (guest contact rows by mobile number, or registered accounts); orders with snapshots; product or combo lines; status timeline; the lifecycle state machine as data |
| Payments & messaging | `payments`, `notifications` | Juspay payment attempts (idempotent per provider transaction); WhatsApp/SMS/e-mail queue with delivery state |
| Carts & analytics | `carts`, `analytics_sessions`, `analytics_events` | First-party, cookie-less analytics: mirrored carts for abandonment, sessions, an event stream (no raw IP, no user agent, no personal data in `props`) |
| Reviews, newsletter, invoices (010) | `product_reviews`, `newsletter_subscribers`, `invoice_counters` | Verified-purchase reviews with moderation and a shop reply (approved ones drive the product rating); single opt-in mailing list with an unsubscribe token per address; one gapless GST invoice counter per Indian financial year. See section 16 |

### State machines (reference data, not code)

`order_statuses` + `order_status_transitions` hold the lifecycle exactly as the API's `TRANSITIONS` map:

```
pending_payment -> confirmed | cancelled
confirmed       -> processing | cancelled
processing      -> packed | cancelled
packed          -> out_for_delivery | cancelled
out_for_delivery-> delivered | cancelled
delivered       -> refunded
cancelled, refunded: terminal
```

The trigger `trg_orders__guard_status` rejects any other `UPDATE orders SET status`; `order_status_history` has a composite FK
`(from_status, to_status) -> order_status_transitions`, so a history row can never record an illegal hop. `scripts/check-schema.mjs` compares these tables with
`src/lib/constants.js` (`ORDER_STATUSES`, `PAYMENT_STATUSES`, `TRANSITIONS`, `SOLD_STATUSES`, `NOTIFY_ON_STATUS`) so the two cannot drift silently.
`payment_statuses` is reference data only: payment transitions are driven by the provider webhook and are intentionally not guarded (a late `failed` after `paid` must be recorded, not refused).

---

## 4. Design review (normalisation, denormalisation, entities)

**Normalisation.** The catalogue, coupons, delivery and inventory tables are in 3NF: every non-key column depends on its table's key and nothing else.
Deliberate departures, each with a reason:

| Denormalisation | Why it is correct |
|---|---|
| `orders.customer_name / phone / email / address_*`, `zone_type`, `coupon_code` | **Snapshot.** An order must show what the customer entered and what was true at purchase, even if the customer record, the zone, or the coupon changes or disappears. `customer_id`, `zone_id`, `coupon_id` are kept (SET NULL) for joins. |
| `order_items.name / meta / finish / unit_price_paise / config` | Snapshot of price and name at purchase. `config` (combos) records which product filled each slot; it also drives stock movements on cancel/confirm. |
| `orders.subtotal / discount / total` | Frozen money. CHECKs prove `total = subtotal - discount + coalesce(shipping, 0)`, `discount <= subtotal`, and a deferred trigger proves `subtotal = sum(order_items.line_total)`; `line_total = qty x unit_price` is a CHECK. |
| `inventory.qty_available`, `stock_status` | Generated columns derived from the same row: one definition of "available" and in/low/out instead of the expression repeated in five queries. |
| `coupons.used_count` | Counter next to `coupon_redemptions`; `v_coupon_performance.counter_in_sync` exposes drift. |
| `carts.item_count / subtotal_paise` | Cache of the `items` JSON for the abandoned-cart report (prices are re-computed server-side on every sync). |
| `analytics_events.visitor_id` | Repeated from the session so funnels can count distinct visitors from a covering index alone. |
| `products.rating_avg / rating_count` | **Derived cache since 010** of the approved `product_reviews`, kept by the trigger `trg_product_reviews__sync_rating` (locks the product row, then recounts), so listing and sorting by rating needs no join. 010 recounted every product: the editorial sample values became 0 / 0. |
| `orders.invoice_snapshot` | **Frozen at invoice issue (010).** Seller details and each line's HSN code / GST rate as they were when the number was issued, so a reprint never changes when the settings or the product change. Buyer data stays in the order snapshot columns (and is redacted with them). |

**Polymorphism in `order_items`.** One table with `item_type` in (`product`, `combo`), exactly one of `product_id` / `combo_id` set
(`ck_order_items__item_type_ref`), `config` present only for combos (`ck_order_items__config_shape`). Two tables would double every order query for no gain; a single
table plus two typed nullable FKs keeps referential integrity (unlike a generic `item_id`). Both FKs are `RESTRICT`: a sold product/combo is archived, never deleted.

**JSON.** Used where the shape is genuinely open or snapshot-like (see Conventions). Anything that is queried, joined or constrained is a column. Each JSON column has a type CHECK.

**Considered and deliberately NOT added** (no clear purpose today; revisit when the trigger event happens):

| Candidate | Decision |
|---|---|
| `customer_addresses` (address book) | Customers have no accounts or login; the address is captured per order (snapshot). Add when accounts / repeat checkout ship. |
| `product_categories` many-to-many | The API and storefront assume one category per product (`category_slug`). Add (with `is_primary`) only if merchandising needs "collections". |
| `visitors` table | `visitor_id` is an anonymous random browser id, not an entity. A table would add writes to the hottest path for no query. |
| Reviews | Added in phase 3 (010): verified purchase only, moderated (section 16). |
| Payment-status state machine | See above: webhook-driven, order of delivery is not guaranteed. |
| Per-column `sort_order >= 0` checks | Negative sort orders are harmless and sometimes useful to pin an item first. |
| Unique `(combo_id, label)` on slots | Not enforced by the editor today; would turn a harmless duplicate label into an error. Decision for the client. |

---

## 5. Relations and delete rules (52 foreign keys)

| FK (child -> parent) | ON DELETE | Why |
|---|---|---|
| `products.category_id -> categories` | RESTRICT | A category with products cannot vanish. |
| `categories.parent_id -> categories` | SET NULL | Children become top-level; cycles are impossible (trigger). |
| `product_images / product_variants / inventory .product_id -> products` | CASCADE | Dependent rows of a product that was never sold. |
| `inventory_movements.product_id -> products` | CASCADE | The ledger of a deleted, never-sold product is meaningless. |
| `inventory_movements.order_id -> orders` | SET NULL | **New.** The ledger now knows which order moved stock; it outlives the order row. |
| `inventory_movements.admin_id`, `audit_log.admin_id`, `import_batches.admin_id`, `order_status_history.admin_id -> admin_users` | SET NULL | History must survive removal of a staff account. |
| `combo_slots.combo_id -> combos`, `combo_slot_options.slot_id -> combo_slots` | CASCADE | Parts of the combo. |
| `combo_slots.default_product_id`, `combo_slot_options.product_id -> products` | RESTRICT | A product used by a combo cannot be deleted (archive guard exists in the API too). |
| `order_items.order_id -> orders`, `order_status_history.order_id`, `notifications.order_id`, `coupon_redemptions.order_id -> orders` | CASCADE | Parts of the order aggregate. |
| `order_items.product_id / combo_id -> products / combos` | **RESTRICT** (was SET NULL) | SET NULL contradicted the CHECK that a product line must have a product; sold items must keep their identity. |
| `payments.order_id -> orders` | **RESTRICT** (was CASCADE) | A financial record must never disappear silently with an order. |
| `coupon_redemptions.coupon_id -> coupons` | **RESTRICT** (was CASCADE) | Redemptions are financial history; coupons are deactivated, not deleted. |
| `orders.customer_id / zone_id / coupon_id -> customers / delivery_zones / coupons` | SET NULL | The snapshot columns keep the order readable. |
| `orders.status -> order_statuses`, `orders.payment_status -> payment_statuses` | RESTRICT | **New.** Replaces the inline status CHECKs with reference data. |
| `order_status_history.to_status -> order_statuses`; `(from_status, to_status) -> order_status_transitions` | RESTRICT | **New.** Legal hops only; MATCH SIMPLE skips the first row (`from_status` NULL). |
| `order_status_transitions.from_status / to_status -> order_statuses` | RESTRICT | Reference integrity. |
| `delivery_zone_pincodes.zone_id -> delivery_zones` | CASCADE | Mapping rows of a zone. |
| `customer_identities / customer_sessions / customer_otp_challenges / customer_password_resets / customer_addresses / wishlist_items .customer_id -> customers` | CASCADE | Everything that identifies or authenticates a person goes with the person (erasure deletes these rows explicitly via `fn_anonymise_customer`, because customers themselves are never deleted: orders reference them). |
| `wishlist_items.product_id -> products` | CASCADE | A saved product that is deleted (never sold) leaves the wishlist; archived products stay and are hidden by the API. |
| `customer_security_events.customer_id`, `carts.customer_id`, `coupon_redemptions.customer_id -> customers` | SET NULL | The trail, the cart analytics and the coupon history outlive the account row. |
| `carts.order_id -> orders`, `analytics_events.session_id / product_id / category_id / combo_id / order_id` | SET NULL | Telemetry outlives its subjects. Retention must delete events before sessions (see section 9). |
| `product_reviews.product_id -> products` | CASCADE | (010) Reviews of a deleted product (possible only when it was never sold as a product line) are meaningless. |
| `product_reviews.customer_id -> customers`, `product_reviews.order_id -> orders` | SET NULL | (010) A published review outlives the account and the order link; erasure clears `customer_id` explicitly (`fn_anonymise_customer`). |

All FKs are immediate. Cross-row invariants that need "check at commit" are deferred **constraint triggers**, not deferred FKs
(`trg_combo_slots__default_in_options`, `trg_combo_slot_options__default_in_options`, `trg_order_items__subtotal_matches`, `trg_orders__subtotal_matches`):
the admin combo editor deletes and re-creates slots and inserts options one by one inside a transaction, and `createOrder` inserts the order before its lines.

No orphan-prone column remains: the audit trail's `entity_id` is a polymorphic text on purpose (`product`, `order`, `delivery_zone_pincode` ids), and
`orders.visitor_id` / `carts.visitor_id` refer to the anonymous browser id, which has no master table by design.

---

## 6. Integrity rules (constraint and trigger catalogue)

120 CHECKs, 7 unique constraints, 30 primary keys, 39 foreign keys, 4 deferred constraint triggers and 18 ordinary triggers (13 `updated_at`, 3 append-only guards, order-status guard, category-cycle guard), all named.
New rules are added `NOT VALID` then validated in the migration; if legacy rows violate one the migration still succeeds with a `WARNING` and the rule keeps guarding every new write
(`select conname from pg_constraint where not convalidated` lists them; fix the rows, then `ALTER TABLE .. VALIDATE CONSTRAINT ..`).
A failed rule surfaces through the API as `422 CONSTRAINT_VIOLATION` (CHECK/trigger, SQLSTATE `23514`) or `409 CONFLICT` (unique); the API already validates first, the database is the backstop.

| Area | Rules |
|---|---|
| Money | all `*_paise >= 0`; `products`: `mrp >= price`; `combos`: `mrp >= base`; `coupons`: `value > 0`, percent `<= 100`, caps `> 0`, window `ends_at > starts_at`; `delivery_zones`: charge/free-above `>= 0`; **orders**: `total = subtotal - discount + coalesce(shipping, 0)`, `discount <= subtotal`, `discount > 0` requires a coupon code, `shipping >= 0 or NULL`; **order_items**: `line_total = qty x unit_price`; **orders.subtotal = sum(lines)** (deferred trigger, applied when the order has lines) |
| Formats | slug `^[a-z0-9]+(-[a-z0-9]+)*$` (products, categories, combos); SKU `^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$`; hex colours `#rrggbb` (`tone`, `swatch_hex`); mobile `^[6-9][0-9]{9}$` (customers, orders, redemptions); pincode `^[1-9][0-9]{5}$`; e-mail shape + 254 cap (admin users, customers, orders); order number `^VG-[0-9]{8}-[A-Z0-9]{4}$`; coupon code `^[A-Za-z0-9_-]{3,30}$`; visitor id `^[A-Za-z0-9_-]{8,64}$`; settings key; notification template; `ip_hash` = 32 hex chars |
| Text caps | per-table `ck_<table>__text_limits` at or above the API's own zod limits (names 100-300, descriptions 300-5000, URLs 2048, notes 500-1000) |
| JSON shape | `jsonb_typeof` object/array checks listed in Conventions; `order_items.config`: NULL for product lines, non-empty array for combo lines |
| Case-insensitive uniqueness | admin e-mail, coupon code (001); **SKU** and **finish name per product** (new, created only if no existing collision). Plain `UNIQUE(sku)` and `UNIQUE(product_id, name)` stay because `ON CONFLICT` in the app needs them |
| Single-row rules | one primary image per product, one active cart per visitor, one provider transaction id per provider (idempotent webhooks), one pincode -> one zone (001) |
| Inventory | `on_hand >= 0`, `reserved >= 0`, `reserved <= on_hand unless allow_backorder` (001); ledger: `delta <> 0`, sign by reason (`reserve/initial/import > 0`, `release/sale < 0`), note <= 500 |
| Lifecycle | `trg_orders__guard_status` (only `order_status_transitions`); history initial row must be `null -> pending_payment`; **timestamps vs status**: `confirmed_at/delivered_at/cancelled_at >= placed_at`, `confirmed_at` never on a pending order, `delivered_at` only when delivered/refunded and required when delivered, `cancelled_at` only and always when cancelled |
| Hierarchy | category cannot be its own parent or ancestor (`trg_categories__guard_parent`) |
| Combos | every slot's default product is among its options at COMMIT; slot `qty >= 1` |
| Append-only | `audit_log`, `inventory_movements`, `order_status_history` refuse `UPDATE` (the FK's `admin_id` set-null is the single allowed rewrite). `DELETE` stays possible for retention jobs |
| Delivery | `est_days_min <= est_days_max`, both `>= 0`; `radius_km > 0` |
| Import | `ok_rows + error_rows <= total_rows`; status `applied` requires `applied_at` |
| Sessions | `last_seen_at >= started_at` |
| Invoices (010) | `uq_orders__invoice_no`; number format `^[A-Z0-9]{1,2}/[0-9]{4}-[0-9]{2}/[0-9]{5,}$`; number, date and snapshot set together (snapshot is an object); never on a `pending_payment` order; counter `fy_start_year` 2000-2999, `last_seq >= 0`; `products.hsn_code` 4-8 digits, `gst_rate` in 0 / 5 / 12 / 18 / 28 (NULL = invoice defaults) |
| Reviews (010) | one per customer and product; rating 1-5; status pending / approved / rejected; text caps (title 1-80, body 10-2000 after trim, author 1-60, reason 1-200, reply 1-1000); reject reason only on rejected rows; reply text and time set together |
| Newsletter (010) | lower-case e-mail shape + 254 cap, unique; status subscribed / unsubscribed with `unsubscribed_at` set exactly when unsubscribed; source footer / checkout / account or NULL; token = 43 URL-safe characters (256 bits), unique |

Not enforced in the database (documented, not forgotten): coupon `used_count <= usage_limit_total` (an admin may lower the limit below current use),
"active combo has at least one slot", and a status/`confirmed_at` equivalence for `confirmed..packed` (the backend's own tests insert such orders directly).

---

## 7. Indexes and the queries they serve

Rules: every FK has a covering index (lint; the three justified exceptions are immutable status reference columns), partial indexes are used for sparse columns and
`WHERE col IS NOT NULL`, covering `INCLUDE` indexes only where an aggregate can be answered from the index alone. 98 indexes in total (37 behind PK/unique constraints, 61 standalone).

| Index | Serves |
|---|---|
| `ix_products__category_id_status_price` (category_id, status, price_paise, name) | Storefront category page sorted by price; category product counts; FK `products.category_id` |
| `ix_products__price_paise_name` | Storefront/admin price sort and min/max price filter |
| `ix_products__rating_count_name` (rating_count desc, name) | Storefront "popular" sort (the default) |
| `ix_products__status_created_at`, `ix_products__created_at_name` | Admin product list: status filter + newest first; default sort (newest first, no filter) |
| `ix_products__search` (GIN tsvector) | Storefront full-text search |
| `ix_products__{name,sku,slug,material}_trgm` (GIN, only where pg_trgm exists) | Admin and storefront `ILIKE '%text%'` search |
| `uq_products__sku_ci`, `uq_product_variants__product_id_name_ci` | Case-insensitive uniqueness |
| `ix_product_images__product_id_sort_order`, `uq_product_images__product_id_primary` | Image strip per product; one primary image |
| `ix_categories__parent_id` | Category tree, FK |
| `ix_inventory__qty_available`, `ix_inventory__needs_attention` (partial: `stock_status <> 'in'`) | Admin inventory list sorted by availability (the route now sorts on the generated `qty_available`); dashboard low-stock counter and the admin low filter |
| `ix_inventory_movements__product_id_created_at` (product_id, created_at desc, id desc) | Movement history page without a sort step |
| `ix_inventory_movements__order_id`, `..__admin_id` (partial) | FK coverage; "which movements did this order cause" |
| `ix_combo_slots__combo_id_sort_order`, `ix_combo_slots__default_product_id`, `ix_combo_slot_options__product_id` | Combo load; product page "part of these combos"; archive guard in the admin |
| `uq_coupons__code_upper`, `ix_coupon_redemptions__coupon_id_phone`, `ix_coupon_redemptions__order_id` | Coupon lookup by code; per-customer usage limit; cancel flow and coupon analytics |
| `uq_customers__phone` | Customer upsert at checkout |
| `ix_delivery_zone_pincodes__zone_id` | Pincode list of a zone |
| `ix_orders__placed_at` (placed_at desc) INCLUDE (status, payment_status, total_paise, discount_paise, phone) | Admin list newest first; date-range analytics (overview, sales over time) answered index-only |
| `ix_orders__status_placed_at`, `ix_orders__payment_status_placed_at` | Admin filters by status / payment; dashboard counts |
| `ix_orders__phone_placed_at` | Admin phone filter, "orders of this customer", first-order coupon check |
| `ix_orders__visitor_id_placed_at` (partial) | Analytics "visitors without an order" (NOT EXISTS per session) |
| `ix_orders__customer_id`, `ix_orders__zone_id`, `ix_orders__coupon_id` | FK coverage; customer summary |
| `ix_orders__{order_no,customer_name,phone}_trgm` (only where pg_trgm exists) | Admin order search |
| `ix_order_items__order_id` INCLUDE (product_id, qty, line_total_paise) | Order detail; admin list `item_count`; units/revenue analytics without heap access |
| `ix_order_items__product_id`, `ix_order_items__combo_id` | Top products, FK RESTRICT checks |
| `ix_order_status_history__order_id_created_at`, `..__admin_id` | Order timeline; FK |
| `uq_payments__provider_provider_txn_id` (partial), `ix_payments__order_id` | Idempotent webhook upsert; payments of an order |
| `ix_notifications__order_id`, `ix_notifications__status_created_at`, `ix_notifications__provider_sid` (partial) | Order detail; retry queue (queued/failed); Twilio status callback |
| `uq_carts__visitor_id_active` (partial) | One active cart per visitor; `ON CONFLICT (visitor_id) WHERE status = 'active'` upsert |
| `ix_carts__abandoned` (updated_at desc, partial: active and non-empty) | `v_abandoned_carts` and the report; replaces (status, updated_at) |
| `ix_analytics_sessions__started_at` (started_at desc) | Visitors per date range (overview). A covering `INCLUDE (visitor_id)` variant was measured slower on 100k sessions and not adopted |
| `ix_analytics_sessions__visitor_id_last_seen_at` | Ingest hot path: "visitor's session in the last 30 minutes" |
| `ix_analytics_events__event_type_created_at` INCLUDE (visitor_id, product_id) | Funnel, top products by views/clicks/adds, event counts per period (covering) |
| `ix_analytics_events__product_id_event_type_created_at` (partial) | Per-product funnel (`v_product_funnel`), product-views-by-category |
| `ix_analytics_events__category_id_created_at`, `..__combo_id`, `..__order_id` (partial) | Category views; FK coverage at near-zero insert cost (sparse columns) |
| `ix_analytics_events__session_id_created_at` | Session timeline; FK `ON DELETE SET NULL` (see retention) |
| `ix_analytics_events__created_at`, `..__visitor_id_created_at` | Retention scans; per-visitor journeys. The visitor index serves no current query: drop it if `pg_stat_user_indexes.idx_scan` stays 0 in production |
| `ix_audit_log__entity_entity_id_created_at`, `ix_audit_log__created_at`, `..__admin_id` | History of one record; recent activity; FK |
| `ix_import_batches__created_at`, `..__admin_id` | Recent imports list; FK |
| `ix_product_reviews__product_id_status_created_at` | (010) Product page reviews (approved, newest first), admin filter by product, rating recount; FK `product_id` |
| `ix_product_reviews__status_created_at` | (010) Moderation queue by status; featured reviews |
| `uq_product_reviews__customer_id_product_id`, `ix_product_reviews__order_id` (partial) | (010) One review per customer and product; FK coverage for `customer_id` (leading column) and `order_id` |
| `uq_newsletter_subscribers__email`, `..__unsubscribe_token`, `ix_newsletter_subscribers__status_subscribed_at` | (010) Subscribe upsert, unsubscribe by token, admin list and CSV export |
| `uq_orders__invoice_no` | (010) Invoice number uniqueness and lookup |

Indexes removed because a new one covers them: `products_category_idx`, `products_price_idx`, `products_status_idx`, `orders_placed_idx`, `orders_phone_idx`,
`order_items_order_idx`, `inventory_movements_product_idx`, `carts_status_updated_idx`, `analytics_sessions_visitor_idx`,
`analytics_events_type_time_idx`, `analytics_events_product_idx`.

**Trigram search.** `pg_trgm` is a standard Supabase extension (installed into the `extensions` schema when present) but is not bundled with the embedded PGlite.
`004_indexes.sql` therefore installs it only when it is available and otherwise skips the 7 trigram indexes; the app works either way, and below ~20k products / ~100k orders
a sequential scan is fast enough. Verified in `db:check` with PGlite's pg_trgm build: the planner uses the indexes for `ILIKE '%text%'` and `LIKE '%digits%'`.

**What was deliberately not indexed:** `delivery_zones`, `combos`, `categories` listing (single-digit/low-hundreds of rows), `customers.email` (never queried),
`payments.provider_order_id`, `order_items(order_id, ...)` beyond the covering index, `sort_order` columns.

---

## 8. Read models (views)

All views are `WITH (security_invoker = true)`: they run with the caller's privileges and RLS, so Supabase's `anon` / `authenticated` see nothing.
Money columns are paise; `*_pct` has one decimal; dates in reports are India time.

| View | Rows | Purpose |
|---|---|---|
| `v_product_catalog` | product | Product + category + primary image + image/finish counts + stock (`qty_available`, `stock_status`) + `price`, `mrp`, `saving_paise`, `discount_pct`, `is_on_sale`, `is_visible` |
| `v_category_overview` | category | Parent, child count, active/total products, price range |
| `v_combo_overview` | combo | Slot count, units, value of the default selection, saving, `is_available` (same rule as the storefront) |
| `v_inventory_status` | product | on_hand / reserved / available / in-low-out / `needs_attention` / last movement |
| `v_order_summary` | order | Order + customer snapshot + totals + `item_count` + latest payment + last notification state |
| `v_order_detail` | order | `v_order_summary` + address + JSON arrays `items`, `status_history`, `payments`, `notifications` (single-order lookups) |
| `v_customer_summary` | customer | Order counts (live/sold/cancelled), lifetime value, average order value, first/last order |
| `v_customer_account` | customer | `v_customer_summary` + account state, which logins exist and are verified, address / wishlist counts and consent flags (admin customers screen) |
| `v_coupon_performance` | coupon | Lifecycle (`live/scheduled/expired/exhausted/inactive`), redemptions, discount given, revenue, `counter_in_sync` |
| `v_daily_sales` | India-time day | Live and sold orders, revenue (confirmed or later), discounts, pending value, average order value |
| `v_product_funnel` | product | Views, clicks, add-to-carts, add-to-cart rate, units sold (all time) |
| `v_abandoned_carts` | cart | Idle active carts with `idle_minutes` |

The three views that existed in 001 keep their names and first columns (the API reads `v_abandoned_carts`). Two corrections: `v_daily_sales` now groups by **India-time** day
(it grouped by the session-timezone day, i.e. UTC on Supabase, so sales between 00:00 and 05:30 IST landed on the previous day) and its `revenue_paise` follows the admin definition (confirmed or later) instead of
counting unpaid pending orders.

**When to materialise.** Do not yet. Materialise `v_daily_sales` and `v_product_funnel` (daily refresh with `pg_cron`: `REFRESH MATERIALIZED VIEW CONCURRENTLY`, needs a unique index)
once `analytics_events` passes roughly 5-10 million rows, or when the funnel / top-categories endpoints exceed ~300 ms on production. `v_order_summary` and `v_order_detail` should stay live views:
they are read by key or by page, and staleness would be visible to staff.

---

## 9. Security (Supabase)

1. **RLS** is enabled on every table (no policies = deny for everyone except the owner/`postgres` role the backend uses and `service_role`).
2. **No privileges** for `anon`, `authenticated` or `PUBLIC` on any table, view, sequence or function, today (`006` sweeps everything) and tomorrow
   (`ALTER DEFAULT PRIVILEGES ... REVOKE` for the migration role and, where permitted, `supabase_admin`). Supabase's default `GRANT ALL ... TO anon, authenticated` therefore does not apply to new objects.
3. **Views** are `security_invoker`; **functions** are `SECURITY INVOKER` with a pinned `search_path` (`pg_catalog` or `pg_catalog, public`); none is `SECURITY DEFINER`.
4. **Future tables**: the DDL event trigger `trg_ddl__enable_rls` enables RLS on every table created in `public`. Event triggers need extra privilege; where the migration role lacks it
   the migration prints a warning and continues, and `npm run db:lint` (rule `rls`) remains the guard: run it in CI.
5. **Recommended outside the database** (Supabase dashboard): switch off the Data API / PostgREST for this project (the app never uses it), keep the service-role key only on the server,
   and use the **session pooler or direct** connection string for `db:migrate` (the transaction pooler does not support the multi-statement migration files).

`db:check` simulates Supabase (creates `anon`, `authenticated`, `service_role`, installs Supabase-style default grants, applies everything) and asserts that nothing is granted, including to objects created afterwards.

---

**Customer accounts** add no new exposure: the seven new tables have RLS enabled and no policies, no `anon` / `authenticated` grant (006 revokes default privileges), the view is `security_invoker`, the function is `SECURITY INVOKER` with a fixed `search_path`. Secrets are stored only as hashes: bcrypt for passwords, SHA-256 for refresh and reset tokens (random 384 / 256 bit values), HMAC-SHA-256 with a server secret for the 6-digit codes.

## 10. Evolving the schema

* One migration = one file `db/NNN_description.sql`, numbered after the last one, **never edited after it reached production**. Fix mistakes with a new file.
* Each file runs inside one transaction (the runner adds `BEGIN`/`COMMIT`; do not write them). No `CREATE INDEX CONCURRENTLY` (cannot run in a transaction): on a table with more than a million rows
  create the index by hand with `CONCURRENTLY` first, then let the migration's `IF NOT EXISTS` no-op.
* **Additive and idempotent**: `CREATE ... IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, catalog checks before renames/constraints (see how 003/004 do it). Re-applying a file must change nothing; `db:check` proves it by fingerprinting the catalog.
* **Expand, migrate, contract** for anything destructive: add the new column/table, ship code that writes both, backfill, switch reads, and only a later migration drops the old object.
  Never rename a table or column the API uses in one step.
* New CHECK / FK on a populated table: `ADD CONSTRAINT ... NOT VALID` then `VALIDATE CONSTRAINT` (as 003 does), so the lock is short and legacy rows do not abort the deploy.
* New table checklist (lint enforces it): primary key `pk_`, RLS enabled, `created_at timestamptz`, `updated_at` + `trg_<table>_updated` trigger if rows are edited, FK columns indexed, constraints named, `COMMENT` on the table and each column.
  Add its comments to a new migration (`COMMENT ON ...`); do not edit `007`.
* Reference data (statuses, transitions) is changed by migration, together with `src/lib/constants.js`; `db:check` fails if they diverge.
* Before merging: `npm run db:check` (applies everything twice, behaviour tests, upgrade test, lint) and `npm test`.
* Apply: `npm run db:migrate` (records each file in `schema_migrations`; later files only). Local PGlite applies pending files at API start.
  Take a backup or confirm PITR is on before the first run of a new migration in production.

Dropping or re-creating `001`-era objects is not supported: `001` is applied once per database and is not re-runnable after `005` (its `CREATE OR REPLACE VIEW` would try to narrow the views).

---

## 11. Backup, restore, and moving hosts

**Supabase.** Daily backups are included on paid plans; enable **Point-in-Time Recovery** for an RPO of minutes before taking real orders. Restore from the dashboard into a new project, then point `DATABASE_URL` at it.

**Logical backup (works anywhere, also before risky migrations):**

```bash
# dump (use the DIRECT connection string, port 5432; never the transaction pooler)
pg_dump "$DATABASE_URL" --no-owner --no-acl --format=custom --file=videm_$(date +%F).dump
# restore into an empty database of PostgreSQL 15+
createdb videm_restore
pg_restore --no-owner --no-acl --dbname=videm_restore --jobs=4 videm_2025-01-01.dump
```

`--no-owner --no-acl` keeps the dump free of Supabase-specific roles and grants, so it restores on any host. Restoring `schema_migrations` too means `db:migrate` then reports every file as `skip`.
Test a restore quarterly: restore into a scratch database, then compare row counts of `orders`, `order_items`, `payments`, and run the application's `npm start` against it.
Images are **not** in the database (Supabase Storage / `uploads/`): back those up separately.

**Moving to another PostgreSQL host** (managed PostgreSQL, RDS, a VM):

1. Target: PostgreSQL **15 or newer** (`security_invoker` views need 15). No extension is mandatory (`gen_random_uuid()` is core; `pg_trgm` is optional).
2. `pg_dump --no-owner --no-acl` from Supabase, `pg_restore` into the new database. Ask for the `public` schema only.
3. Roles `anon` / `authenticated` do not exist there: the migrations only touch them when they exist, so nothing breaks, and nothing needs them.
4. Set `DATABASE_URL` (and `DATABASE_SSL=disable` only for a local, non-TLS server) in the backend environment. Run `npm run db:migrate`: it should print `skip` for every file.
5. If the new host forbids event triggers, the `trg_ddl__enable_rls` trigger will not be in the dump; keep `npm run db:lint` in CI.
6. Cut over: stop writes (maintenance mode), final dump/restore, switch the connection string, smoke test (`node scripts/smoke.mjs`), re-enable.

---

## 12. Data retention and growth plan

Row sizes are small; only three tables can ever become large. Numbers assume ~2,000 storefront visitors/day x ~25 events (about 1.5M events/month) as the planning case;
scale them with real traffic.

| Table | Growth | Retention | Action |
|---|---|---|---|
| `analytics_events` | ~1.5M rows/month (largest by far) | Keep **13 months** raw (year-over-year comparison); roll up older data to a daily table (`day, event_type, product_id, count, visitors`) before deleting | Purge monthly, events **before** sessions. Partition by month when the table passes ~50M rows or the monthly purge `DELETE` takes minutes |
| `analytics_sessions` | ~100k rows/month | 13 months, same as events | Purge after the events of those sessions |
| `audit_log` | a few thousand/month | **24 months** hot (admin disputes, accounting); archive older rows to cold storage (`COPY ... TO`, object storage) before deleting | Purge yearly; stays small |
| `inventory_movements` | ~10 rows per order | **Forever** (stock/finance ledger) | No action until tens of millions of rows; then partition by year |
| `order_status_history`, `notifications`, `payments`, `orders`, `order_items` | per order | Orders and payments: **keep** (tax/accounting, typically 8 years in India). `notifications`: 12 months | Purge old `notifications` yearly |
| `admin_sessions` | one row per refresh (rotation) | Expired or revoked rows: **30 days** after `expires_at` / `revoked_at` | Purge weekly |
| `customer_sessions` | one row per refresh (rotation) | Expired or revoked rows: **30 days** after `expires_at` / `revoked_at` (kept briefly so token-reuse detection and support questions still work) | Purge weekly |
| `customer_otp_challenges`, `customer_password_resets` | a few per login / reset | **7 days** after `expires_at` | Purge daily or weekly |
| `customer_security_events` | a handful per login, reset or claim | **12 months** (account-takeover investigations), then delete (it carries no personal data, only event names and an IP hash) | Purge monthly |
| `customers` (registered), `customer_addresses`, `wishlist_items` | per customer | While the account exists. Inactive accounts: erase after the period the privacy policy promises (suggest 36 months without login and no open order) with `fn_anonymise_customer` | Review yearly |
| `carts` | one row per cart visit | `converted`/`abandoned`: 90 days | Delete older rows monthly |
| `import_batches` | few | 90 days; a never-applied `validated` batch (holds parsed rows in `summary`) after 7 days | Purge monthly |
| `newsletter_subscribers` | one row per address | Subscribed: while subscribed. Unsubscribed: **12 months** after `unsubscribed_at` (proof of the opt-out), then delete. Erasing a customer deletes the rows of every address they used | Purge monthly |
| `product_reviews` | a few per delivered order | Approved / pending: while the product exists (public content; erasure removes the customer link and name, the text stays as "Anonymous"). Rejected: 12 months | Purge rejected yearly |
| `invoice_counters` | one row per financial year | **Forever** (proves the serial has no gaps); invoice fields live and die with `orders` | None |

**Retention order matters** because `analytics_events.session_id` is `ON DELETE SET NULL`: deleting a session first rewrites all its events and scans the table. Always:

```sql
-- run monthly (psql / pg_cron), in batches if the table is large
delete from analytics_events   where created_at < now() - interval '13 months';
delete from analytics_sessions where started_at < now() - interval '13 months';
delete from carts              where status <> 'active' and updated_at < now() - interval '90 days';
delete from notifications      where created_at < now() - interval '12 months';
delete from import_batches     where created_at < now() - interval '90 days';
delete from admin_sessions    where coalesce(revoked_at, expires_at) < now() - interval '30 days';
delete from customer_sessions  where coalesce(revoked_at, expires_at) < now() - interval '30 days';
delete from customer_otp_challenges  where expires_at < now() - interval '7 days';
delete from customer_password_resets where expires_at < now() - interval '7 days';
delete from customer_security_events where created_at < now() - interval '12 months';
delete from newsletter_subscribers   where status = 'unsubscribed' and unsubscribed_at < now() - interval '12 months';
delete from product_reviews          where status = 'rejected' and updated_at < now() - interval '12 months';
```

**Partitioning `analytics_events` by month** (do this only when needed; it requires a short maintenance window):

```sql
-- 1. new partitioned table: the partition key must be part of the primary key; nothing references analytics_events.id
create table analytics_events_new (like analytics_events including defaults including constraints)
  partition by range (created_at);
alter table analytics_events_new add constraint pk_analytics_events_new primary key (id, created_at);
-- 2. one partition per month (create ahead with pg_cron or pg_partman), copy history in batches, recreate the ix_ indexes on the parent
-- 3. in one transaction: rename analytics_events -> analytics_events_old, analytics_events_new -> analytics_events, rename constraints/indexes to the standard names, re-attach the sequence default
-- 4. retention becomes DROP TABLE of an old partition (instant, no bloat, no SET NULL rewrite: detach/drop partitions of events first, then purge sessions)
```

Foreign keys from a partitioned table to `products`/`categories`/... are supported on PostgreSQL 12+; foreign keys **to** it do not exist. Update `db:lint` expectations (partitions are tables) in the same change.

Monitoring queries worth putting on a dashboard: table sizes (`pg_total_relation_size`), `pg_stat_user_indexes` (`idx_scan = 0` candidates), `pg_stat_user_tables.n_dead_tup` (autovacuum health),
`pg_constraint where not convalidated`, and `select * from v_coupon_performance where not counter_in_sync`.

---

## 13. Tooling and lint rules

`npm run db:lint` applies all migrations to a throw-away in-memory PGlite database and fails on:

| Rule id | Fails when |
|---|---|
| `pk` | a table has no primary key |
| `rls` | a table has row level security disabled |
| `fk-index` | a foreign key has no covering btree index (leading columns = FK columns; partial only for `WHERE col IS NOT NULL`); exceptions are listed with reasons in `FK_INDEX_EXEMPT` |
| `naming` | a PK/FK/unique/check/index/trigger/function/view name breaks the standard, or an identifier is 63 characters (truncation) |
| `comment` | a table, column, view or function has no `COMMENT` |
| `view` | a view is not `security_invoker` |
| `function` | a function is `SECURITY DEFINER` or has no fixed `search_path` |
| `timestamp` | a column (table or view) is `timestamp without time zone` |
| `text-pk` | a text primary key outside the allow-list in `TEXT_PK_ALLOWED` |
| `updated-at` | a table has `updated_at` but no `fn_set_updated_at` trigger |
| `privilege` | `anon`, `authenticated` or `PUBLIC` holds a privilege (checked when those roles exist) |
| `duplicate-index` / `redundant-index` | identical indexes (error) / a leading-prefix index (warning) |
| `index`, `not-valid` | invalid index (error); NOT VALID constraint (warning) |

`npm run db:check` runs the linter as its last step, after: applying everything, re-applying 002-010 (catalog fingerprint must be unchanged), reference data vs `constants.js`,
~230 positive/negative behaviour checks (every new constraint and trigger is asserted to fail with its **own name**), view results, the simulated Supabase role setup, the trigram branch (PGlite with `pg_trgm`),
an **upgrade test** (001 + legacy data, including a row that breaks a new rule, then 003-010) and negative tests proving the linter itself catches each violation class.

## 14. Performance sanity check (`npm run db:perf`)

Method: in-memory PGlite, schema 001 + seed, then a generated dataset of **20,000 products, 50,000 orders (100k lines, payments, redemptions, notifications), 500,000 analytics events,
100,000 sessions, 20,000 carts**. The hot queries copied from `backend/src` are timed (median of 4 runs after a warm-up) before the migration and after `003..007` were applied **on top of that data**
(the upgrade itself took 3.7 s for 003 + 2.5 s for 004 on this dataset, all constraints validated, none left NOT VALID). Re-run with `npm run db:perf` (`-- --small` for a 10-second smoke run).

**PGlite is a single-connection WASM engine, not Supabase.** Absolute milliseconds are meaningless for production; the ratios and the plans (which index a query now uses) are what carry over.
Differences under ~20 % or below ~1.5 ms are noise (some "slower" rows below are exactly that). Tiny tables (the seeded 19 products) never need any of this.

| Query (20k products / 50k orders / 500k events) | Before ms | After ms | Plan after |
|---|---:|---:|---|
| Storefront: all products, sort popular (default) | 21.8 | 1.4 | `ix_products__rating_count_name` |
| Storefront: text search "sofa" | 18.7 | 1.6 | rating index + tsvector/ILIKE filter |
| Storefront: price sort / range / category page | 1.6-2.0 | 1.4-1.8 | `ix_products__price_paise_name`, `ix_products__category_id_status_price` |
| Admin: products list (newest) | 18.1 | 1.0 | `ix_products__created_at_name` |
| Admin: product search name/sku/slug | 19.4 | 1.0 | trigram GIN (needs `pg_trgm`; 18.9 without) |
| Admin: orders free-text search / phone suffix | 37.4 / 6.3 | 2.4 / 0.8 | trigram GIN (38.2 / 7.0 without) |
| Admin: orders newest 20, by status, by payment | 1.0-1.2 | 0.85-0.93 | `ix_orders__placed_at`, `..status_placed_at`, `..payment_status_placed_at` |
| Admin: inventory lowest availability first | 9.1 | 1.7 | `ix_inventory__qty_available` (route now sorts on the generated column) |
| Admin: dashboard low-stock count | 4.6 | 3.5 | `ix_inventory__needs_attention` |
| Analytics: conversion funnel (distinct visitors per step, 30 days) | 91 | 45 | covering `ix_analytics_events__event_type_created_at`, index-only |
| Analytics: top categories (4 correlated subqueries x 8 categories) | 436 | 242 | category / event-type indexes |
| Analytics: top products by views | 22 | 16 | covering index, index-only |
| Analytics: sales over time | 3.1 | 2.4 | `ix_orders__placed_at` covering, index-only |
| Admin dashboard counts by status, recent 10, orders of a phone, product detail by slug, coupon performance | 0.2-5.6 | same | already indexed in 001; unchanged |
| Reporting: `v_product_funnel` (all time) | 64 | 92 | slower: the view now also computes units sold (extra join over 100k lines) |
| Reporting: `v_daily_sales` (all time) | 21 | 26 | slower: India-time day + status join (correctness fix) |

**Write path (the honest cost).** Inserting 20,000 events in one transaction took 218 ms before and 363 ms after (+67 %, about +7 microseconds per event). Cost per `analytics_events` index
(time saved when it is absent): covering `event_type_created_at` 71 ms, `product_id_event_type_created_at` 35 ms, `visitor_id_created_at` 33 ms (existing, serves no current query), `session_id_created_at` 18 ms,
the three sparse partial indexes 12 / 4 / 0 ms. The API inserts at most a few dozen events per request, so this is tens of microseconds per request; if ingestion ever becomes the bottleneck, drop `ix_analytics_events__visitor_id_created_at` first, then
`..session_id_created_at` (and exempt that FK in the linter, deleting events before sessions as the retention plan already requires).

Not improved, by design or because it needs a query change: `related products` (22 ms, orders by a boolean expression over all products: rewrite as same-category + fallback `UNION ALL` if the catalogue grows),
`top products by units sold` (aggregation over order lines, needs a materialised/rolled-up table beyond ~1M lines), admin inventory/product filters that use `coalesce(...)` over a LEFT JOIN.

---

## 15. Customer accounts (008-009, 012)

### Model

`customers` stays the **person / contact record**. A *guest* row is still created from the checkout form (unique by phone among guests, no credentials). A *registered* customer is the same table with
`account_status = 'active'`, `registered_at` set, and rows in `customer_identities`:

| Identity `kind` | Identifier | Secret | Proof of ownership |
|---|---|---|---|
| `email` | lower-case e-mail, unique | bcrypt `password_hash` | `verified_at` is set when a password-reset link sent to that address is used (a mailer / e-mail verification flow can set it earlier) |
| `phone` | 10-digit mobile, unique | none (OTP) | `verified_at` is set when a 6-digit code sent to the number is entered (`customer_otp_challenges`) |

A customer has at most one identity of each kind. **`admin_users` is untouched and never mixed in**: separate tables, separate JWT secret and audience.

Google identities are stored separately in `customer_google_identities`: one per customer, unique stable Google `sub`, and the verified lower-case e-mail observed when linked. The API verifies each ID credential's signature, issuer, expiry, verified e-mail and audience against `GOOGLE_CLIENT_ID`; ID credentials and client secrets are never persisted. A verified Google e-mail can link the matching e-mail/password account; existing password sign-in and password-reset flows remain available. A new Google customer must provide a phone number for delivery contact before an account/session is created. Google login is recorded as `customer_sessions.auth_method = 'google'`.

`account_status`: `guest` (contact row) -> `active` (registered) <-> `deactivated` (admin block, sessions revoked) -> `anonymised` (erased). `ck_customers__lifecycle` ties the status to `registered_at`, `deactivated_at` and `anonymised_at`.

**Why the phone uniqueness moved.** `uq_customers__phone` was unique for all rows. A person who registers with a phone number that already has guest orders must NOT inherit that history, so registered rows do not share the guest row. Uniqueness now applies to guest rows
(`uq_customers__phone_guest`, partial); the guest upsert uses `ON CONFLICT (phone) WHERE account_status = 'guest'`. Ownership of a number by an account is the unique verified `customer_identities` row, not the contact column.

### Guest orders and accounts

`orders.customer_id` points at the guest row for guest orders and at the account for logged-in orders. **Claiming** (`POST /api/me/orders/claim`) rewrites `customer_id` (and `coupon_redemptions.customer_id`) for guest orders whose `phone` equals a **verified** phone identity of the account or whose `email`
equals a **verified** e-mail/password identity or a Google-verified e-mail. It never moves an order that already belongs to another registered account, and never works from an unverified contact phone. Coupon rules that are "per customer" (first order only, per-customer limit) look at `customer_id` **and** the phone, so neither
registering nor typing another phone at checkout creates a second first order.

### Sessions and codes

* **Access token**: JWT (HS256, 15 minutes) with `aud = videm-customer`, its own secret (`CUSTOMER_JWT_SECRET`, derived from `JWT_SECRET` when unset) and a `fam` claim = `customer_sessions.family_id`. A request is accepted only while that family has a live row (not rotated, not revoked, not expired) and the customer is `active`, so logout, password change and deactivation take effect immediately.
* **Refresh token**: 48 random bytes, stored as SHA-256 in `customer_sessions.token_hash` for 7 days. Each refresh marks the row `rotated_at` and inserts the next row of the same family. Presenting a rotated token again revokes the whole family (`revoked_reason = 'reuse_detected'`).
* **Google sign-in**: verified by the backend with `GOOGLE_CLIENT_ID`; session and refresh-token protections are identical to password/OTP login.
* **OTP**: `customer_otp_challenges` stores `HMAC-SHA256(secret, id:code)`, `expires_at` (5 minutes), `attempts` / `max_attempts` (5, incremented atomically before the comparison) and `consumed_at`. A new request consumes older codes. Throttles are derived from the same table: one code per number per 60 s, 5 per number per hour.
* **Reset**: `customer_password_resets` stores the SHA-256 of a 256-bit token, 30 minutes, `used_at` for single use (a newer request supersedes older tokens).
* **Trail**: `customer_security_events` is append-only (trigger) and carries event names, a salted IP hash and counts, never secrets.

## 17. Admin sessions (015)

Admin identities remain in `admin_users`; each password or verified Google login creates an independent `admin_sessions` family. Access JWTs expire after 15 minutes and carry that family ID. Middleware accepts one only while the family has a current, unexpired refresh-token row, so logout, password changes and refresh-token reuse revoke outstanding access tokens immediately.

The 48-byte refresh token is stored only as a SHA-256 hash and delivered in the HttpOnly `vg_admin_rt` cookie (`SameSite=Strict; Path=/api/admin/auth`, 7 days). Refresh rotates the token; replaying a previous generation revokes the family. Refresh/logout require `X-VG-Client: admin` and an allowed `Origin` when present. The table has RLS enabled, no browser-role grants, and no token value is logged or returned in JSON.

### Erasing a customer (GDPR-style request, "right to erasure")

Orders, payments and stock history are accounting records (typically retained 8 years in India) and are **not** deleted. Everything that identifies or authenticates the person is. Procedure:

```sql
-- 1. look at what will happen (one customer, by id; find it with GET /api/admin/customers?q=...)
select * from v_customer_account where customer_id = '<uuid>';

-- 2a. erase the account data, keep the order snapshots (default; lawful basis: accounting retention)
select fn_anonymise_customer('<uuid>');

-- 2b. ...or, when the request must also reach the orders (after the retention period, or a court / regulator asks):
select fn_anonymise_customer('<uuid>', true);
```

What `fn_anonymise_customer(id, redact_orders)` does, in one transaction: deletes the customer's password/phone and Google identities, sessions, OTP challenges, reset tokens, saved addresses and wishlist; detaches carts (`carts.customer_id = null`); blanks the `customers` row
(`name = 'Erased customer'`, `email = null`, `phone = 'erased-<id>'`, consent withdrawn, `account_status = 'anonymised'`, `anonymised_at = now()`). With `redact_orders = true` it also replaces name, phone, e-mail and address text on the customer's orders (`'Erased customer'`, `6000000000`, `null`, `'Erased'`),
clears the WhatsApp notification payloads and the coupon-redemption phone. Amounts, lines, statuses and stock movements stay. Limits to be aware of: guest orders that were never claimed are linked to a *guest* row, not to the account, so erase that guest row too
(`select id from customers where phone = '<number>'`), and back-ups keep the data until they expire. After erasing: also delete the person from any WhatsApp / marketing tool. The same procedure covers "export my data": run the `GET /api/admin/customers/:id` detail plus the order list.

**Since 010** the function also unlinks the person's reviews (`customer_id = null`, `author_name = 'Anonymous'`; text and rating stay published, so product ratings do not change) and deletes the `newsletter_subscribers` rows of every e-mail address they used (account, sign-in identities, orders; collected before those rows are blanked). **Since 012**, it also removes the Google identity and includes its verified e-mail when cleaning up newsletter records.
The owner can run it from the admin: `POST /api/admin/customers/:id/erase { "confirm": "ERASE" }` (owner role only; `409 OPEN_ORDERS` with the order numbers while any order is not delivered / cancelled / refunded; `409 CUSTOMER_ERASED` when already erased; audit-logged without personal data). The API never passes `redact_orders = true`; that stays a manual SQL decision.

### Operational notes

* No customer table is ever hard-deleted by the API. `deactivated` is reversible, `anonymised` is not.
* `customers.whatsapp_opt_in` (default true: the number was given to receive order updates) suppresses order notifications when false; `marketing_opt_in` (default false) is reserved for future promotional sends. Both carry a `_at` timestamp of the customer's last change.
* Password hashes use the same bcrypt cost as the admin accounts (`BCRYPT_COST`).

## 16. Reviews, newsletter and GST invoices (010)

### Reviews

* Who can review: a registered customer with a **delivered** order that contains the product, as a product line or as a piece of a combo (`order_items.config[].productId`), while the product is active. One review per customer and product; `order_id` records the order that made it eligible. The API checks eligibility; the database guards the shape.
* Moderation: `pending` -> `approved` / `rejected` (and back). Only `approved` rows are public. `reject_reason` only on rejected rows (cleared otherwise); the shop reply (`reply_body`, `replied_at`) is public.
* Rating cache: `trg_product_reviews__sync_rating` (after insert / delete / update of status, rating or product) locks the product row (`FOR UPDATE`, so two concurrent moderations cannot both write a stale count) and recounts `rating_avg` (2 decimals) and `rating_count` from approved rows. The seed and its generator no longer write ratings.
* `author_name` is a snapshot ("First L.") taken at submission, so later profile edits do not rewrite published reviews; erasure replaces it with "Anonymous".

### Newsletter

Single opt-in (as the phase 3 plan specifies): `newsletter_subscribers`, one row per lower-case address. The public endpoint answers the same for new and known addresses. Each row has a random 256-bit `unsubscribe_token` for the unsubscribe link;
unsubscribing keeps the row (status + `unsubscribed_at`) as proof of the opt-out, re-subscribing reactivates the same row and token. The admin CSV export neutralises formula-looking cells.

### GST invoices

* Number: `<prefix>/<financial year>/<serial>`, e.g. `VG/2026-27/00001`. The prefix (1-2 characters, `invoice.invoicePrefix`, default `VG`) keeps the number within GST's 16-character limit; the financial year runs April-March in India time (`Asia/Kolkata`).
* Issued in the **same transaction** that first moves an order to `confirmed` (`services/orderStatus.js` -> `services/invoices.js`):
  `insert into invoice_counters ... on conflict (fy_start_year) do update set last_seq = last_seq + 1 returning last_seq`. The row lock serialises concurrent confirmations and a rolled-back confirmation rolls its number back too, so the serial has **no gaps**.
  Cancelling or refunding later keeps the number (a credit note, if the accountant wants one, is outside the system).
* `orders.invoice_snapshot` freezes the seller block and each line's HSN code / GST rate at issue (product values, else the setting defaults `9403` / 18 %). Amounts come from the frozen order lines: prices are GST-inclusive; the coupon discount is spread over the lines pro rata
  (largest remainder, to the paisa); each line's net amount is split into taxable value + CGST/SGST (seller and buyer in the same state, or either state unknown) or IGST; shipping is taxed at the default rate. Totals equal the order total to the paisa.
* No backfill: orders confirmed before 010 have no number; their invoice endpoints answer `409 INVOICE_NOT_AVAILABLE`.
* **Before go-live:** orders confirmed while testing consume serial numbers. Either keep them (the serial is still gapless) or, before the first real order, delete those test orders (or clear their `invoice_no / invoice_date / invoice_snapshot` together) **and then** `update invoice_counters set last_seq = 0 where fy_start_year = <year>`, never the other way round (duplicate numbers would be refused by `uq_orders__invoice_no` at the next confirmation).
  The HSN codes and rates (defaults and per product) must be confirmed by the shop's accountant; every invoice prints that note.
