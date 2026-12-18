-- =====================================================================
-- 008 · Customer accounts
--
-- Adds a customer identity model that is completely separate from admin_users:
--   customers               the person / contact record (guest OR registered) - unchanged key, new lifecycle + consent columns
--   customer_identities     how a customer proves who they are: e-mail + password, verified mobile number (OTP)
--   customer_sessions       rotating, hashed refresh tokens (one family per login) with reuse detection and revocation
--   customer_otp_challenges hashed one-time codes (login / phone verification) with expiry, attempt limit and resend throttle
--   customer_password_resets hashed, single-use, expiring reset tokens
--   customer_addresses      saved delivery addresses (labelled, one default)
--   wishlist_items          server-side wishlist
--   customer_security_events append-only security trail (logins, lockouts, token reuse, resets, claims)
-- plus carts.customer_id (cart follows the customer across devices) and coupon_redemptions.customer_id (per-customer
-- coupon rules), a read model (v_customer_account) and fn_anonymise_customer() for erasure requests.
--
-- Same rules as 003: additive, idempotent, transactional (the runner wraps the file), data-preserving, PG15+ / PGlite.
-- Comments for every new object are in 009. All new tables get RLS (also enabled here explicitly) and no anon privileges.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. customers: account lifecycle + consent
-- ---------------------------------------------------------------------
alter table customers add column if not exists account_status text not null default 'guest';
alter table customers add column if not exists registered_at timestamptz;
alter table customers add column if not exists last_login_at timestamptz;
alter table customers add column if not exists deactivated_at timestamptz;
alter table customers add column if not exists anonymised_at timestamptz;
alter table customers add column if not exists whatsapp_opt_in boolean not null default true;
alter table customers add column if not exists whatsapp_opt_in_at timestamptz;
alter table customers add column if not exists marketing_opt_in boolean not null default false;
alter table customers add column if not exists marketing_opt_in_at timestamptz;

