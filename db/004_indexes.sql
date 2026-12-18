-- =====================================================================
-- 004 · Indexes: naming standard, FK coverage, query-driven composites
--
-- Every index below names the query it serves (see backend/docs/DATABASE.md for the full catalogue).
-- Idempotent: renames check the catalog, CREATE uses IF NOT EXISTS, drops use IF EXISTS.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Rename the 001 indexes to ix_/uq_ names (definitions unchanged)
-- ---------------------------------------------------------------------
do $mig$
declare r record;
begin
  for r in select * from (values
    ('admin_users_email_uq',               'uq_admin_users__email_lower'),
    ('analytics_events_time_idx',          'ix_analytics_events__created_at'),
    ('analytics_events_visitor_idx',       'ix_analytics_events__visitor_id_created_at'),
    ('analytics_sessions_started_idx',     'ix_analytics_sessions__started_at'),
    ('audit_log_entity_idx',               'ix_audit_log__entity_entity_id_created_at'),
    ('audit_log_time_idx',                 'ix_audit_log__created_at'),
    ('carts_one_active_per_visitor',       'uq_carts__visitor_id_active'),
    ('categories_parent_idx',              'ix_categories__parent_id'),
    ('combo_slots_combo_idx',              'ix_combo_slots__combo_id_sort_order'),
    ('coupon_redemptions_phone_idx',       'ix_coupon_redemptions__coupon_id_phone'),
    ('coupons_code_uq',                    'uq_coupons__code_upper'),
    ('customers_phone_uq',                 'uq_customers__phone'),
    ('delivery_zone_pincodes_zone_idx',    'ix_delivery_zone_pincodes__zone_id'),
    ('notifications_order_idx',            'ix_notifications__order_id'),
    ('notifications_status_idx',           'ix_notifications__status_created_at'),
    ('order_items_product_idx',            'ix_order_items__product_id'),
    ('order_status_history_order_idx',     'ix_order_status_history__order_id_created_at'),
    ('orders_customer_idx',                'ix_orders__customer_id'),
    ('orders_status_idx',                  'ix_orders__status_placed_at'),
    ('payments_order_idx',                 'ix_payments__order_id'),
    ('payments_provider_txn_uq',           'uq_payments__provider_provider_txn_id'),
    ('product_images_one_primary',         'uq_product_images__product_id_primary'),
    ('product_images_product_idx',         'ix_product_images__product_id_sort_order'),
    ('products_search_idx',                'ix_products__search')
  ) as v(old_name, new_name)
  loop
    if to_regclass('public.' || r.old_name) is not null and to_regclass('public.' || r.new_name) is null then
      execute format('alter index public.%I rename to %I', r.old_name, r.new_name);
    end if;
  end loop;
end $mig$;

-- ---------------------------------------------------------------------
-- 2. New and replacement indexes
-- ---------------------------------------------------------------------

-- products ------------------------------------------------------------
-- storefront: category page (filter category + status, sort by price), category product counts, FK products.category_id
create index if not exists ix_products__category_id_status_price on products (category_id, status, price_paise, name);
-- storefront + admin: sort/filter by price (low/high, min/max price range)
create index if not exists ix_products__price_paise_name on products (price_paise, name);
-- storefront: "popular" sort
create index if not exists ix_products__rating_count_name on products (rating_count desc, name);
-- admin product list: status filter, default sort newest
create index if not exists ix_products__status_created_at on products (status, created_at desc);
-- admin product list, default sort (newest first, no filter)
create index if not exists ix_products__created_at_name on products (created_at desc, name);

-- orders --------------------------------------------------------------
-- admin: default order list sort + date range; analytics range scans answered from the index alone (covering)
create index if not exists ix_orders__placed_at on orders (placed_at desc) include (status, payment_status, total_paise, discount_paise, phone);
-- admin: filter by payment status
create index if not exists ix_orders__payment_status_placed_at on orders (payment_status, placed_at desc);
-- admin phone filter, "orders of this customer", coupon first-order check (phone + status)
create index if not exists ix_orders__phone_placed_at on orders (phone, placed_at desc);
-- analytics "visitors without an order" (NOT EXISTS per session) and visitor -> order attribution
create index if not exists ix_orders__visitor_id_placed_at on orders (visitor_id, placed_at) where visitor_id is not null;
-- FK coverage (zone / coupon deletes and joins)
create index if not exists ix_orders__zone_id   on orders (zone_id)   where zone_id is not null;
create index if not exists ix_orders__coupon_id on orders (coupon_id) where coupon_id is not null;

-- order lines -----------------------------------------------------------
-- order detail, admin list item_count subselect, analytics sums (qty / line total) without touching the heap
create index if not exists ix_order_items__order_id on order_items (order_id) include (product_id, qty, line_total_paise);
create index if not exists ix_order_items__combo_id on order_items (combo_id) where combo_id is not null;
create index if not exists ix_order_status_history__admin_id on order_status_history (admin_id) where admin_id is not null;

-- inventory & ledger ------------------------------------------------------
-- admin inventory list sorted by availability, low / out of stock lookups
create index if not exists ix_inventory__qty_available on inventory (qty_available);
-- dashboard "low stock" counter and the admin low/out filter (stock_status <> 'in' is exactly available <= threshold): tiny index of the rows that need attention
create index if not exists ix_inventory__needs_attention on inventory (qty_available) where stock_status <> 'in';
-- movement history page: order by created_at desc, id desc with no sort step
create index if not exists ix_inventory_movements__product_id_created_at on inventory_movements (product_id, created_at desc, id desc);
create index if not exists ix_inventory_movements__order_id on inventory_movements (order_id) where order_id is not null;
create index if not exists ix_inventory_movements__admin_id on inventory_movements (admin_id) where admin_id is not null;

