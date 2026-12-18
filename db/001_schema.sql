-- =====================================================================
-- Videm's Gallery · PostgreSQL schema (PostgreSQL 15+, works on Supabase)
-- Run once in the Supabase SQL editor (or `npm run db:migrate`).
-- Conventions
--   * money is stored as integer PAISE (₹1 = 100 paise): never floats
--   * ids are uuid (gen_random_uuid), timestamps are timestamptz (UTC)
--   * enums are text + CHECK constraints (easy to extend with a migration)
--   * every table has RLS enabled with NO policies: only the backend (a
--     direct Postgres connection) can read/write. Supabase's public anon
--     key therefore cannot touch any data.
-- =====================================================================

-- ---------- helpers ----------
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- ---------- admin users ----------
create table if not exists admin_users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  password_hash text not null,
  name          text not null,
  role          text not null default 'staff' check (role in ('owner','admin','staff')),
  is_active     boolean not null default true,
  failed_logins int not null default 0,
  locked_until  timestamptz,
  last_login_at timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index if not exists admin_users_email_uq on admin_users (lower(email));

-- ---------- catalogue ----------
create table if not exists categories (
  id          uuid primary key default gen_random_uuid(),
  parent_id   uuid references categories(id) on delete set null,
  slug        text not null unique,
  name        text not null,
  description text,
  kind        text,                      -- illustration type until photos exist (sofa, bed, ...)
  tone        text,                      -- illustration colour (#rrggbb)
  image_url   text,
  sort_order  int  not null default 0,
  is_active   boolean not null default true,
  meta_title  text,
  meta_description text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists categories_parent_idx on categories (parent_id);

create table if not exists products (
  id           uuid primary key default gen_random_uuid(),
  sku          text not null unique,
  slug         text not null unique,
  name         text not null,
  description  text,
  category_id  uuid not null references categories(id) on delete restrict,
  material     text,
  kind         text,
  tone         text,
  price_paise  bigint not null check (price_paise >= 0),
  mrp_paise    bigint not null check (mrp_paise >= 0),
  tag          text,                     -- 'New', 'Bestseller', ...
  status       text not null default 'draft' check (status in ('draft','active','archived')),
  specs        jsonb not null default '{}'::jsonb,   -- dimensions, weight, warranty, ...
  rating_avg   numeric(3,2) not null default 0,
  rating_count int not null default 0,
  meta_title   text,
  meta_description text,
  search       tsvector generated always as (
                 to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(material,'') || ' ' || coalesce(description,''))
               ) stored,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (mrp_paise >= price_paise)
);
create index if not exists products_category_idx on products (category_id) where status = 'active';
create index if not exists products_status_idx   on products (status);
create index if not exists products_search_idx   on products using gin (search);
create index if not exists products_price_idx    on products (price_paise);

create table if not exists product_images (
  id          uuid primary key default gen_random_uuid(),
  product_id  uuid not null references products(id) on delete cascade,
  url         text not null,             -- Supabase Storage / CDN url
  alt         text,
  sort_order  int not null default 0,
  is_primary  boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists product_images_product_idx on product_images (product_id, sort_order);
create unique index if not exists product_images_one_primary on product_images (product_id) where is_primary;

-- finishes / colours (price_delta can be negative)
create table if not exists product_variants (
  id               uuid primary key default gen_random_uuid(),
  product_id       uuid not null references products(id) on delete cascade,
  name             text not null,
  swatch_hex       text,
  price_delta_paise bigint not null default 0,
  sort_order       int not null default 0,
  is_active        boolean not null default true,
  unique (product_id, name)
);

-- stock: one row per product (reserved = held for unpaid orders)
create table if not exists inventory (
  product_id          uuid primary key references products(id) on delete cascade,
  qty_on_hand         int not null default 0 check (qty_on_hand >= 0),
  qty_reserved        int not null default 0 check (qty_reserved >= 0),
  low_stock_threshold int not null default 3 check (low_stock_threshold >= 0),
  allow_backorder     boolean not null default false,
  updated_at          timestamptz not null default now(),
  check (qty_reserved <= qty_on_hand or allow_backorder)
);

create table if not exists inventory_movements (
  id          bigserial primary key,
  product_id  uuid not null references products(id) on delete cascade,
  delta       int not null,              -- +received / -sold / adjustments
  reason      text not null check (reason in ('initial','restock','adjustment','reserve','release','sale','return','import')),
  order_id    uuid,
  admin_id    uuid references admin_users(id) on delete set null,
  note        text,
  created_at  timestamptz not null default now()
);
create index if not exists inventory_movements_product_idx on inventory_movements (product_id, created_at desc);

-- ---------- combos ----------
-- final combo price = base_price + sum((chosen.price - default.price) * qty)  (computed server-side)
create table if not exists combos (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique,
  name        text not null,
  room        text,
  blurb       text,
  image_url   text,
  base_price_paise bigint not null check (base_price_paise >= 0),
  mrp_paise        bigint not null check (mrp_paise >= 0),
  status      text not null default 'draft' check (status in ('draft','active','archived')),
  sort_order  int not null default 0,
  meta_title  text,
  meta_description text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists combo_slots (
  id                 uuid primary key default gen_random_uuid(),
  combo_id           uuid not null references combos(id) on delete cascade,
  label              text not null,
  default_product_id uuid not null references products(id) on delete restrict,
  qty                int  not null default 1 check (qty >= 1),
  sort_order         int  not null default 0
);
create index if not exists combo_slots_combo_idx on combo_slots (combo_id, sort_order);

-- eligible replacements for a slot (include the default product too)
create table if not exists combo_slot_options (
  slot_id    uuid not null references combo_slots(id) on delete cascade,
  product_id uuid not null references products(id) on delete restrict,
  sort_order int  not null default 0,
  primary key (slot_id, product_id)
);

-- ---------- coupons ----------
create table if not exists coupons (
  id            uuid primary key default gen_random_uuid(),
  code          text not null,
  description   text,
  discount_type text not null check (discount_type in ('percent','fixed')),
  value         bigint not null check (value > 0),          -- percent: 1-100, fixed: paise
  min_subtotal_paise  bigint not null default 0 check (min_subtotal_paise >= 0),
  max_discount_paise  bigint check (max_discount_paise is null or max_discount_paise > 0),
  starts_at     timestamptz,
  ends_at       timestamptz,
  usage_limit_total        int check (usage_limit_total is null or usage_limit_total > 0),
  usage_limit_per_customer int check (usage_limit_per_customer is null or usage_limit_per_customer > 0),
  first_order_only boolean not null default false,
  rules         jsonb not null default '{}'::jsonb,         -- dynamic rules: {"categories":[slug], "products":[sku], "combos":[slug], "excludeSale":true}
  used_count    int not null default 0,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (discount_type <> 'percent' or value <= 100),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);
create unique index if not exists coupons_code_uq on coupons (upper(code));

-- ---------- delivery ----------
-- A pincode maps to at most one zone; unmapped pincodes are treated as "outside / manual".
create table if not exists delivery_zones (
  id                uuid primary key default gen_random_uuid(),
  name              text not null,
  zone_type         text not null check (zone_type in ('within','outside')),
  radius_km         int,
  charge_paise      bigint not null default 0 check (charge_paise >= 0),
  free_above_paise  bigint check (free_above_paise is null or free_above_paise >= 0),
  est_days_min      int,
  est_days_max      int,
  is_serviceable    boolean not null default true,
  notes             text,
  sort_order        int not null default 0,
  is_active         boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create table if not exists delivery_zone_pincodes (
  pincode  text primary key check (pincode ~ '^[1-9][0-9]{5}$'),
  zone_id  uuid not null references delivery_zones(id) on delete cascade
);
create index if not exists delivery_zone_pincodes_zone_idx on delivery_zone_pincodes (zone_id);

-- ---------- customers & orders ----------
create table if not exists customers (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  phone       text not null check (phone ~ '^[6-9][0-9]{9}$'),
  email       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists customers_phone_uq on customers (phone);

create table if not exists orders (
  id             uuid primary key default gen_random_uuid(),
  order_no       text not null unique,                    -- VG-YYYYMMDD-XXXX (shown to customer)
  customer_id    uuid references customers(id) on delete set null,
  customer_name  text not null,
  phone          text not null,
  email          text,
  address_line1  text not null,
  address_line2  text,
  landmark       text,
  city           text not null,
  state          text not null,
  pincode        text not null check (pincode ~ '^[1-9][0-9]{5}$'),
  zone_id        uuid references delivery_zones(id) on delete set null,
  zone_type      text not null default 'within' check (zone_type in ('within','outside')),
  notes          text,
  subtotal_paise bigint not null check (subtotal_paise >= 0),
  discount_paise bigint not null default 0 check (discount_paise >= 0),
  coupon_id      uuid references coupons(id) on delete set null,
  coupon_code    text,
  shipping_paise bigint,                                  -- null = to be confirmed (outside zone)
  total_paise    bigint not null check (total_paise >= 0),
  status         text not null default 'pending_payment' check (status in
                   ('pending_payment','confirmed','processing','packed','out_for_delivery','delivered','cancelled','refunded')),
  payment_status text not null default 'pending' check (payment_status in
                   ('pending','paid','failed','refunded','partially_refunded')),
  delivery_date  date,
  delivery_note  text,                                    -- admin-side notes (driver, slot ...)
  visitor_id     text,                                    -- links the order to analytics
  placed_at      timestamptz not null default now(),
  confirmed_at   timestamptz,
  delivered_at   timestamptz,
  cancelled_at   timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists orders_status_idx   on orders (status, placed_at desc);
create index if not exists orders_phone_idx    on orders (phone);
create index if not exists orders_customer_idx on orders (customer_id);
create index if not exists orders_placed_idx   on orders (placed_at desc);

create table if not exists order_items (
  id               uuid primary key default gen_random_uuid(),
  order_id         uuid not null references orders(id) on delete cascade,
  item_type        text not null check (item_type in ('product','combo')),
  product_id       uuid references products(id) on delete set null,
  combo_id         uuid references combos(id) on delete set null,
  name             text not null,                         -- snapshot at purchase time
  meta             text,
  finish           text,
  qty              int  not null check (qty >= 1),
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  line_total_paise bigint not null check (line_total_paise >= 0),
  config           jsonb,                                 -- combo: [{slot,productId,name,qty,unitPaise,deltaPaise}]
  check ((item_type = 'product' and product_id is not null) or (item_type = 'combo' and combo_id is not null))
);
create index if not exists order_items_order_idx   on order_items (order_id);
create index if not exists order_items_product_idx on order_items (product_id);

create table if not exists order_status_history (
  id          bigserial primary key,
  order_id    uuid not null references orders(id) on delete cascade,
  from_status text,
  to_status   text not null,
  note        text,
  admin_id    uuid references admin_users(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists order_status_history_order_idx on order_status_history (order_id, created_at);

create table if not exists coupon_redemptions (
  id             uuid primary key default gen_random_uuid(),
  coupon_id      uuid not null references coupons(id) on delete cascade,
  order_id       uuid not null references orders(id) on delete cascade,
  phone          text not null,
  discount_paise bigint not null check (discount_paise >= 0),
  created_at     timestamptz not null default now(),
  unique (coupon_id, order_id)
);
create index if not exists coupon_redemptions_phone_idx on coupon_redemptions (coupon_id, phone);

-- ---------- payments (Juspay) ----------
create table if not exists payments (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references orders(id) on delete cascade,
  provider           text not null default 'juspay',
  provider_order_id  text,
  provider_txn_id    text,
  amount_paise       bigint not null check (amount_paise >= 0),
  status             text not null default 'created' check (status in ('created','pending','success','failed','refunded','partially_refunded')),
  method             text,
  raw                jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists payments_order_idx on payments (order_id);
create unique index if not exists payments_provider_txn_uq on payments (provider, provider_txn_id) where provider_txn_id is not null;

-- ---------- notifications (Twilio WhatsApp) ----------
create table if not exists notifications (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid references orders(id) on delete cascade,
  channel     text not null default 'whatsapp' check (channel in ('whatsapp','sms','email')),
  template    text not null,                              -- order_confirmed, out_for_delivery, ...
  to_phone    text not null,
  status      text not null default 'queued' check (status in ('queued','sent','delivered','read','failed')),
  provider_sid text,
  error       text,
  payload     jsonb,
  attempts    int not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists notifications_order_idx  on notifications (order_id);
create index if not exists notifications_status_idx on notifications (status, created_at);

-- ---------- carts & analytics (first-party, no 3rd party) ----------
create table if not exists carts (
  id          uuid primary key default gen_random_uuid(),
  visitor_id  text not null,
  items       jsonb not null default '[]'::jsonb,
  item_count  int  not null default 0,
  subtotal_paise bigint not null default 0,
  status      text not null default 'active' check (status in ('active','converted','abandoned')),
  order_id    uuid references orders(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists carts_one_active_per_visitor on carts (visitor_id) where status = 'active';
create index if not exists carts_status_updated_idx on carts (status, updated_at);

create table if not exists analytics_sessions (
  id          uuid primary key default gen_random_uuid(),
  visitor_id  text not null,
  started_at  timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  device      text check (device in ('mobile','tablet','desktop')),
  referrer    text,
  utm_source  text,
  utm_medium  text,
  utm_campaign text,
  landing_path text,
  ip_hash     text                                         -- hashed, never raw IP
);
create index if not exists analytics_sessions_visitor_idx on analytics_sessions (visitor_id, started_at desc);
create index if not exists analytics_sessions_started_idx on analytics_sessions (started_at desc);

create table if not exists analytics_events (
  id          bigserial primary key,
  session_id  uuid references analytics_sessions(id) on delete set null,
  visitor_id  text not null,
  event_type  text not null check (event_type in
                ('page_view','product_view','product_click','category_view','combo_view','search',
                 'add_to_cart','remove_from_cart','begin_checkout','coupon_applied','order_placed','wishlist_add')),
  product_id  uuid references products(id) on delete set null,
  category_id uuid references categories(id) on delete set null,
  combo_id    uuid references combos(id) on delete set null,
  order_id    uuid references orders(id) on delete set null,
  path        text,
  props       jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists analytics_events_type_time_idx on analytics_events (event_type, created_at desc);
create index if not exists analytics_events_product_idx   on analytics_events (product_id, event_type) where product_id is not null;
create index if not exists analytics_events_visitor_idx   on analytics_events (visitor_id, created_at);
create index if not exists analytics_events_time_idx      on analytics_events (created_at desc);

-- ---------- bulk import ----------
create table if not exists import_batches (
  id          uuid primary key default gen_random_uuid(),
  admin_id    uuid references admin_users(id) on delete set null,
  kind        text not null default 'products' check (kind in ('products','stock','prices','images')),
  filename    text,
  status      text not null default 'validated' check (status in ('validated','applied','failed','rolled_back')),
  total_rows  int not null default 0,
  ok_rows     int not null default 0,
  error_rows  int not null default 0,
  errors      jsonb not null default '[]'::jsonb,           -- [{row, field, message}]
  summary     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  applied_at  timestamptz
);

-- ---------- settings & audit ----------
create table if not exists settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists audit_log (
  id         bigserial primary key,
  admin_id   uuid references admin_users(id) on delete set null,
  action     text not null,                                 -- 'product.update', 'order.status', ...
  entity     text not null,
  entity_id  text,
  diff       jsonb,
  ip         text,
  created_at timestamptz not null default now()
);
create index if not exists audit_log_entity_idx on audit_log (entity, entity_id, created_at desc);
create index if not exists audit_log_time_idx   on audit_log (created_at desc);

-- ---------- updated_at triggers ----------
do $$
declare t text;
begin
  foreach t in array array['admin_users','categories','products','inventory','combos','coupons','delivery_zones',
                           'customers','orders','payments','notifications','carts','settings']
  loop
    execute format('drop trigger if exists trg_%1$s_updated on %1$I', t);
    execute format('create trigger trg_%1$s_updated before update on %1$I for each row execute function set_updated_at()', t);
  end loop;
end $$;

-- ---------- reporting views (used by the admin dashboard) ----------
create or replace view v_daily_sales as
  select date_trunc('day', placed_at)::date as day,
         count(*)                                         as orders,
         coalesce(sum(total_paise),0)                     as revenue_paise,
         coalesce(sum(discount_paise),0)                  as discount_paise
  from orders
  where status not in ('cancelled','refunded') and payment_status in ('paid','pending')
  group by 1;

create or replace view v_product_funnel as
  select p.id as product_id, p.name,
         count(*) filter (where e.event_type = 'product_view')  as views,
         count(*) filter (where e.event_type = 'product_click') as clicks,
         count(*) filter (where e.event_type = 'add_to_cart')   as adds
  from products p
  left join analytics_events e on e.product_id = p.id
  group by p.id, p.name;

create or replace view v_abandoned_carts as
  select id, visitor_id, item_count, subtotal_paise, updated_at
  from carts
  where status = 'active' and item_count > 0 and updated_at < now() - interval '1 hour';

-- ---------- lock down for Supabase (RLS on, no policies) ----------
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema public from anon';
    execute 'revoke all on all sequences in schema public from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on all tables in schema public from authenticated';
    execute 'revoke all on all sequences in schema public from authenticated';
  end if;
end $$;
