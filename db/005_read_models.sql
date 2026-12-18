-- =====================================================================
-- 005 · Read models (views)
--
-- Join-friendly, read-only views for the admin, reports and BI tools.
--   * every view is WITH (security_invoker = true): the caller's own privileges and RLS apply, so Supabase's
--     anon / authenticated roles see nothing (they also hold no privileges, see 006)
--   * CREATE OR REPLACE only appends columns to the three 001 views, so existing consumers keep working
--   * money columns end in _paise (integer paise); *_pct are percentages with one decimal
--   * dates are reported in India time (Asia/Kolkata), the business day of the shop
-- Materialised views are deliberately not used yet (see DATABASE.md, "When to materialise").
-- =====================================================================

-- ---------------------------------------------------------------------
-- Reporting views that already existed (names and first columns unchanged)
-- ---------------------------------------------------------------------

-- One row per India-time day with at least one live order. "revenue" follows the admin analytics definition:
-- orders that reached confirmed or later (order_statuses.is_sold); "orders" counts every live (not cancelled/refunded) order.
create or replace view v_daily_sales with (security_invoker = true) as
select (o.placed_at at time zone 'Asia/Kolkata')::date                                as day,
       count(*)                                                                       as orders,
       coalesce(sum(o.total_paise)    filter (where s.is_sold), 0)                    as revenue_paise,
       coalesce(sum(o.discount_paise) filter (where s.is_sold), 0)                    as discount_paise,
       count(*) filter (where s.is_sold)                                              as sold_orders,
       coalesce(sum(o.total_paise) filter (where o.status = 'pending_payment'), 0)    as pending_value_paise,
       round(sum(o.total_paise) filter (where s.is_sold) / nullif(count(*) filter (where s.is_sold), 0)) as avg_order_value_paise
  from orders o
  join order_statuses s on s.code = o.status
 where s.is_live
 group by 1;

-- Per-product funnel, all time. Products without events still appear with zeros.
create or replace view v_product_funnel with (security_invoker = true) as
with ev as (
  select product_id,
         count(*) filter (where event_type = 'product_view')  as views,
         count(*) filter (where event_type = 'product_click') as clicks,
         count(*) filter (where event_type = 'add_to_cart')   as adds
    from analytics_events
   where product_id is not null
   group by product_id
), sold as (
  select i.product_id, sum(i.qty) as units
    from order_items i
    join orders o on o.id = i.order_id
    join order_statuses s on s.code = o.status and s.is_sold
   where i.product_id is not null
   group by i.product_id
)
select p.id                          as product_id,
       p.name                        as name,
       coalesce(ev.views, 0)         as views,
       coalesce(ev.clicks, 0)        as clicks,
       coalesce(ev.adds, 0)          as adds,
       p.sku                         as sku,
       c.slug                        as category_slug,
       round(100.0 * ev.adds / nullif(ev.views, 0), 1) as add_to_cart_rate_pct,
       coalesce(sold.units, 0)       as units_sold
  from products p
  join categories c on c.id = p.category_id
  left join ev   on ev.product_id = p.id
  left join sold on sold.product_id = p.id;

-- Active carts holding items that were idle for over an hour.
create or replace view v_abandoned_carts with (security_invoker = true) as
select id, visitor_id, item_count, subtotal_paise, updated_at,
       created_at,
       (extract(epoch from (now() - updated_at)) / 60)::int as idle_minutes
  from carts
 where status = 'active' and item_count > 0 and updated_at < now() - interval '1 hour';

-- ---------------------------------------------------------------------
-- Catalogue
-- ---------------------------------------------------------------------

