-- =====================================================================
-- 003 · Hardening: reference data, naming standard, relations, integrity
--
-- Rules for this file (and every later migration):
--   * additive and data-preserving: nothing is dropped that holds data, no table/column the API uses is renamed
--   * idempotent: safe to apply twice; every step checks the catalog first
--   * transactional: no BEGIN/COMMIT here, the runner wraps each file in one transaction
--   * new CHECK / FOREIGN KEY constraints are added NOT VALID first (enforced for every new write at once) and then
--     VALIDATEd; if legacy rows break a rule the migration still succeeds and prints a WARNING instead of failing
--   * works on PostgreSQL 15+ (Supabase) and PGlite (PostgreSQL 16+); no extension is required
--
-- Naming standard (checked by `npm run db:lint`):
--   pk_<table>   fk_<table>__<cols>   uq_<table>__<cols>   ck_<table>__<rule>   ix_<table>__<cols>
--   trg_<table>_<purpose>   fn_<purpose>   v_<read_model>   (the 001 trigger names trg_<table>_updated are kept: tests disable them by name)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Reference data: order and payment lifecycles live in the database
--    (single source of truth for legal values AND legal transitions;
--    scripts/check-schema.mjs asserts they equal src/lib/constants.js)
-- ---------------------------------------------------------------------
create table if not exists order_statuses (
  code            text    not null,
  label           text    not null,
  description     text,
  sort_order      int     not null,
  is_live         boolean not null,   -- order still counts as an order (false: cancelled / refunded)
  is_sold         boolean not null,   -- stock converted from reserved to sold and revenue recognised
  notify_template text,               -- WhatsApp template queued when an order enters this status
  constraint pk_order_statuses primary key (code),
  constraint ck_order_statuses__code_format check (code ~ '^[a-z][a-z_]*$')
);

create table if not exists order_status_transitions (
  from_status text not null,
  to_status   text not null,
  constraint pk_order_status_transitions primary key (from_status, to_status),
  constraint fk_order_status_transitions__from_status foreign key (from_status) references order_statuses (code) on delete restrict,
  constraint fk_order_status_transitions__to_status   foreign key (to_status)   references order_statuses (code) on delete restrict,
  constraint ck_order_status_transitions__no_self_loop check (from_status <> to_status)
);

create table if not exists payment_statuses (
  code        text not null,
  label       text not null,
  description text,
  sort_order  int  not null,
  constraint pk_payment_statuses primary key (code),
  constraint ck_payment_statuses__code_format check (code ~ '^[a-z][a-z_]*$')
);

insert into order_statuses (code, label, description, sort_order, is_live, is_sold, notify_template) values
  ('pending_payment',  'Pending payment',  'Order placed, stock reserved, waiting for payment or admin confirmation', 10, true,  false, null),
  ('confirmed',        'Confirmed',        'Payment received or order confirmed by the team; reserved stock is now sold', 20, true,  true,  'order_confirmed'),
  ('processing',       'Processing',       'Being prepared or made',                      30, true,  true,  null),
  ('packed',           'Packed',           'Packed and waiting for dispatch',             40, true,  true,  null),
  ('out_for_delivery', 'Out for delivery', 'On the delivery vehicle',                     50, true,  true,  'out_for_delivery'),
  ('delivered',        'Delivered',        'Handed over (and assembled) at the customer address', 60, true,  true,  'delivered'),
  ('cancelled',        'Cancelled',        'Cancelled before delivery; stock released or returned', 70, false, false, 'cancelled'),
  ('refunded',         'Refunded',         'Delivered order that was refunded',           80, false, false, null)
on conflict (code) do nothing;

insert into order_status_transitions (from_status, to_status) values
  ('pending_payment', 'confirmed'), ('pending_payment', 'cancelled'),
  ('confirmed', 'processing'),      ('confirmed', 'cancelled'),
  ('processing', 'packed'),         ('processing', 'cancelled'),
  ('packed', 'out_for_delivery'),   ('packed', 'cancelled'),
  ('out_for_delivery', 'delivered'),('out_for_delivery', 'cancelled'),
  ('delivered', 'refunded')
on conflict (from_status, to_status) do nothing;

insert into payment_statuses (code, label, description, sort_order) values
  ('pending',            'Pending',            'No successful payment yet',          10),
  ('paid',               'Paid',               'Payment received in full',           20),
  ('failed',             'Failed',             'The payment attempt failed',         30),
  ('refunded',           'Refunded',           'Fully refunded',                     40),
  ('partially_refunded', 'Partially refunded', 'Part of the payment was refunded',   50)
