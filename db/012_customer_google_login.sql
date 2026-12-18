-- =====================================================================
-- 012 · Customer Google sign-in
-- =====================================================================

create table if not exists public.customer_google_identities (
  id             uuid        not null default gen_random_uuid(),
  customer_id    uuid        not null,
  google_sub     text        not null,
  email          text        not null,
  created_at     timestamptz not null default now(),
  constraint pk_customer_google_identities primary key (id),
  constraint fk_customer_google_identities__customer_id foreign key (customer_id) references public.customers (id) on delete cascade,
  constraint uq_customer_google_identities__customer_id unique (customer_id),
  constraint uq_customer_google_identities__google_sub unique (google_sub),
  constraint ck_customer_google_identities__subject check (char_length(google_sub) between 1 and 255),
  constraint ck_customer_google_identities__email check (
    email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and char_length(email) <= 254)
);

alter table public.customer_sessions drop constraint if exists ck_customer_sessions__auth_method;
alter table public.customer_sessions add constraint ck_customer_sessions__auth_method
  check (auth_method in ('password', 'otp', 'google'));

alter table public.customer_google_identities enable row level security;

comment on table public.customer_google_identities is 'A customer Google sign-in identity. Stores the Google subject and verified e-mail, never an ID token or client secret.';
comment on column public.customer_google_identities.id is 'Primary key (uuid).';
comment on column public.customer_google_identities.customer_id is 'Customer who owns this Google sign-in identity.';
comment on column public.customer_google_identities.google_sub is 'Stable Google account subject (sub) verified from a signed Google ID token.';
comment on column public.customer_google_identities.email is 'Lower-case e-mail verified by Google when the identity was linked; used only as proof for guest-order claims and support.';
comment on column public.customer_google_identities.created_at is 'When this Google identity was linked (UTC).';

create or replace view public.v_customer_account with (security_invoker = true) as
select cu.id as customer_id, cu.name, cu.phone, cu.email, cu.account_status, cu.created_at, cu.registered_at, cu.last_login_at,
       (cu.registered_at is not null) as is_registered,
       exists (select 1 from public.customer_identities i where i.customer_id = cu.id and i.kind = 'email') as has_password_login,
       (exists (select 1 from public.customer_identities i where i.customer_id = cu.id and i.kind = 'email' and i.verified_at is not null)
        or exists (select 1 from public.customer_google_identities g where g.customer_id = cu.id)) as email_verified,
       exists (select 1 from public.customer_identities i where i.customer_id = cu.id and i.kind = 'phone' and i.verified_at is not null) as phone_verified,
       (select count(*) from public.customer_addresses a where a.customer_id = cu.id)::int as address_count,
       (select count(*) from public.wishlist_items w where w.customer_id = cu.id)::int as wishlist_count,
       cu.whatsapp_opt_in, cu.marketing_opt_in,
       s.live_order_count, s.sold_order_count, s.cancelled_order_count, s.lifetime_value_paise, s.avg_order_value_paise, s.first_order_at, s.last_order_at
  from public.customers cu
  join public.v_customer_summary s on s.customer_id = cu.id;

comment on view public.v_customer_account is 'Admin customer list/detail read model. Includes whether the customer has a password or Google login and which contact methods are verified.';

create or replace function public.fn_anonymise_customer(p_customer_id uuid, p_redact_orders boolean default false) returns void
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_emails text[];
begin
  if not exists (select 1 from public.customers where id = p_customer_id) then
    raise exception 'customer % not found', p_customer_id using errcode = 'P0002';
  end if;

  select coalesce(array_agg(distinct lower(e)) filter (where e is not null), '{}'::text[]) into v_emails
    from (select email as e from public.customers where id = p_customer_id
          union all select identifier from public.customer_identities where customer_id = p_customer_id and kind = 'email'
          union all select email from public.customer_google_identities where customer_id = p_customer_id
          union all select email from public.orders where customer_id = p_customer_id) s;

  delete from public.customer_identities       where customer_id = p_customer_id;
  delete from public.customer_google_identities where customer_id = p_customer_id;
  delete from public.customer_sessions         where customer_id = p_customer_id;
  delete from public.customer_otp_challenges   where customer_id = p_customer_id;
  delete from public.customer_password_resets  where customer_id = p_customer_id;
  delete from public.customer_addresses        where customer_id = p_customer_id;
  delete from public.wishlist_items            where customer_id = p_customer_id;
  update public.carts set customer_id = null where customer_id = p_customer_id;

  update public.product_reviews set customer_id = null, author_name = 'Anonymous' where customer_id = p_customer_id;
  delete from public.newsletter_subscribers where email = any (v_emails);

  update public.customers
     set name = 'Erased customer', email = null, phone = 'erased-' || replace(p_customer_id::text, '-', ''),
         account_status = 'anonymised', anonymised_at = now(), deactivated_at = null, last_login_at = null,
         whatsapp_opt_in = false, whatsapp_opt_in_at = null, marketing_opt_in = false, marketing_opt_in_at = null
   where id = p_customer_id;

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

revoke all on function public.fn_anonymise_customer(uuid, boolean) from public;