-- Product + category + primary image + stock + price/discount. The storefront listing is
--   select * from v_product_catalog where is_visible order by ...
create or replace view v_product_catalog with (security_invoker = true) as
select p.id                                   as product_id,
       p.sku, p.slug, p.name, p.description, p.status,
       p.category_id,
       c.slug                                 as category_slug,
       c.name                                 as category_name,
       c.is_active                            as category_is_active,
       (p.status = 'active' and c.is_active)  as is_visible,
       p.material, p.kind, p.tone, p.tag,
       p.price_paise, p.mrp_paise,
       p.mrp_paise - p.price_paise            as saving_paise,
       coalesce(round(100.0 * (p.mrp_paise - p.price_paise) / nullif(p.mrp_paise, 0), 1), 0) as discount_pct,
       (p.mrp_paise > p.price_paise)          as is_on_sale,
       p.rating_avg, p.rating_count,
       img.url                                as primary_image_url,
       coalesce(imgs.n, 0)::int               as image_count,
       coalesce(fin.n, 0)::int                as finish_count,
       coalesce(i.qty_on_hand, 0)             as qty_on_hand,
       coalesce(i.qty_reserved, 0)            as qty_reserved,
       coalesce(i.qty_available, 0)           as qty_available,
       coalesce(i.stock_status, 'out')        as stock_status,
       coalesce(i.allow_backorder, false)     as allow_backorder,
       p.specs, p.created_at, p.updated_at
  from products p
  join categories c on c.id = p.category_id
  left join inventory i on i.product_id = p.id
  left join lateral (select pi.url from product_images pi where pi.product_id = p.id
                      order by pi.is_primary desc, pi.sort_order, pi.created_at limit 1) img on true
  left join lateral (select count(*) as n from product_images pi where pi.product_id = p.id) imgs on true
  left join lateral (select count(*) as n from product_variants v where v.product_id = p.id and v.is_active) fin on true;

-- Category tree node with product statistics.
create or replace view v_category_overview with (security_invoker = true) as
select c.id as category_id, c.slug, c.name, c.parent_id,
       pc.slug as parent_slug, pc.name as parent_name,
       c.is_active, c.sort_order, c.kind, c.tone, c.image_url,
       coalesce(p.active_count, 0)::int as active_product_count,
       coalesce(p.total_count, 0)::int  as product_count,
       p.min_price_paise, p.max_price_paise,
       coalesce(ch.n, 0)::int           as child_count
  from categories c
  left join categories pc on pc.id = c.parent_id
  left join lateral (select count(*) filter (where x.status = 'active') as active_count, count(*) as total_count,
                            min(x.price_paise) filter (where x.status = 'active') as min_price_paise,
                            max(x.price_paise) filter (where x.status = 'active') as max_price_paise
                       from products x where x.category_id = c.id) p on true
  left join lateral (select count(*) as n from categories k where k.parent_id = c.id) ch on true;

-- Combo with slot statistics. is_available mirrors the storefront rule: every slot has at least one option with
-- enough available units for the slot quantity.
create or replace view v_combo_overview with (security_invoker = true) as
select cb.id as combo_id, cb.slug, cb.name, cb.room, cb.blurb, cb.image_url, cb.status, cb.sort_order,
       cb.base_price_paise, cb.mrp_paise,
       cb.mrp_paise - cb.base_price_paise as saving_paise,
       coalesce(round(100.0 * (cb.mrp_paise - cb.base_price_paise) / nullif(cb.mrp_paise, 0), 1), 0) as discount_pct,
       coalesce(s.slot_count, 0)::int  as slot_count,
       coalesce(s.item_count, 0)::int  as item_count,
       coalesce(s.default_items_value_paise, 0)::bigint as default_items_value_paise,
       coalesce(o.option_count, 0)::int as option_count,
       (coalesce(s.slot_count, 0) > 0 and s.slots_available = s.slot_count) as is_available,
       cb.created_at, cb.updated_at
  from combos cb
  left join lateral (
    select count(*) as slot_count, sum(sl.qty) as item_count, sum(sl.qty * dp.price_paise) as default_items_value_paise,
           count(*) filter (where exists (select 1 from combo_slot_options x join inventory i on i.product_id = x.product_id
                                           where x.slot_id = sl.id and i.qty_available >= sl.qty)) as slots_available
      from combo_slots sl join products dp on dp.id = sl.default_product_id
     where sl.combo_id = cb.id) s on true
  left join lateral (
    select count(*) as option_count from combo_slot_options x join combo_slots sl on sl.id = x.slot_id where sl.combo_id = cb.id) o on true;