on conflict (code) do nothing;

-- migrate.js / db/index.js create schema_migrations before running any file; make sure it exists elsewhere too
create table if not exists schema_migrations (
  name       text primary key,
  applied_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 2. Generated stock columns (single definition of "available" and "in/low/out")
--    mirrors AVAIL / STOCK_SQL in src/services/catalog.js
-- ---------------------------------------------------------------------
alter table inventory add column if not exists qty_available int
  generated always as (greatest(qty_on_hand - qty_reserved, 0)) stored;
alter table inventory add column if not exists stock_status text
  generated always as (
    case when greatest(qty_on_hand - qty_reserved, 0) = 0 and not allow_backorder then 'out'
         when greatest(qty_on_hand - qty_reserved, 0) <= low_stock_threshold then 'low'
         else 'in' end) stored;

-- ---------------------------------------------------------------------
-- 3. Foreign keys: reference tables, the missing ledger -> order link, safer delete rules
--    (name, definition, expected ON DELETE action: a=no action r=restrict c=cascade n=set null)
-- ---------------------------------------------------------------------
do $mig$
declare
  r record;
  cur "char";
  tbl regclass;
begin
  -- rename auto-named PK / FK / UNIQUE constraints to the standard first, so the step below finds them by name
  for r in
    select c.conname, t.relname,
           case c.contype when 'p' then 'pk_' || t.relname
                          when 'f' then 'fk_' || t.relname || '__' || array_to_string(k.cols, '_')
                          else          'uq_' || t.relname || '__' || array_to_string(k.cols, '_') end as want
      from pg_constraint c
      join pg_class t on t.oid = c.conrelid
      cross join lateral (
        select array_agg(a.attname order by x.ord) as cols
          from unnest(c.conkey) with ordinality as x(attnum, ord)
          join pg_attribute a on a.attrelid = c.conrelid and a.attnum = x.attnum) k
     where c.connamespace = 'public'::regnamespace and c.contype in ('p', 'f', 'u') and t.relkind = 'r'
  loop
    if r.conname <> r.want and not exists (
         select 1 from pg_constraint where conrelid = to_regclass('public.' || quote_ident(r.relname)) and conname = r.want)
       and to_regclass('public.' || quote_ident(r.want)) is null then
      execute format('alter table public.%I rename constraint %I to %I', r.relname, r.conname, r.want);
    end if;
  end loop;

  for r in select * from (values
    -- orders / history now point at the lifecycle reference tables (these replace the old inline status CHECKs)
    ('orders',               'fk_orders__status',                  $c$foreign key (status) references public.order_statuses (code) on delete restrict$c$, 'r'),
    ('orders',               'fk_orders__payment_status',          $c$foreign key (payment_status) references public.payment_statuses (code) on delete restrict$c$, 'r'),
    ('order_status_history', 'fk_order_status_history__to_status', $c$foreign key (to_status) references public.order_statuses (code) on delete restrict$c$, 'r'),
    -- MATCH SIMPLE: not enforced for the first row (from_status is null), enforces a legal hop for every other row
    ('order_status_history', 'fk_order_status_history__from_status_to_status',
        $c$foreign key (from_status, to_status) references public.order_status_transitions (from_status, to_status) on delete restrict$c$, 'r'),
    -- the stock ledger knows which order caused a movement; the ledger outlives the order row
    ('inventory_movements',  'fk_inventory_movements__order_id',   $c$foreign key (order_id) references public.orders (id) on delete set null$c$, 'n'),
    -- sold lines must keep pointing at what was sold: archive products/combos instead of deleting them
    ('order_items',          'fk_order_items__product_id',         $c$foreign key (product_id) references public.products (id) on delete restrict$c$, 'r'),
    ('order_items',          'fk_order_items__combo_id',           $c$foreign key (combo_id) references public.combos (id) on delete restrict$c$, 'r'),
    -- payments and coupon redemptions are financial records: never cascade-delete them
    ('payments',             'fk_payments__order_id',              $c$foreign key (order_id) references public.orders (id) on delete restrict$c$, 'r'),
    ('coupon_redemptions',   'fk_coupon_redemptions__coupon_id',   $c$foreign key (coupon_id) references public.coupons (id) on delete restrict$c$, 'r')
  ) as v(tname, cname, def, del)
  loop
    tbl := to_regclass('public.' || quote_ident(r.tname));
    select confdeltype into cur from pg_constraint where conrelid = tbl and conname = r.cname;
    if cur is not null and cur <> r.del::"char" then
      execute format('alter table %s drop constraint %I', tbl, r.cname);
      cur := null;
    end if;
    if cur is null then
      execute format('alter table %s add constraint %I %s not valid', tbl, r.cname, r.def);
      begin
        execute format('alter table %s validate constraint %I', tbl, r.cname);
      exception when others then
        raise warning 'foreign key % left NOT VALID (legacy rows violate it): %', r.cname, sqlerrm;
      end;
    end if;
  end loop;
end $mig$;

-- the old inline status CHECKs are replaced by the FKs above
alter table orders drop constraint if exists orders_status_check;
alter table orders drop constraint if exists orders_payment_status_check;

-- ---------------------------------------------------------------------
-- 4. Constraint names: rename the remaining auto-named CHECKs
-- ---------------------------------------------------------------------
do $mig$
declare r record;
begin
  for r in select * from (values
    ('admin_users',         'admin_users_role_check',                    'ck_admin_users__role'),
    ('analytics_events',    'analytics_events_event_type_check',         'ck_analytics_events__event_type'),
    ('analytics_sessions',  'analytics_sessions_device_check',           'ck_analytics_sessions__device'),
    ('carts',               'carts_status_check',                        'ck_carts__status'),
    ('combo_slots',         'combo_slots_qty_check',                     'ck_combo_slots__qty_positive'),
    ('combos',              'combos_base_price_paise_check',             'ck_combos__base_price_nonneg'),
    ('combos',              'combos_mrp_paise_check',                    'ck_combos__mrp_nonneg'),
    ('combos',              'combos_status_check',                       'ck_combos__status'),
    ('coupon_redemptions',  'coupon_redemptions_discount_paise_check',   'ck_coupon_redemptions__discount_nonneg'),
    ('coupons',             'coupons_check',                             'ck_coupons__percent_max_100'),
    ('coupons',             'coupons_check1',                            'ck_coupons__window_order'),
    ('coupons',             'coupons_discount_type_check',               'ck_coupons__discount_type'),
    ('coupons',             'coupons_max_discount_paise_check',          'ck_coupons__max_discount_positive'),
    ('coupons',             'coupons_min_subtotal_paise_check',          'ck_coupons__min_subtotal_nonneg'),
    ('coupons',             'coupons_usage_limit_per_customer_check',    'ck_coupons__usage_limit_per_customer_positive'),
    ('coupons',             'coupons_usage_limit_total_check',           'ck_coupons__usage_limit_total_positive'),
    ('coupons',             'coupons_value_check',                       'ck_coupons__value_positive'),
    ('customers',           'customers_phone_check',                     'ck_customers__phone_format'),
    ('delivery_zone_pincodes', 'delivery_zone_pincodes_pincode_check',   'ck_delivery_zone_pincodes__pincode_format'),
    ('delivery_zones',      'delivery_zones_charge_paise_check',         'ck_delivery_zones__charge_nonneg'),
    ('delivery_zones',      'delivery_zones_free_above_paise_check',     'ck_delivery_zones__free_above_nonneg'),
    ('delivery_zones',      'delivery_zones_zone_type_check',            'ck_delivery_zones__zone_type'),
    ('import_batches',      'import_batches_kind_check',                 'ck_import_batches__kind'),
    ('import_batches',      'import_batches_status_check',               'ck_import_batches__status'),
    ('inventory',           'inventory_check',                           'ck_inventory__reserved_lte_on_hand_unless_backorder'),
    ('inventory',           'inventory_low_stock_threshold_check',       'ck_inventory__low_stock_threshold_nonneg'),
    ('inventory',           'inventory_qty_on_hand_check',               'ck_inventory__qty_on_hand_nonneg'),
    ('inventory',           'inventory_qty_reserved_check',              'ck_inventory__qty_reserved_nonneg'),
    ('inventory_movements', 'inventory_movements_reason_check',          'ck_inventory_movements__reason'),
    ('notifications',       'notifications_channel_check',               'ck_notifications__channel'),
    ('notifications',       'notifications_status_check',                'ck_notifications__status'),
    ('order_items',         'order_items_item_type_check',               'ck_order_items__item_type'),
    ('order_items',         'order_items_line_total_paise_check',        'ck_order_items__line_total_nonneg'),
    ('order_items',         'order_items_qty_check',                     'ck_order_items__qty_positive'),
    ('order_items',         'order_items_unit_price_paise_check',        'ck_order_items__unit_price_nonneg'),
    ('orders',              'orders_discount_paise_check',               'ck_orders__discount_nonneg'),
    ('orders',              'orders_pincode_check',                      'ck_orders__pincode_format'),
    ('orders',              'orders_subtotal_paise_check',               'ck_orders__subtotal_nonneg'),
    ('orders',              'orders_total_paise_check',                  'ck_orders__total_nonneg'),
    ('orders',              'orders_zone_type_check',                    'ck_orders__zone_type'),
    ('payments',            'payments_amount_paise_check',               'ck_payments__amount_nonneg'),
    ('payments',            'payments_status_check',                     'ck_payments__status'),
    ('products',            'products_check',                            'ck_products__mrp_gte_price'),
    ('products',            'products_mrp_paise_check',                  'ck_products__mrp_nonneg'),
    ('products',            'products_price_paise_check',                'ck_products__price_nonneg'),
    ('products',            'products_status_check',                     'ck_products__status')
  ) as v(tname, old_name, new_name)
  loop
    if exists (select 1 from pg_constraint where conrelid = to_regclass('public.' || r.tname) and conname = r.old_name)
       and not exists (select 1 from pg_constraint where conrelid = to_regclass('public.' || r.tname) and conname = r.new_name) then
      execute format('alter table public.%I rename constraint %I to %I', r.tname, r.old_name, r.new_name);
    end if;
  end loop;
end $mig$;

-- ---------------------------------------------------------------------
-- 5. New CHECK constraints (formats, caps, jsonb shapes, money arithmetic, lifecycle)
--    Each mirrors what the API (zod schemas, services) already guarantees, so no legitimate request is newly refused.
-- ---------------------------------------------------------------------
do $mig$
declare
  r record;
  tbl regclass;
begin
  for r in select * from (values
    -- admin users
    ('admin_users', 'ck_admin_users__email_format',  $c$check (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and char_length(email) <= 254)$c$),
    ('admin_users', 'ck_admin_users__name_length',   $c$check (char_length(btrim(name)) between 1 and 100)$c$),
    ('admin_users', 'ck_admin_users__failed_logins_nonneg', $c$check (failed_logins >= 0)$c$),
    -- catalogue
    ('categories', 'ck_categories__slug_format',     $c$check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 120)$c$),
    ('categories', 'ck_categories__tone_hex',        $c$check (tone is null or tone ~ '^#[0-9A-Fa-f]{6}$')$c$),
    ('categories', 'ck_categories__not_own_parent',  $c$check (parent_id is null or parent_id <> id)$c$),
    ('categories', 'ck_categories__text_limits',     $c$check (char_length(btrim(name)) between 1 and 100 and char_length(description) <= 1000 and char_length(kind) <= 40
                                                               and char_length(image_url) <= 2048 and char_length(meta_title) <= 200 and char_length(meta_description) <= 400)$c$),
    ('products', 'ck_products__sku_format',          $c$check (sku ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$')$c$),
    ('products', 'ck_products__slug_format',         $c$check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 120)$c$),
    ('products', 'ck_products__tone_hex',            $c$check (tone is null or tone ~ '^#[0-9A-Fa-f]{6}$')$c$),
    ('products', 'ck_products__text_limits',         $c$check (char_length(btrim(name)) between 1 and 200 and char_length(description) <= 5000 and char_length(material) <= 200 and char_length(kind) <= 40
                                                               and char_length(tag) <= 30 and char_length(meta_title) <= 200 and char_length(meta_description) <= 400)$c$),
    ('products', 'ck_products__specs_object',        $c$check (jsonb_typeof(specs) = 'object')$c$),
    ('products', 'ck_products__rating_range',       $c$check (rating_avg between 0 and 5 and rating_count >= 0)$c$),
    ('product_images', 'ck_product_images__text_limits', $c$check (char_length(url) between 1 and 2048 and char_length(alt) <= 200)$c$),
    ('product_variants', 'ck_product_variants__name_length', $c$check (char_length(btrim(name)) between 1 and 60)$c$),
    ('product_variants', 'ck_product_variants__swatch_hex',  $c$check (swatch_hex is null or swatch_hex ~ '^#[0-9A-Fa-f]{6}$')$c$),
    -- stock ledger
    ('inventory_movements', 'ck_inventory_movements__delta_nonzero', $c$check (delta <> 0)$c$),
    ('inventory_movements', 'ck_inventory_movements__delta_sign',
        $c$check ((reason in ('initial','reserve','import') and delta > 0) or (reason in ('release','sale') and delta < 0) or reason in ('restock','adjustment','return'))$c$),
    ('inventory_movements', 'ck_inventory_movements__note_length', $c$check (char_length(note) <= 500)$c$),
    -- combos
    ('combos', 'ck_combos__slug_format',             $c$check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 120)$c$),
    ('combos', 'ck_combos__mrp_gte_base',            $c$check (mrp_paise >= base_price_paise)$c$),
    ('combos', 'ck_combos__text_limits',             $c$check (char_length(btrim(name)) between 1 and 150 and char_length(room) <= 80 and char_length(blurb) <= 1000
                                                               and char_length(image_url) <= 2048 and char_length(meta_title) <= 200 and char_length(meta_description) <= 400)$c$),
    ('combo_slots', 'ck_combo_slots__label_length',  $c$check (char_length(btrim(label)) between 1 and 80)$c$),
    -- coupons
    ('coupons', 'ck_coupons__code_format',           $c$check (code ~ '^[A-Za-z0-9_-]{3,30}$')$c$),
    ('coupons', 'ck_coupons__rules_object',         $c$check (jsonb_typeof(rules) = 'object')$c$),
    ('coupons', 'ck_coupons__used_count_nonneg',    $c$check (used_count >= 0)$c$),
    ('coupons', 'ck_coupons__description_length',   $c$check (char_length(description) <= 300)$c$),
    ('coupon_redemptions', 'ck_coupon_redemptions__phone_format', $c$check (phone ~ '^[6-9][0-9]{9}$')$c$),
    -- delivery
    ('delivery_zones', 'ck_delivery_zones__est_days_range',
        $c$check ((est_days_min is null or est_days_min >= 0) and (est_days_max is null or est_days_max >= 0) and (est_days_min is null or est_days_max is null or est_days_min <= est_days_max))$c$),
    ('delivery_zones', 'ck_delivery_zones__radius_positive', $c$check (radius_km is null or radius_km > 0)$c$),
    ('delivery_zones', 'ck_delivery_zones__text_limits',     $c$check (char_length(btrim(name)) between 1 and 100 and char_length(notes) <= 300)$c$),
    -- customers
    ('customers', 'ck_customers__email_format',      $c$check (email is null or (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and char_length(email) <= 254))$c$),
    ('customers', 'ck_customers__name_length',       $c$check (char_length(btrim(name)) between 1 and 200)$c$),
    -- orders: formats, money arithmetic, lifecycle
    ('orders', 'ck_orders__order_no_format',         $c$check (order_no ~ '^VG-[0-9]{8}-[A-Z0-9]{4}$')$c$),
    ('orders', 'ck_orders__phone_format',            $c$check (phone ~ '^[6-9][0-9]{9}$')$c$),
    ('orders', 'ck_orders__email_format',            $c$check (email is null or (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and char_length(email) <= 254))$c$),
    ('orders', 'ck_orders__visitor_id_format',       $c$check (visitor_id is null or visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')$c$),
    ('orders', 'ck_orders__text_limits',             $c$check (char_length(btrim(customer_name)) between 1 and 200 and char_length(btrim(address_line1)) between 1 and 300 and char_length(address_line2) <= 300
                                                               and char_length(landmark) <= 200 and char_length(btrim(city)) between 1 and 100 and char_length(btrim(state)) between 1 and 100
                                                               and char_length(notes) <= 1000 and char_length(delivery_note) <= 1000 and char_length(coupon_code) <= 40)$c$),
    ('orders', 'ck_orders__shipping_nonneg',         $c$check (shipping_paise is null or shipping_paise >= 0)$c$),
    ('orders', 'ck_orders__discount_lte_subtotal',   $c$check (discount_paise <= subtotal_paise)$c$),
    ('orders', 'ck_orders__discount_requires_coupon',$c$check (discount_paise = 0 or coupon_code is not null)$c$),
    ('orders', 'ck_orders__total_arithmetic',        $c$check (total_paise = subtotal_paise - discount_paise + coalesce(shipping_paise, 0))$c$),
    ('orders', 'ck_orders__lifecycle_timestamps',
        $c$check ((confirmed_at is null or confirmed_at >= placed_at) and (delivered_at is null or delivered_at >= placed_at) and (cancelled_at is null or cancelled_at >= placed_at)
                  and (confirmed_at is null or status <> 'pending_payment')
                  and (delivered_at is null or status in ('delivered', 'refunded'))
                  and (cancelled_at is null or status = 'cancelled')
                  and (status <> 'delivered' or delivered_at is not null)
                  and (status <> 'cancelled' or cancelled_at is not null))$c$),
    ('order_items', 'ck_order_items__line_total_eq_qty_x_unit', $c$check (line_total_paise = qty::bigint * unit_price_paise)$c$),
    ('order_items', 'ck_order_items__item_type_ref',
        $c$check ((item_type = 'product' and product_id is not null and combo_id is null) or (item_type = 'combo' and combo_id is not null and product_id is null))$c$),
    ('order_items', 'ck_order_items__config_shape',
        $c$check ((item_type = 'product' and config is null) or (item_type = 'combo' and config is not null and jsonb_typeof(config) = 'array' and jsonb_array_length(config) >= 1))$c$),
    ('order_items', 'ck_order_items__text_limits',   $c$check (char_length(btrim(name)) between 1 and 300 and char_length(meta) <= 400 and char_length(finish) <= 60)$c$),
    ('order_status_history', 'ck_order_status_history__initial_status', $c$check (from_status is not null or to_status = 'pending_payment')$c$),
    ('order_status_history', 'ck_order_status_history__note_length',    $c$check (char_length(note) <= 500)$c$),
    -- payments & notifications
    ('payments', 'ck_payments__raw_object',          $c$check (raw is null or jsonb_typeof(raw) = 'object')$c$),
    ('payments', 'ck_payments__text_limits',         $c$check (char_length(provider) between 1 and 50 and char_length(method) <= 100)$c$),
    ('notifications', 'ck_notifications__attempts_nonneg', $c$check (attempts >= 0)$c$),
    ('notifications', 'ck_notifications__payload_object',  $c$check (payload is null or jsonb_typeof(payload) = 'object')$c$),
    ('notifications', 'ck_notifications__template_format', $c$check (template ~ '^[a-z][a-z0-9_]{1,59}$')$c$),
    ('notifications', 'ck_notifications__text_limits',     $c$check (char_length(to_phone) between 5 and 20 and char_length(error) <= 1000)$c$),
    -- carts & analytics
    ('carts', 'ck_carts__visitor_id_format',         $c$check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')$c$),
    ('carts', 'ck_carts__items_array',               $c$check (jsonb_typeof(items) = 'array')$c$),
    ('carts', 'ck_carts__totals_nonneg',             $c$check (item_count >= 0 and subtotal_paise >= 0)$c$),
    ('analytics_sessions', 'ck_analytics_sessions__visitor_id_format', $c$check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')$c$),
    ('analytics_sessions', 'ck_analytics_sessions__seen_after_start',  $c$check (last_seen_at >= started_at)$c$),
    ('analytics_sessions', 'ck_analytics_sessions__ip_hash_format',    $c$check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')$c$),
    ('analytics_sessions', 'ck_analytics_sessions__text_limits',
        $c$check (char_length(referrer) <= 500 and char_length(utm_source) <= 100 and char_length(utm_medium) <= 100 and char_length(utm_campaign) <= 150 and char_length(landing_path) <= 300)$c$),
    ('analytics_events', 'ck_analytics_events__visitor_id_format', $c$check (visitor_id ~ '^[A-Za-z0-9_-]{8,64}$')$c$),
    ('analytics_events', 'ck_analytics_events__props_object',      $c$check (jsonb_typeof(props) = 'object')$c$),
    ('analytics_events', 'ck_analytics_events__path_length',       $c$check (char_length(path) <= 300)$c$),
    -- import, settings, audit
    ('import_batches', 'ck_import_batches__row_counts',   $c$check (total_rows >= 0 and ok_rows >= 0 and error_rows >= 0 and ok_rows + error_rows <= total_rows)$c$),
    ('import_batches', 'ck_import_batches__applied_at',   $c$check (status <> 'applied' or applied_at is not null)$c$),
    ('import_batches', 'ck_import_batches__json_shapes',  $c$check (jsonb_typeof(errors) = 'array' and jsonb_typeof(summary) = 'object')$c$),
    ('import_batches', 'ck_import_batches__filename_length', $c$check (char_length(filename) <= 200)$c$),
    ('settings', 'ck_settings__key_format',          $c$check (key ~ '^[a-z][a-z0-9_.-]{0,48}$')$c$),
    ('audit_log', 'ck_audit_log__text_limits',       $c$check (char_length(action) between 1 and 100 and char_length(entity) between 1 and 100 and char_length(entity_id) <= 100 and char_length(ip) <= 64)$c$)
  ) as v(tname, cname, def)
  loop
    tbl := to_regclass('public.' || quote_ident(r.tname));
    if not exists (select 1 from pg_constraint where conrelid = tbl and conname = r.cname) then
      execute format('alter table %s add constraint %I %s not valid', tbl, r.cname, r.def);
      begin
        execute format('alter table %s validate constraint %I', tbl, r.cname);
      exception when others then
        raise warning 'check % left NOT VALID (legacy rows violate it): %', r.cname, sqlerrm;
      end;
    end if;
  end loop;
end $mig$;

-- the old polymorphism CHECK on order_items is replaced by ck_order_items__item_type_ref (strictly stronger)
alter table order_items drop constraint if exists order_items_check;

-- ---------------------------------------------------------------------
-- 6. Case-insensitive uniqueness (created only when existing data has no collision)
--    The plain UNIQUE constraints stay: ON CONFLICT (sku|product_id,name) in the app relies on them.
-- ---------------------------------------------------------------------
do $mig$
begin
  if to_regclass('public.uq_products__sku_ci') is null then
    if exists (select 1 from products group by lower(sku) having count(*) > 1) then
      raise warning 'uq_products__sku_ci not created: SKUs that differ only by case exist';
    else
      create unique index uq_products__sku_ci on products (lower(sku));
    end if;
  end if;
  if to_regclass('public.uq_product_variants__product_id_name_ci') is null then
    if exists (select 1 from product_variants group by product_id, lower(name) having count(*) > 1) then
      raise warning 'uq_product_variants__product_id_name_ci not created: finish names that differ only by case exist';
    else
      create unique index uq_product_variants__product_id_name_ci on product_variants (product_id, lower(name));
    end if;
  end if;
end $mig$;

-- ---------------------------------------------------------------------
-- 7. Functions and triggers (all SECURITY INVOKER with a fixed search_path)
-- ---------------------------------------------------------------------
do $mig$
begin
  if to_regprocedure('public.set_updated_at()') is not null and to_regprocedure('public.fn_set_updated_at()') is null then
    alter function public.set_updated_at() rename to fn_set_updated_at;
  end if;
end $mig$;

create or replace function fn_set_updated_at() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- legal order status transitions, straight from order_status_transitions (same map as TRANSITIONS in src/lib/constants.js)
create or replace function fn_orders_guard_status() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.status is distinct from old.status
     and not exists (select 1 from public.order_status_transitions t where t.from_status = old.status and t.to_status = new.status) then
    raise exception 'illegal order status transition % -> %', old.status, new.status
      using errcode = '23514', hint = 'See table order_status_transitions for the legal moves.';
  end if;
  return new;
end;
$$;

-- a category can never become its own ancestor
create or replace function fn_categories_guard_parent() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.parent_id is null then
    return new;
  end if;
  if new.parent_id = new.id then
    raise exception 'a category cannot be its own parent' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and exists (
       with recursive up(id, parent_id, depth) as (
         select c.id, c.parent_id, 1 from public.categories c where c.id = new.parent_id
         union all
         select c.id, c.parent_id, up.depth + 1 from public.categories c join up on c.id = up.parent_id where up.depth < 100)
       select 1 from up where up.id = new.id) then
    raise exception 'moving category % under % would create a cycle', new.id, new.parent_id using errcode = '23514';
  end if;
  return new;
end;
$$;

-- ledger tables are append-only: only the FK "on delete set null" of admin_id may rewrite a row
create or replace function fn_forbid_update() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  if (to_jsonb(new) - 'admin_id') is distinct from (to_jsonb(old) - 'admin_id') then
    raise exception 'rows in % are append-only and cannot be modified', tg_table_name using errcode = '23514';
  end if;
  return new;
end;
$$;

-- every combo slot must offer its default product as one of its options (checked at COMMIT so the admin editor can
-- insert the slot first and its options right after, inside the same transaction)
create or replace function fn_combo_slot_default_in_options() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  sids uuid[];
  sid uuid;
  def uuid;
begin
  if tg_table_name = 'combo_slots' then sids := array[new.id];
  elsif tg_op = 'DELETE' then sids := array[old.slot_id];
  elsif tg_op = 'UPDATE' then sids := array[old.slot_id, new.slot_id];
  else sids := array[new.slot_id];
  end if;
  foreach sid in array sids loop
    select s.default_product_id into def from public.combo_slots s where s.id = sid;
    if found and not exists (select 1 from public.combo_slot_options o where o.slot_id = sid and o.product_id = def) then
      raise exception 'combo slot % must list its default product among its options', sid using errcode = '23514';
    end if;
  end loop;
  return null;
end;
$$;

-- order_items.line_total is checked per row; here the order subtotal must equal the sum of its lines (when it has any)
create or replace function fn_order_subtotal_matches_items() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  oid_ uuid;
  sub bigint;
  total bigint;
  n bigint;
begin
  if tg_table_name = 'orders' then oid_ := new.id;
  elsif tg_op = 'DELETE' then oid_ := old.order_id;
  else oid_ := new.order_id;
  end if;
  select o.subtotal_paise into sub from public.orders o where o.id = oid_;
  if not found then
    return null;
  end if;
  select count(*), coalesce(sum(i.line_total_paise), 0) into n, total from public.order_items i where i.order_id = oid_;
  if n > 0 and total <> sub then
    raise exception 'order % subtotal (%) does not equal the sum of its lines (%)', oid_, sub, total using errcode = '23514';
  end if;
  return null;
end;
$$;

-- (re)create triggers
do $mig$
declare t text;
begin
  -- updated_at maintained on every table that has the column. The historic trigger name trg_<table>_updated is kept:
  -- tests and runbooks disable it by name (e.g. to back-date a cart).
  for t in select c.table_name from information_schema.columns c
            join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE'
           where c.table_schema = 'public' and c.column_name = 'updated_at' loop
    if not exists (select 1 from pg_trigger where tgrelid = to_regclass('public.' || quote_ident(t)) and tgname = 'trg_' || t || '_updated' and not tgisinternal) then
      execute format('create trigger %I before update on public.%I for each row execute function public.fn_set_updated_at()', 'trg_' || t || '_updated', t);
    end if;
  end loop;

  foreach t in array array['audit_log', 'inventory_movements', 'order_status_history'] loop
    execute format('drop trigger if exists %I on public.%I', 'trg_' || t || '__append_only', t);
    execute format('create trigger %I before update on public.%I for each row execute function public.fn_forbid_update()', 'trg_' || t || '__append_only', t);
  end loop;
end $mig$;

drop trigger if exists trg_orders__guard_status on orders;
create trigger trg_orders__guard_status before update of status on orders
  for each row execute function fn_orders_guard_status();

drop trigger if exists trg_categories__guard_parent on categories;
create trigger trg_categories__guard_parent before insert or update of parent_id on categories
  for each row execute function fn_categories_guard_parent();

drop trigger if exists trg_combo_slots__default_in_options on combo_slots;
create constraint trigger trg_combo_slots__default_in_options after insert or update of default_product_id on combo_slots
  deferrable initially deferred for each row execute function fn_combo_slot_default_in_options();

drop trigger if exists trg_combo_slot_options__default_in_options on combo_slot_options;
create constraint trigger trg_combo_slot_options__default_in_options after delete or update of slot_id, product_id on combo_slot_options
  deferrable initially deferred for each row execute function fn_combo_slot_default_in_options();

drop trigger if exists trg_order_items__subtotal_matches on order_items;
create constraint trigger trg_order_items__subtotal_matches after insert or delete or update of qty, unit_price_paise, line_total_paise, order_id on order_items
  deferrable initially deferred for each row execute function fn_order_subtotal_matches_items();

drop trigger if exists trg_orders__subtotal_matches on orders;
create constraint trigger trg_orders__subtotal_matches after insert or update of subtotal_paise on orders
  deferrable initially deferred for each row execute function fn_order_subtotal_matches_items();
