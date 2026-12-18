-- =====================================================================
-- 007 · Documentation inside the database
--
-- COMMENT ON for every table, every column and every view. One line per object in the form
--     table|description                 (table or view)
--     table.column|description          (column)
-- Conventions repeated here because they matter when reading a column:
--   *_paise = integer paise (1 rupee = 100 paise), never a float;  *_at = timestamptz (UTC);  nullable = "unknown / not set".
-- A name that does not exist makes this migration fail, so the list can never drift from the schema unnoticed.
-- Idempotent (COMMENT simply overwrites).
-- =====================================================================
do $mig$
declare
  line text;
  obj text;
  txt text;
  tbl text;
  col text;
begin
  for line in select l from regexp_split_to_table($doc$
-- ============ administration ============
admin_users|Back-office staff accounts (owner, admin, staff). Customers have no accounts; they are identified by mobile number.
admin_users.id|Primary key (uuid).
admin_users.email|Login e-mail. Unique case-insensitively (uq_admin_users__email_lower).
admin_users.password_hash|bcrypt hash of the password. Never returned by the API.
admin_users.name|Display name shown in audit trails and order history.
admin_users.role|Permission level: owner, admin or staff.
admin_users.is_active|false disables the login without deleting the history that references the user.
admin_users.failed_logins|Consecutive failed login attempts; reset on success. Drives the temporary lock.
admin_users.locked_until|Login refused until this instant (brute-force protection). Null = not locked.
admin_users.last_login_at|Time of the last successful login. Null = never logged in.
admin_users.created_at|Row creation time (UTC).
admin_users.updated_at|Last modification time (UTC), maintained by trigger.
audit_log|Append-only trail of every admin write (who, what, on which entity, with which change).
audit_log.id|Primary key (bigserial, chronological).
audit_log.admin_id|Admin who performed the action. Set null if that admin account is ever deleted.
audit_log.action|Dotted action name such as product.update, order.status, coupon.create.
audit_log.entity|Kind of record the action touched (product, order, coupon, settings, ...).
audit_log.entity_id|Identifier of the touched record as text (polymorphic: uuid, pincode or null), so it has no foreign key.
audit_log.diff|JSON of the submitted change or the relevant values. Never contains secrets.
audit_log.ip|Request IP address of the admin at the time of the action.
audit_log.created_at|When the action happened (UTC).
settings|Key/value store for small store-wide configuration (store name, delivery options, showroom details).
settings.key|Setting name: lowercase letters, digits, dot, dash, underscore (max 49 chars).
settings.value|Any JSON value (an object for most keys; JSON null is a valid stored value).
settings.updated_at|Last modification time (UTC), maintained by trigger.
schema_migrations|Bookkeeping of applied db/NNN_*.sql files, written by scripts/migrate.js and src/db/index.js.
schema_migrations.name|File name of the applied migration, e.g. 003_hardening.sql.
schema_migrations.applied_at|When the migration (or seed) was last applied.
import_batches|One bulk CSV upload (products, stock, prices or images): validation result and, once applied, its outcome.
import_batches.id|Primary key (uuid).
import_batches.admin_id|Admin who uploaded the file. Set null if the account is deleted.
import_batches.kind|What the file updates: products, stock, prices or images.
import_batches.filename|Original file name (max 200 chars).
import_batches.status|validated (waiting for confirmation), applied, failed or rolled_back.
import_batches.total_rows|Number of data rows in the file.
import_batches.ok_rows|Rows that passed validation.
import_batches.error_rows|Rows rejected by validation (ok_rows + error_rows <= total_rows).
import_batches.errors|JSON array of {row, field, message}; truncated to the first 200 problems.
import_batches.summary|JSON object. While validated it holds the parsed rows to apply; after apply it holds the counts (created, updated, ...).
import_batches.created_at|Upload time (UTC).
import_batches.applied_at|When the batch was applied. Required when status = applied.

-- ============ reference data ============
order_statuses|Reference list of order lifecycle states (single source of truth; mirrors ORDER_STATUSES in src/lib/constants.js).
order_statuses.code|Stable machine name stored in orders.status, e.g. pending_payment.
order_statuses.label|Human label for dashboards.
order_statuses.description|What the status means operationally.
order_statuses.sort_order|Display order along the happy path.
order_statuses.is_live|true while the order counts as an order; false for cancelled and refunded.
order_statuses.is_sold|true once stock has been converted from reserved to sold and revenue is recognised (confirmed through delivered).
order_statuses.notify_template|WhatsApp template queued when an order enters this status. Null = no message.
order_status_transitions|Legal moves of the order state machine (mirrors TRANSITIONS in src/lib/constants.js). Enforced by trg_orders__guard_status.
order_status_transitions.from_status|Status the order is leaving.
order_status_transitions.to_status|Status the order may move to.
payment_statuses|Reference list of order payment states (mirrors PAYMENT_STATUSES in src/lib/constants.js).
payment_statuses.code|Stable machine name stored in orders.payment_status.
payment_statuses.label|Human label for dashboards.
payment_statuses.description|What the status means.
payment_statuses.sort_order|Display order.

-- ============ catalogue ============
categories|Product categories, optionally nested (parent_id). Cycles are rejected by trigger.
categories.id|Primary key (uuid).
categories.parent_id|Parent category; null for a top-level category. Set null when the parent is deleted.
categories.slug|URL slug: lowercase letters, digits and single hyphens; unique.
categories.name|Display name.
categories.description|Short description for the category page.
categories.kind|Illustration type used until real photos exist (sofa, bed, table, ...).
categories.tone|Illustration colour as #rrggbb.
categories.image_url|Category banner image URL (http/https).
categories.sort_order|Manual order within the storefront menu (ascending).
categories.is_active|false hides the category and its products from the storefront.
categories.meta_title|SEO title override.
categories.meta_description|SEO description override.
categories.created_at|Row creation time (UTC).
categories.updated_at|Last modification time (UTC), maintained by trigger.
products|Sellable catalogue items. Each product belongs to exactly one category. Never deleted once sold: archive instead.
products.id|Primary key (uuid).
products.sku|Stock keeping unit shown to staff, 2-40 chars [A-Za-z0-9._-]; unique (also case-insensitively).
products.slug|URL slug: lowercase letters, digits and single hyphens; unique.
products.name|Display name.
products.description|Long description (max 5000 chars). Included in full-text search.
products.category_id|Owning category. Restrict: a category with products cannot be deleted.
products.material|Material line shown on cards, e.g. Sheesham wood. Included in search.
products.kind|Illustration type used until real photos exist.
products.tone|Illustration colour as #rrggbb.
products.price_paise|Current selling price in paise.
products.mrp_paise|Printed maximum retail price in paise; must be >= price_paise. The gap is the displayed discount.
products.tag|Short marketing badge such as New or Bestseller (max 30 chars).
products.status|draft (not visible), active (sold) or archived (hidden, kept for history).
products.specs|JSON object of free-form specifications (dimensions, weight, warranty, assembly).
products.rating_avg|Average rating 0-5 shown on cards. Editorial value until a reviews module exists.
products.rating_count|Number of ratings behind rating_avg; also the "popular" sort key.
products.meta_title|SEO title override.
products.meta_description|SEO description override.
products.search|Generated tsvector over name, material and description for full-text search (GIN indexed).
products.created_at|Row creation time (UTC).
products.updated_at|Last modification time (UTC), maintained by trigger.
product_images|Images of a product (URLs in Supabase Storage / CDN). At most one primary image per product.
product_images.id|Primary key (uuid).
product_images.product_id|Owning product. Cascade: images disappear with the product.
product_images.url|Public image URL (max 2048 chars).
product_images.alt|Alternative text for accessibility and SEO.
product_images.sort_order|Gallery order (ascending).
product_images.is_primary|true for the cover image; unique per product.
product_images.created_at|Upload time (UTC).
product_variants|Finishes / colours of a product (the storefront calls them finishes). A variant changes the price by price_delta_paise.
product_variants.id|Primary key (uuid).
product_variants.product_id|Owning product. Cascade.
product_variants.name|Finish name, unique per product (also case-insensitively).
product_variants.swatch_hex|Swatch colour as #rrggbb. Null = no swatch.
product_variants.price_delta_paise|Price difference versus the product price in paise; may be negative.
product_variants.sort_order|Display order (ascending).
product_variants.is_active|false hides the finish from new carts.
inventory|Stock counters, one row per product.
inventory.product_id|Primary key and foreign key to products. Cascade.
inventory.qty_on_hand|Physical units owned (including units reserved for unpaid orders).
inventory.qty_reserved|Units held for orders awaiting payment. May exceed on_hand only when allow_backorder is true.
inventory.low_stock_threshold|Available quantity at or below which the product is flagged low.
inventory.allow_backorder|true = keep selling at zero availability (made to order).
inventory.updated_at|Last modification time (UTC), maintained by trigger.
inventory.qty_available|Generated: max(qty_on_hand - qty_reserved, 0), what the storefront can sell.
inventory.stock_status|Generated: out (nothing available and no backorder), low (available <= threshold) or in.
inventory_movements|Append-only stock ledger: every change of the inventory counters with its reason.
inventory_movements.id|Primary key (bigserial, chronological).
inventory_movements.product_id|Product whose counters moved. Cascade.
inventory_movements.delta|Signed units. reserve/release move qty_reserved; sale/return/restock/adjustment/import/initial move qty_on_hand. Never 0.
inventory_movements.reason|initial, restock, adjustment, reserve, release, sale, return or import.
inventory_movements.order_id|Order that caused the movement (reserve, release, sale, return). Null for manual movements. Set null if the order is deleted.
inventory_movements.admin_id|Admin who made a manual movement. Null for system movements.
inventory_movements.note|Free-text explanation (max 500 chars).
inventory_movements.created_at|When the movement was recorded (UTC).

-- ============ combos ============
combos|Room bundles with a base price; customers may swap slot products within the allowed options.
combos.id|Primary key (uuid).
combos.slug|URL slug; unique.
combos.name|Display name.
combos.room|Room the bundle furnishes (Living room, Bedroom, ...).
combos.blurb|Marketing description.
combos.image_url|Hero image URL.
combos.base_price_paise|Price in paise when every slot uses its default product. Final price = base + sum((chosen - default) * slot qty), computed server-side.
combos.mrp_paise|Printed price in paise of the default selection; must be >= base_price_paise.
combos.status|draft, active or archived.
combos.sort_order|Display order (ascending).
combos.meta_title|SEO title override.
combos.meta_description|SEO description override.
combos.created_at|Row creation time (UTC).
combos.updated_at|Last modification time (UTC), maintained by trigger.
combo_slots|A position inside a combo (Sofa, Coffee table, ...) with its default product and quantity.
combo_slots.id|Primary key (uuid).
combo_slots.combo_id|Owning combo. Cascade.
combo_slots.label|Slot label shown to the customer.
combo_slots.default_product_id|Product used in the base price. Must also be one of the slot options (checked at commit). Restrict.
combo_slots.qty|Units of the chosen product per combo unit (>= 1).
combo_slots.sort_order|Display order (ascending).
combo_slot_options|Products a customer may pick for a slot (includes the default product).
combo_slot_options.slot_id|Slot the option belongs to. Cascade.
combo_slot_options.product_id|Eligible product. Restrict.
combo_slot_options.sort_order|Display order (ascending).

-- ============ coupons ============
coupons|Discount codes with validity window, limits and optional scoping rules.
coupons.id|Primary key (uuid).
coupons.code|Code typed by the customer, 3-30 chars [A-Za-z0-9_-]; unique case-insensitively.
coupons.description|Short text shown with the offer.
coupons.discount_type|percent (value is 1-100) or fixed (value is paise).
coupons.value|Percent for percent coupons, paise for fixed coupons. Always > 0.
coupons.min_subtotal_paise|Minimum cart subtotal in paise (0 = none).
coupons.max_discount_paise|Cap on the discount in paise. Null = no cap.
coupons.starts_at|Coupon becomes valid at this instant. Null = valid immediately.
coupons.ends_at|Coupon stops being valid at this instant. Null = no expiry.
coupons.usage_limit_total|Maximum redemptions overall. Null = unlimited.
coupons.usage_limit_per_customer|Maximum redemptions per mobile number. Null = unlimited.
coupons.first_order_only|true = only customers without an earlier live order.
coupons.rules|JSON object of scoping rules: categories[slug], products[sku], combos[slug], excludeSale (boolean).
coupons.used_count|Number of live orders that redeemed the code (counter kept with coupon_redemptions).
coupons.is_active|false disables the code (codes are deactivated, not deleted).
coupons.created_at|Row creation time (UTC).
coupons.updated_at|Last modification time (UTC), maintained by trigger.
coupon_redemptions|One row per order that used a coupon (financial record; restrict on coupon delete). Removed when the order is cancelled.
coupon_redemptions.id|Primary key (uuid).
coupon_redemptions.coupon_id|Redeemed coupon. Restrict.
coupon_redemptions.order_id|Order that used it. Cascade. Unique together with coupon_id.
coupon_redemptions.phone|Customer mobile number (10 digits), used for per-customer limits.
coupon_redemptions.discount_paise|Discount granted in paise.
coupon_redemptions.created_at|Redemption time (UTC).

-- ============ delivery ============
delivery_zones|Delivery regions with charge and lead time. Unmapped pincodes are treated as the outside zone.
delivery_zones.id|Primary key (uuid).
delivery_zones.name|Zone name shown to the customer.
delivery_zones.zone_type|within (flat charge, free above a threshold) or outside (charge confirmed by the team).
delivery_zones.radius_km|Distance covered from the showroom in km. Informational.
delivery_zones.charge_paise|Delivery charge in paise for a within zone.
delivery_zones.free_above_paise|Cart subtotal in paise at which delivery becomes free. Null = never free.
delivery_zones.est_days_min|Earliest delivery estimate in days.
delivery_zones.est_days_max|Latest delivery estimate in days (>= est_days_min).
delivery_zones.is_serviceable|false = orders for this zone are refused.
delivery_zones.notes|Internal or customer-facing note.
delivery_zones.sort_order|Order in which zones are considered (ascending).
delivery_zones.is_active|false disables the zone (zones are deactivated, not deleted).
delivery_zones.created_at|Row creation time (UTC).
delivery_zones.updated_at|Last modification time (UTC), maintained by trigger.
delivery_zone_pincodes|Mapping of 6-digit Indian pincodes to a delivery zone; a pincode maps to at most one zone.
delivery_zone_pincodes.pincode|6-digit pincode (first digit 1-9). Natural primary key.
delivery_zone_pincodes.zone_id|Zone the pincode belongs to. Cascade.

-- ============ customers & orders ============
customers|People who ordered, identified by mobile number (no login). Details are refreshed on each order.
customers.id|Primary key (uuid).
customers.name|Name given at the latest order.
customers.phone|10-digit Indian mobile number starting 6-9. Unique natural identifier.
customers.email|Optional e-mail (validated format).
customers.created_at|First order time (UTC).
customers.updated_at|Last modification time (UTC), maintained by trigger.
orders|Customer orders. Customer, address and coupon fields are deliberate snapshots so history stays correct when master data changes.
orders.id|Primary key (uuid).
orders.order_no|Customer-facing number VG-YYYYMMDD-XXXX (date in India time + 4 random characters); unique.
orders.customer_id|Link to the customer. Set null if the customer row is deleted (the snapshot columns remain).
orders.customer_name|Snapshot: name at order time.
orders.phone|Snapshot: 10-digit mobile number at order time; used to look the order up.
orders.email|Snapshot: e-mail at order time. Null = none given.
orders.address_line1|Snapshot: delivery address line 1.
orders.address_line2|Snapshot: delivery address line 2.
orders.landmark|Snapshot: landmark near the address.
orders.city|Snapshot: city.
orders.state|Snapshot: Indian state or union territory.
orders.pincode|Snapshot: 6-digit pincode.
orders.zone_id|Delivery zone used for the quote. Set null if the zone is deleted.
orders.zone_type|Snapshot of the zone type (within or outside) at order time.
orders.notes|Customer notes (max 1000 chars).
orders.subtotal_paise|Sum of the line totals in paise (equals the sum of order_items.line_total_paise, checked at commit).
orders.discount_paise|Coupon discount in paise; never above the subtotal.
orders.coupon_id|Coupon redeemed. Set null if the coupon is deleted.
orders.coupon_code|Snapshot of the coupon code. Required when discount_paise > 0.
orders.shipping_paise|Delivery charge in paise. NULL = to be confirmed by the team (outside zone), counted as 0 in the total.
orders.total_paise|subtotal - discount + coalesce(shipping, 0); enforced by ck_orders__total_arithmetic.
orders.status|Lifecycle state (foreign key to order_statuses). Moves only along order_status_transitions.
orders.payment_status|Payment state (foreign key to payment_statuses), independent of status.
orders.delivery_date|Promised delivery date (calendar date, India). Null = not scheduled.
orders.delivery_note|Staff-only note (driver, slot, ...).
orders.visitor_id|Anonymous browser id linking the order to analytics and the cart. Not a person.
orders.placed_at|When the order was placed (UTC).
orders.confirmed_at|When the order first reached confirmed. Null = never confirmed.
orders.delivered_at|When the order was delivered. Required when status = delivered.
orders.cancelled_at|When the order was cancelled. Required when status = cancelled.
orders.created_at|Row creation time (UTC).
orders.updated_at|Last modification time (UTC), maintained by trigger.
order_items|Lines of an order: a product or a combo (item_type). Name, price and configuration are snapshots at purchase time.
order_items.id|Primary key (uuid).
order_items.order_id|Owning order. Cascade.
order_items.item_type|product or combo; decides which of product_id / combo_id is set.
order_items.product_id|Sold product (item_type = product), null for combos. Restrict: sold products can only be archived.
order_items.combo_id|Sold combo (item_type = combo), null for products. Restrict.
order_items.name|Snapshot of the product or combo name.
order_items.meta|Snapshot of the secondary line (material and finish, or Room combo).
order_items.finish|Snapshot of the chosen finish name. Null = none.
order_items.qty|Units ordered (>= 1).
order_items.unit_price_paise|Price per unit in paise at purchase time (including finish delta or combo swaps).
order_items.line_total_paise|qty * unit_price_paise (enforced).
order_items.config|Combos only: JSON array [{slotId, slot, productId, name, qty, unitPaise, deltaPaise}] describing the chosen products; null for products. Drives stock movements.
order_status_history|Append-only log of every status change of an order.
order_status_history.id|Primary key (bigserial, chronological).
order_status_history.order_id|Order whose status changed. Cascade.
order_status_history.from_status|Previous status. Null for the first row (order placed).
order_status_history.to_status|New status. (from_status, to_status) must be a legal transition.
order_status_history.note|Optional reason or comment.
order_status_history.admin_id|Admin who made the change. Null for system or customer actions.
order_status_history.created_at|When the change happened (UTC).

-- ============ payments & notifications ============
payments|Payment attempts and outcomes per order (Juspay). Financial record: orders with payments cannot be deleted.
payments.id|Primary key (uuid).
payments.order_id|Paid order. Restrict.
payments.provider|Payment provider name, juspay by default.
payments.provider_order_id|Provider's order reference.
payments.provider_txn_id|Provider's transaction id. Unique per provider, which makes webhook processing idempotent.
payments.amount_paise|Amount in paise.
payments.status|created, pending, success, failed, refunded or partially_refunded.
payments.method|Payment method reported by the provider (UPI, card, ...).
payments.raw|JSON object with the provider payload for reconciliation. Contains no card data.
payments.created_at|Row creation time (UTC).
payments.updated_at|Last modification time (UTC), maintained by trigger.
notifications|Outbound customer messages (WhatsApp, SMS, e-mail) and their delivery state.
notifications.id|Primary key (uuid).
notifications.order_id|Related order. Cascade. Null for non-order messages.
notifications.channel|whatsapp, sms or email.
notifications.template|Template key such as order_confirmed or out_for_delivery.
notifications.to_phone|Recipient mobile number (10 digits for WhatsApp).
notifications.status|queued, sent, delivered, read or failed.
notifications.provider_sid|Provider's message id (Twilio SID); used by the status callback.
notifications.error|Failure description without secrets.
notifications.payload|JSON object with the values used to render the message.
notifications.attempts|Number of send attempts.
notifications.created_at|Row creation time (UTC).
notifications.updated_at|Last modification time (UTC), maintained by trigger.

-- ============ carts & analytics ============
carts|Server-side mirror of a visitor's cart, kept for abandoned-cart analytics. At most one active cart per visitor.
carts.id|Primary key (uuid).
carts.visitor_id|Anonymous browser id (8-64 chars [A-Za-z0-9_-]).
carts.items|JSON array of cart lines (ids, finish, picks, qty). Prices are never stored here.
carts.item_count|Total units in the cart (derived from items).
carts.subtotal_paise|Server-computed subtotal in paise at the last sync.
carts.status|active, converted (became an order) or abandoned.
carts.order_id|Order created from this cart. Set null if the order is deleted.
carts.created_at|Row creation time (UTC).
carts.updated_at|Last change time (UTC); idle time drives the abandoned-cart report.
analytics_sessions|A visit: a burst of events from one visitor (new session after 30 minutes idle). First-party, no raw IP.
analytics_sessions.id|Primary key (uuid).
analytics_sessions.visitor_id|Anonymous browser id.
analytics_sessions.started_at|Session start (UTC).
analytics_sessions.last_seen_at|Time of the latest event of the session (>= started_at).
analytics_sessions.device|mobile, tablet or desktop (reduced from the user agent; the user agent itself is not stored).
analytics_sessions.referrer|Referrer origin and path without query string.
analytics_sessions.utm_source|utm_source campaign parameter.
analytics_sessions.utm_medium|utm_medium campaign parameter.
analytics_sessions.utm_campaign|utm_campaign campaign parameter.
analytics_sessions.landing_path|Path of the first page, without query string.
analytics_sessions.ip_hash|Salted SHA-256 prefix (32 hex chars) of the IP address; the raw IP is never stored.
analytics_events|Append-only storefront event stream (views, clicks, cart and checkout steps). Highest-volume table; see the retention plan.
analytics_events.id|Primary key (bigserial, chronological).
analytics_events.session_id|Session the event belongs to. Set null if the session is purged. Retention must delete events before their sessions.
analytics_events.visitor_id|Anonymous browser id (repeated from the session so funnels can count visitors from the index alone).
analytics_events.event_type|page_view, product_view, product_click, category_view, combo_view, search, add_to_cart, remove_from_cart, begin_checkout, coupon_applied, order_placed or wishlist_add.
analytics_events.product_id|Product concerned. Set null if the product is deleted.
analytics_events.category_id|Category concerned. Set null if deleted.
analytics_events.combo_id|Combo concerned. Set null if deleted.
analytics_events.order_id|Order concerned (order_placed). Set null if deleted.
analytics_events.path|Page path without query string (max 300 chars).
analytics_events.props|JSON object of small extra properties (at most 10 keys, never personal data).
analytics_events.created_at|Event time (UTC).
$doc$, E'\n') as l loop
    line := btrim(line);
    continue when line = '' or line like '--%';
    obj := split_part(line, '|', 1);
    txt := substr(line, strpos(line, '|') + 1);
    tbl := split_part(obj, '.', 1);
    col := nullif(split_part(obj, '.', 2), '');
    if col is null then
      execute format('comment on table public.%I is %L', tbl, txt);
    else
      execute format('comment on column public.%I.%I is %L', tbl, col, txt);
    end if;
  end loop;

  -- views (columns are self-describing; each view documents its purpose and rules here)
  for obj, txt in select * from (values
    ('v_daily_sales',        'Per India-time day: live orders, sold orders, revenue (orders confirmed or later), discounts, pending-payment value and average order value. Money in paise.'),
    ('v_product_funnel',     'Per product, all time: views, clicks, add-to-carts, add-to-cart rate and units sold. Products without events show zeros.'),
    ('v_abandoned_carts',    'Active carts with items that have been idle for over an hour, with idle minutes. Used by the admin abandoned-cart report.'),
    ('v_product_catalog',    'Storefront/admin product read model: product + category + primary image + stock status + price and discount percentage. Filter with is_visible for the public listing.'),
    ('v_category_overview',  'Categories with parent name, child count, active/total product counts and price range of active products.'),
    ('v_combo_overview',     'Combos with slot count, units per combo, value of the default selection, saving versus MRP and an availability flag matching the storefront rule.'),
    ('v_inventory_status',   'Stock per product (also products without an inventory row): on_hand, reserved, available, in/low/out status, needs_attention flag and last movement time.'),
    ('v_order_summary',      'One row per order: customer snapshot, totals, item count, latest payment and notification state. Used for lists and exports.'),
    ('v_order_detail',       'v_order_summary plus address, notes and JSON arrays of items, status history, payments and notifications. Intended for single-order lookups.'),
    ('v_customer_summary',   'Customers with live/sold/cancelled order counts, lifetime value in paise, average order value and first/last order time.'),
    ('v_coupon_performance', 'Coupons with lifecycle state (live, scheduled, expired, exhausted, inactive), redemptions, discount given, order revenue and a used_count drift flag.')
  ) as v(vname, vtxt)
  loop
    execute format('comment on view public.%I is %L', obj, txt);
  end loop;

  -- reference-data helper functions
  execute $c$comment on function fn_set_updated_at() is 'Trigger function: stamps updated_at with now() on every UPDATE.'$c$;
  execute $c$comment on function fn_orders_guard_status() is 'Trigger function: rejects order status changes that are not listed in order_status_transitions.'$c$;
  execute $c$comment on function fn_categories_guard_parent() is 'Trigger function: rejects a category that would become its own parent or ancestor.'$c$;
  execute $c$comment on function fn_forbid_update() is 'Trigger function: makes ledger tables append-only (only the admin_id set-null of an FK may rewrite a row).'$c$;
  execute $c$comment on function fn_combo_slot_default_in_options() is 'Deferred constraint trigger: every combo slot must list its default product among its options at commit.'$c$;
  execute $c$comment on function fn_order_subtotal_matches_items() is 'Deferred constraint trigger: orders.subtotal_paise must equal the sum of its order_items.line_total_paise when the order has lines.'$c$;
  execute $c$comment on function fn_enable_rls_on_new_table() is 'Event trigger function: enables row level security on every table created in the public schema.'$c$;
end $mig$;