-- ---------------------------------------------------------------------
-- Stock
-- ---------------------------------------------------------------------

-- on_hand / reserved / available and the in | low | out status for every product (also those without an inventory row).
create or replace view v_inventory_status with (security_invoker = true) as
select p.id as product_id, p.sku, p.name, p.status as product_status,
       c.slug as category_slug,
       coalesce(i.qty_on_hand, 0)         as qty_on_hand,
       coalesce(i.qty_reserved, 0)        as qty_reserved,
       coalesce(i.qty_available, 0)       as qty_available,
       coalesce(i.low_stock_threshold, 3) as low_stock_threshold,
       coalesce(i.allow_backorder, false) as allow_backorder,
       coalesce(i.stock_status, 'out')    as stock_status,
       (coalesce(i.stock_status, 'out') <> 'in') as needs_attention,
       mv.last_movement_at,
       i.updated_at
  from products p
  join categories c on c.id = p.category_id
  left join inventory i on i.product_id = p.id
  left join lateral (select max(m.created_at) as last_movement_at from inventory_movements m where m.product_id = p.id) mv on true;

-- ---------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------

-- One row per order: order + customer snapshot + totals + item count + payment and notification state.
create or replace view v_order_summary with (security_invoker = true) as
select o.id as order_id, o.order_no,
       o.status, s.label as status_label, o.payment_status,
       o.placed_at, o.confirmed_at, o.delivered_at, o.cancelled_at, o.delivery_date,
       o.customer_id, o.customer_name, o.phone, o.email,
       o.city, o.state, o.pincode, o.zone_type,
       o.subtotal_paise, o.discount_paise, o.coupon_code,
       o.shipping_paise, (o.shipping_paise is null) as shipping_to_be_confirmed,
       o.total_paise,
       coalesce(it.item_count, 0)::int as item_count,
       coalesce(it.line_count, 0)::int as line_count,
       pay.status          as latest_payment_status,
       pay.method          as latest_payment_method,
       pay.provider_txn_id as latest_payment_txn_id,
       ntf.last_status     as last_notification_status,
       coalesce(ntf.failed_count, 0)::int as failed_notification_count,
       o.visitor_id, o.created_at, o.updated_at
  from orders o
  join order_statuses s on s.code = o.status
  left join lateral (select sum(i.qty) as item_count, count(*) as line_count from order_items i where i.order_id = o.id) it on true
  left join lateral (select p.status, p.method, p.provider_txn_id from payments p where p.order_id = o.id order by p.created_at desc, p.id desc limit 1) pay on true
  left join lateral (select (array_agg(n.status order by n.created_at desc, n.id desc))[1] as last_status,
                            count(*) filter (where n.status = 'failed') as failed_count
                       from notifications n where n.order_id = o.id) ntf on true;

-- v_order_summary plus address, notes and the child rows as JSON arrays. Meant for single-order lookups
--   select * from v_order_detail where order_no = 'VG-20250101-ABCD'
create or replace view v_order_detail with (security_invoker = true) as
select sm.*,
       o.address_line1, o.address_line2, o.landmark, o.notes, o.delivery_note,
       (select coalesce(jsonb_agg(jsonb_build_object(
                 'id', i.id, 'type', i.item_type, 'product_id', i.product_id, 'combo_id', i.combo_id, 'name', i.name, 'meta', i.meta,
                 'finish', i.finish, 'qty', i.qty, 'unit_price_paise', i.unit_price_paise, 'line_total_paise', i.line_total_paise,
                 'config', i.config) order by i.name), '[]'::jsonb)
          from order_items i where i.order_id = o.id) as items,
       (select coalesce(jsonb_agg(jsonb_build_object(
                 'from', h.from_status, 'to', h.to_status, 'note', h.note, 'by', a.name, 'at', h.created_at) order by h.created_at, h.id), '[]'::jsonb)
          from order_status_history h left join admin_users a on a.id = h.admin_id where h.order_id = o.id) as status_history,
       (select coalesce(jsonb_agg(jsonb_build_object(
                 'id', p.id, 'provider', p.provider, 'txn_id', p.provider_txn_id, 'amount_paise', p.amount_paise, 'status', p.status,
                 'method', p.method, 'at', p.created_at) order by p.created_at), '[]'::jsonb)
          from payments p where p.order_id = o.id) as payments,
       (select coalesce(jsonb_agg(jsonb_build_object(
                 'id', n.id, 'template', n.template, 'channel', n.channel, 'status', n.status, 'attempts', n.attempts,
                 'error', n.error, 'at', n.created_at) order by n.created_at), '[]'::jsonb)
          from notifications n where n.order_id = o.id) as notifications
  from v_order_summary sm
  join orders o on o.id = sm.order_id;