do $mig$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.customers'::regclass and conname = 'ck_customers__account_status') then
    alter table customers add constraint ck_customers__account_status check (account_status in ('guest', 'active', 'deactivated', 'anonymised'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.customers'::regclass and conname = 'ck_customers__lifecycle') then
    alter table customers add constraint ck_customers__lifecycle check (
      (account_status <> 'guest' or registered_at is null)
      and (account_status <> 'active' or registered_at is not null)
      and (account_status <> 'deactivated' or (deactivated_at is not null and registered_at is not null))
      and (account_status <> 'anonymised' or anonymised_at is not null));
  end if;

  -- an erased customer keeps its row (orders reference it) but no longer has a real phone number
  if exists (select 1 from pg_constraint where conrelid = 'public.customers'::regclass and conname = 'ck_customers__phone_format'
              and pg_get_constraintdef(oid) not like '%erased%') then
    alter table customers drop constraint ck_customers__phone_format;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.customers'::regclass and conname = 'ck_customers__phone_format') then
    alter table customers add constraint ck_customers__phone_format
      check (phone ~ '^[6-9][0-9]{9}$' or (account_status = 'anonymised' and phone ~ '^erased-[0-9a-f]{32}$'));
  end if;

  -- Phone numbers were globally unique (guests are identified by phone). Registered accounts can legitimately share an
  -- unverified contact phone with a guest row, so uniqueness now applies to guest rows only; ownership of a phone is
  -- enforced by the verified identity in customer_identities.
  if exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uq_customers__phone') then
    drop index uq_customers__phone;
  end if;
end $mig$;

create unique index if not exists uq_customers__phone_guest on customers (phone) where account_status = 'guest';
create index if not exists ix_customers__phone on customers (phone);

-- ---------------------------------------------------------------------
-- 2. credentials
-- ---------------------------------------------------------------------
create table if not exists customer_identities (
  id                  uuid        not null default gen_random_uuid(),
  customer_id         uuid        not null,
  kind                text        not null,
  identifier          text        not null,
  password_hash       text,
  verified_at         timestamptz,
  failed_attempts     int         not null default 0,
  locked_until        timestamptz,
  password_changed_at timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint pk_customer_identities primary key (id),
  constraint fk_customer_identities__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint uq_customer_identities__kind_identifier unique (kind, identifier),
  constraint uq_customer_identities__customer_id_kind unique (customer_id, kind),
  constraint ck_customer_identities__kind check (kind in ('email', 'phone')),
  constraint ck_customer_identities__identifier_format check (
    (kind = 'email' and identifier ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and identifier = lower(identifier) and char_length(identifier) <= 254)
    or (kind = 'phone' and identifier ~ '^[6-9][0-9]{9}$')),
  constraint ck_customer_identities__password_by_kind check (
    (kind = 'email' and password_hash is not null and char_length(password_hash) between 20 and 100)
    or (kind = 'phone' and password_hash is null)),
  constraint ck_customer_identities__failed_attempts_nonneg check (failed_attempts >= 0)
);

create table if not exists customer_sessions (
  id             uuid        not null default gen_random_uuid(),
  customer_id    uuid        not null,
  family_id      uuid        not null,
  token_hash     text        not null,
  auth_method    text        not null,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  rotated_at     timestamptz,
  revoked_at     timestamptz,
  revoked_reason text,
  ip_hash        text,
  constraint pk_customer_sessions primary key (id),
  constraint fk_customer_sessions__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint uq_customer_sessions__token_hash unique (token_hash),
  constraint ck_customer_sessions__token_hash_format check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint ck_customer_sessions__auth_method check (auth_method in ('password', 'otp')),
  constraint ck_customer_sessions__expiry check (expires_at > created_at),
  constraint ck_customer_sessions__revoked_reason check (
    (revoked_at is null and revoked_reason is null)
    or (revoked_at is not null and revoked_reason is not null and revoked_reason in ('logout', 'logout_all', 'reuse_detected', 'password_changed', 'deactivated', 'expired_account', 'anonymised'))),
  constraint ck_customer_sessions__ip_hash_format check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')
);
create index if not exists ix_customer_sessions__customer_id on customer_sessions (customer_id);
create index if not exists ix_customer_sessions__family_id on customer_sessions (family_id);
create index if not exists ix_customer_sessions__expires_at on customer_sessions (expires_at);

create table if not exists customer_otp_challenges (
  id           uuid        not null default gen_random_uuid(),
  purpose      text        not null,
  phone        text        not null,
  customer_id  uuid,
  code_hash    text        not null,
  attempts     int         not null default 0,
  max_attempts int         not null default 5,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  ip_hash      text,
  constraint pk_customer_otp_challenges primary key (id),
  constraint fk_customer_otp_challenges__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint ck_customer_otp_challenges__purpose check (purpose in ('login', 'verify_phone')),
  constraint ck_customer_otp_challenges__phone_format check (phone ~ '^[6-9][0-9]{9}$'),
  constraint ck_customer_otp_challenges__code_hash_format check (code_hash ~ '^[0-9a-f]{64}$'),
  constraint ck_customer_otp_challenges__attempts check (attempts >= 0 and max_attempts between 1 and 10 and attempts <= max_attempts),
  constraint ck_customer_otp_challenges__expiry check (expires_at > created_at),
  constraint ck_customer_otp_challenges__verify_needs_customer check (purpose <> 'verify_phone' or customer_id is not null),
  constraint ck_customer_otp_challenges__ip_hash_format check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')
);
create index if not exists ix_customer_otp_challenges__phone_purpose_created_at on customer_otp_challenges (phone, purpose, created_at desc);
create index if not exists ix_customer_otp_challenges__customer_id on customer_otp_challenges (customer_id);
create index if not exists ix_customer_otp_challenges__expires_at on customer_otp_challenges (expires_at);

create table if not exists customer_password_resets (
  id          uuid        not null default gen_random_uuid(),
  customer_id uuid        not null,
  token_hash  text        not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  ip_hash     text,
  constraint pk_customer_password_resets primary key (id),
  constraint fk_customer_password_resets__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint uq_customer_password_resets__token_hash unique (token_hash),
  constraint ck_customer_password_resets__token_hash_format check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint ck_customer_password_resets__expiry check (expires_at > created_at),
  constraint ck_customer_password_resets__ip_hash_format check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')
);
create index if not exists ix_customer_password_resets__customer_id on customer_password_resets (customer_id);
create index if not exists ix_customer_password_resets__expires_at on customer_password_resets (expires_at);

-- ---------------------------------------------------------------------
-- 3. saved addresses and wishlist
-- ---------------------------------------------------------------------
create table if not exists customer_addresses (
  id          uuid        not null default gen_random_uuid(),
  customer_id uuid        not null,
  label       text        not null default 'Home',
  name        text        not null,
  phone       text        not null,
  line1       text        not null,
  line2       text,
  landmark    text,
  city        text        not null,
  state       text        not null,
  pincode     text        not null,
  is_default  boolean     not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint pk_customer_addresses primary key (id),
  constraint fk_customer_addresses__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint ck_customer_addresses__phone_format check (phone ~ '^[6-9][0-9]{9}$'),
  constraint ck_customer_addresses__pincode_format check (pincode ~ '^[1-9][0-9]{5}$'),
  constraint ck_customer_addresses__text_limits check (
    char_length(btrim(label)) between 1 and 40 and char_length(btrim(name)) between 1 and 100
    and char_length(btrim(line1)) between 1 and 300 and char_length(line2) <= 300 and char_length(landmark) <= 200
    and char_length(btrim(city)) between 1 and 100 and char_length(btrim(state)) between 1 and 100)
);
create unique index if not exists uq_customer_addresses__customer_id_default on customer_addresses (customer_id) where is_default;
create unique index if not exists uq_customer_addresses__customer_id_label_ci on customer_addresses (customer_id, lower(label));

create table if not exists wishlist_items (
  id          uuid        not null default gen_random_uuid(),
  customer_id uuid        not null,
  product_id  uuid        not null,
  created_at  timestamptz not null default now(),
  constraint pk_wishlist_items primary key (id),
  constraint fk_wishlist_items__customer_id foreign key (customer_id) references customers (id) on delete cascade,
  constraint fk_wishlist_items__product_id foreign key (product_id) references products (id) on delete cascade,
  constraint uq_wishlist_items__customer_id_product_id unique (customer_id, product_id)
);
create index if not exists ix_wishlist_items__product_id on wishlist_items (product_id);

-- ---------------------------------------------------------------------
-- 4. security trail (append-only; the FK's set-null is the only rewrite allowed)
-- ---------------------------------------------------------------------
create table if not exists customer_security_events (
  id          bigserial   not null,
  customer_id uuid,
  event       text        not null,
  ip_hash     text,
  detail      jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  constraint pk_customer_security_events primary key (id),
  constraint fk_customer_security_events__customer_id foreign key (customer_id) references customers (id) on delete set null,
  constraint ck_customer_security_events__event check (event in (
    'register', 'login_success', 'login_failed', 'login_locked', 'logout', 'logout_all', 'refresh_reuse_detected',
    'otp_requested', 'otp_verified', 'otp_failed', 'phone_verified', 'password_changed',
    'password_reset_requested', 'password_reset_completed', 'orders_claimed', 'deactivated', 'reactivated', 'anonymised')),
  constraint ck_customer_security_events__ip_hash_format check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$'),
  constraint ck_customer_security_events__detail_object check (jsonb_typeof(detail) = 'object')
);
create index if not exists ix_customer_security_events__customer_id_created_at on customer_security_events (customer_id, created_at desc);
create index if not exists ix_customer_security_events__created_at on customer_security_events (created_at);

create or replace function fn_customer_security_events_guard() returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  if (to_jsonb(new) - 'customer_id') is distinct from (to_jsonb(old) - 'customer_id') then
    raise exception 'rows in % are append-only and cannot be modified', tg_table_name using errcode = '23514';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. links from existing tables
-- ---------------------------------------------------------------------
alter table carts add column if not exists customer_id uuid;
alter table coupon_redemptions add column if not exists customer_id uuid;

do $mig$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.carts'::regclass and conname = 'fk_carts__customer_id') then
    alter table carts add constraint fk_carts__customer_id foreign key (customer_id) references customers (id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.coupon_redemptions'::regclass and conname = 'fk_coupon_redemptions__customer_id') then
    alter table coupon_redemptions add constraint fk_coupon_redemptions__customer_id foreign key (customer_id) references customers (id) on delete set null;
  end if;
end $mig$;

create index if not exists ix_carts__customer_id_updated_at on carts (customer_id, updated_at desc) where customer_id is not null;
create index if not exists ix_coupon_redemptions__customer_id_coupon_id on coupon_redemptions (customer_id, coupon_id) where customer_id is not null;

-- ---------------------------------------------------------------------
-- 6. triggers: updated_at (historic trg_<table>_updated naming), append-only trail
-- ---------------------------------------------------------------------
do $mig$
declare t text;
begin
  foreach t in array array['customer_identities', 'customer_addresses'] loop
    if not exists (select 1 from pg_trigger where tgrelid = to_regclass('public.' || quote_ident(t)) and tgname = 'trg_' || t || '_updated' and not tgisinternal) then
      execute format('create trigger %I before update on public.%I for each row execute function public.fn_set_updated_at()', 'trg_' || t || '_updated', t);
    end if;
  end loop;
end $mig$;

drop trigger if exists trg_customer_security_events__append_only on customer_security_events;
create trigger trg_customer_security_events__append_only before update on customer_security_events
  for each row execute function fn_customer_security_events_guard();

-- ---------------------------------------------------------------------
-- 7. read model for the admin customers screen
-- ---------------------------------------------------------------------
create or replace view v_customer_account with (security_invoker = true) as
select cu.id as customer_id, cu.name, cu.phone, cu.email, cu.account_status, cu.created_at, cu.registered_at, cu.last_login_at,
       (cu.registered_at is not null) as is_registered,
       exists (select 1 from customer_identities i where i.customer_id = cu.id and i.kind = 'email') as has_password_login,
       exists (select 1 from customer_identities i where i.customer_id = cu.id and i.kind = 'email' and i.verified_at is not null) as email_verified,
       exists (select 1 from customer_identities i where i.customer_id = cu.id and i.kind = 'phone' and i.verified_at is not null) as phone_verified,
       (select count(*) from customer_addresses a where a.customer_id = cu.id)::int as address_count,
       (select count(*) from wishlist_items w where w.customer_id = cu.id)::int as wishlist_count,
       cu.whatsapp_opt_in, cu.marketing_opt_in,
       s.live_order_count, s.sold_order_count, s.cancelled_order_count, s.lifetime_value_paise, s.avg_order_value_paise, s.first_order_at, s.last_order_at
  from customers cu
  join v_customer_summary s on s.customer_id = cu.id;

-- ---------------------------------------------------------------------
-- 8. erasure: anonymise one customer (GDPR-style; see docs/DATABASE.md, "Erasing a customer")
-- ---------------------------------------------------------------------
create or replace function fn_anonymise_customer(p_customer_id uuid, p_redact_orders boolean default false) returns void
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if not exists (select 1 from public.customers where id = p_customer_id) then
    raise exception 'customer % not found', p_customer_id using errcode = 'P0002';
  end if;

  -- everything that identifies or authenticates the person
  delete from public.customer_identities       where customer_id = p_customer_id;
  delete from public.customer_sessions         where customer_id = p_customer_id;
  delete from public.customer_otp_challenges   where customer_id = p_customer_id;
  delete from public.customer_password_resets  where customer_id = p_customer_id;
  delete from public.customer_addresses        where customer_id = p_customer_id;
  delete from public.wishlist_items            where customer_id = p_customer_id;
  update public.carts set customer_id = null where customer_id = p_customer_id;

  update public.customers
     set name = 'Erased customer', email = null, phone = 'erased-' || replace(p_customer_id::text, '-', ''),
         account_status = 'anonymised', anonymised_at = now(), deactivated_at = null, last_login_at = null,
         whatsapp_opt_in = false, whatsapp_opt_in_at = null, marketing_opt_in = false, marketing_opt_in_at = null
   where id = p_customer_id;

  -- Orders are accounting records and are normally kept for the statutory period. When erasure must also reach the
  -- order snapshots, pass p_redact_orders = true: contact and address text are replaced, amounts and lines stay.
  if p_redact_orders then
    update public.notifications set to_phone = '0000000000', payload = '{}'::jsonb
     where order_id in (select id from public.orders where customer_id = p_customer_id);
    update public.coupon_redemptions set phone = '6000000000' where customer_id = p_customer_id;
    update public.orders
       set customer_name = 'Erased customer', phone = '6000000000', email = null,
           address_line1 = 'Erased', address_line2 = null, landmark = null, visitor_id = null
     where customer_id = p_customer_id;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- 9. RLS is enabled on every new table (the event trigger does it too; this keeps the file self-contained)
-- ---------------------------------------------------------------------
do $mig$
declare t text;
begin
  foreach t in array array['customer_identities', 'customer_sessions', 'customer_otp_challenges', 'customer_password_resets',
                           'customer_addresses', 'wishlist_items', 'customer_security_events'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $mig$;