-- combos --------------------------------------------------------------------
-- product page "part of these combos", archive guard in the admin (default_product_id / options by product)
create index if not exists ix_combo_slots__default_product_id on combo_slots (default_product_id);
create index if not exists ix_combo_slot_options__product_id on combo_slot_options (product_id);

-- coupons ------------------------------------------------------------------------
-- cancel flow (delete redemptions of an order) and the coupon analytics join
create index if not exists ix_coupon_redemptions__order_id on coupon_redemptions (order_id);

-- notifications --------------------------------------------------------------------
-- Twilio status callback finds the row by provider sid
create index if not exists ix_notifications__provider_sid on notifications (provider_sid) where provider_sid is not null;

-- carts ------------------------------------------------------------------------------
-- abandoned-cart report / view (idle active carts with items); replaces (status, updated_at)
create index if not exists ix_carts__abandoned on carts (updated_at desc) where status = 'active' and item_count > 0;
create index if not exists ix_carts__order_id on carts (order_id) where order_id is not null;

-- analytics -----------------------------------------------------------------------------
-- (ix_analytics_sessions__started_at = the 001 index, renamed above: overview "visitors in a date range". A covering INCLUDE variant measured
--  slower than the plain index on a 100k-session dataset, so it was not adopted.)
-- ingest hot path: "latest session of this visitor in the last 30 minutes"; replaces (visitor_id, started_at)
create index if not exists ix_analytics_sessions__visitor_id_last_seen_at on analytics_sessions (visitor_id, last_seen_at desc);
-- funnel / top products / event counts by type and period (covering: no heap fetch); replaces (event_type, created_at)
create index if not exists ix_analytics_events__event_type_created_at on analytics_events (event_type, created_at desc) include (visitor_id, product_id);
-- per-product funnel (v_product_funnel) and product-view category stats; replaces (product_id, event_type)
create index if not exists ix_analytics_events__product_id_event_type_created_at on analytics_events (product_id, event_type, created_at) where product_id is not null;
-- category views per category; FK coverage (sparse columns -> tiny partial indexes, near-zero insert cost)
create index if not exists ix_analytics_events__category_id_created_at on analytics_events (category_id, created_at) where category_id is not null;
create index if not exists ix_analytics_events__combo_id on analytics_events (combo_id) where combo_id is not null;
create index if not exists ix_analytics_events__order_id on analytics_events (order_id) where order_id is not null;
-- session timeline; FK coverage (retention must purge events before sessions)
create index if not exists ix_analytics_events__session_id_created_at on analytics_events (session_id, created_at);

-- audit / import -----------------------------------------------------------------------------
create index if not exists ix_audit_log__admin_id on audit_log (admin_id) where admin_id is not null;
create index if not exists ix_import_batches__created_at on import_batches (created_at desc);
create index if not exists ix_import_batches__admin_id on import_batches (admin_id) where admin_id is not null;

-- ---------------------------------------------------------------------
-- 3. Drop the indexes the new ones supersede (strict prefixes / subsets)
-- ---------------------------------------------------------------------
drop index if exists products_category_idx;               -- partial; FK + category queries use ix_products__category_id_status_price
drop index if exists products_price_idx;                  -- = prefix of ix_products__price_paise_name
drop index if exists products_status_idx;                 -- = prefix of ix_products__status_created_at
drop index if exists orders_placed_idx;                   -- = ix_orders__placed_at (now covering)
drop index if exists orders_phone_idx;                    -- = prefix of ix_orders__phone_placed_at
drop index if exists order_items_order_idx;               -- = prefix of ix_order_items__order_id
drop index if exists inventory_movements_product_idx;     -- = prefix of ix_inventory_movements__product_id_created_at
drop index if exists carts_status_updated_idx;            -- replaced by partial ix_carts__abandoned
drop index if exists analytics_sessions_visitor_idx;      -- replaced by ix_analytics_sessions__visitor_id_last_seen_at
drop index if exists analytics_events_type_time_idx;      -- replaced by covering ix_analytics_events__event_type_created_at
drop index if exists analytics_events_product_idx;        -- = prefix of ix_analytics_events__product_id_event_type_created_at

-- ---------------------------------------------------------------------
-- 4. Trigram indexes for ILIKE '%text%' search (admin product / order / inventory search, storefront search)
--    pg_trgm is a standard Supabase extension but is not bundled with the embedded PGlite, so this step is
--    conditional: where the extension is unavailable the app still works (sequential scan, fine below ~20k rows).
-- ---------------------------------------------------------------------
do $mig$
declare
  ext_schema text;
  r record;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_trgm')
     and exists (select 1 from pg_available_extensions where name = 'pg_trgm') then
    begin
      if exists (select 1 from pg_namespace where nspname = 'extensions') then
        create extension if not exists pg_trgm with schema extensions;
      else
        create extension if not exists pg_trgm;
      end if;
    exception when others then
      raise warning 'pg_trgm could not be installed (%); trigram indexes skipped', sqlerrm;
    end;
  end if;

  select n.nspname into ext_schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';
  if ext_schema is null then
    raise notice 'pg_trgm not available: skipping trigram search indexes';
    return;
  end if;

  for r in select * from (values
    ('products', 'name'), ('products', 'sku'), ('products', 'slug'), ('products', 'material'),
    ('orders', 'order_no'), ('orders', 'customer_name'), ('orders', 'phone')
  ) as v(tname, col)
  loop
    execute format('create index if not exists %I on public.%I using gin (%I %I.gin_trgm_ops)',
                   'ix_' || r.tname || '__' || r.col || '_trgm', r.tname, r.col, ext_schema);
  end loop;
end $mig$;