-- Customers with lifetime order statistics (customers are identified by mobile number).
create or replace view v_customer_summary with (security_invoker = true) as
select cu.id as customer_id, cu.name, cu.phone, cu.email, cu.created_at,
       coalesce(x.live_orders, 0)::int      as live_order_count,
       coalesce(x.sold_orders, 0)::int      as sold_order_count,
       coalesce(x.cancelled_orders, 0)::int as cancelled_order_count,
       coalesce(x.lifetime_value_paise, 0)::bigint as lifetime_value_paise,
       round(x.lifetime_value_paise / nullif(x.sold_orders, 0))::bigint as avg_order_value_paise,
       x.first_order_at, x.last_order_at
  from customers cu
  left join lateral (
    select count(*) filter (where s.is_live) as live_orders,
           count(*) filter (where s.is_sold) as sold_orders,
           count(*) filter (where o.status = 'cancelled') as cancelled_orders,
           sum(o.total_paise) filter (where s.is_sold) as lifetime_value_paise,
           min(o.placed_at) as first_order_at, max(o.placed_at) as last_order_at
      from orders o join order_statuses s on s.code = o.status
     where o.customer_id = cu.id) x on true;

-- ---------------------------------------------------------------------
-- Coupons
-- ---------------------------------------------------------------------

-- Coupon rules, lifecycle state and what it actually produced: every redemption row (the app deletes the row when an order
-- is cancelled), discount granted, and the revenue of orders that were sold (confirmed or later).
-- counter_in_sync = false means coupons.used_count drifted from the redemption rows and needs a look.
create or replace view v_coupon_performance with (security_invoker = true) as
select c.id as coupon_id, c.code, c.description, c.discount_type, c.value,
       c.min_subtotal_paise, c.max_discount_paise, c.starts_at, c.ends_at,
       c.usage_limit_total, c.usage_limit_per_customer, c.first_order_only, c.is_active, c.used_count,
       coalesce(r.redemptions, 0)::int as redemption_count,
       coalesce(r.discount_paise, 0)::bigint as discount_given_paise,
       coalesce(r.revenue_paise, 0)::bigint  as order_revenue_paise,
       coalesce(r.customers, 0)::int as unique_customers,
       r.first_redeemed_at, r.last_redeemed_at,
       case when c.usage_limit_total is null then null else greatest(c.usage_limit_total - c.used_count, 0) end as remaining_uses,
       case when not c.is_active then 'inactive'
            when c.starts_at is not null and c.starts_at > now() then 'scheduled'
            when c.ends_at is not null and c.ends_at <= now() then 'expired'
            when c.usage_limit_total is not null and c.used_count >= c.usage_limit_total then 'exhausted'
            else 'live' end as lifecycle_state,
       (c.used_count = coalesce(r.redemptions, 0)) as counter_in_sync
  from coupons c
  left join lateral (
    select count(*) as redemptions, sum(rd.discount_paise) as discount_paise, sum(o.total_paise) filter (where s.is_sold) as revenue_paise,
           count(distinct rd.phone) as customers, min(rd.created_at) as first_redeemed_at, max(rd.created_at) as last_redeemed_at
      from coupon_redemptions rd
      join orders o on o.id = rd.order_id
      join order_statuses s on s.code = o.status
     where rd.coupon_id = c.id) r on true;
