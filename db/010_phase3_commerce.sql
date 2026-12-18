-- =====================================================================
-- 010 · Phase 3 commerce: newsletter, verified product reviews, GST invoices
--
--   newsletter_subscribers   single opt-in mailing list (the app never sends; admins export a CSV for an e-mail tool)
--   product_reviews          verified-purchase reviews, moderated before they are shown
--   invoice_counters         gapless invoice serial per Indian financial year (April-March), row-locked by the API
--   products.hsn_code / gst_rate                       per-product tax classification (null = store defaults)
--   orders.invoice_no / invoice_date / invoice_snapshot assigned once, when an order first reaches "confirmed"
--   products.rating_avg / rating_count                 now derived from approved reviews (trigger); sample ratings reset
--   fn_anonymise_customer                              also de-identifies reviews and deletes mailing-list rows
--
-- Same rules as 003: additive, idempotent, transactional (the runner wraps the file), data-preserving, PG15+ / PGlite.
-- Comments for every new object are at the end of this file. New tables get RLS and no anon privileges.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. products: tax classification (null = use settings.invoice defaults: HSN 9403, 18 %)
-- ---------------------------------------------------------------------
alter table products add column if not exists hsn_code text;
alter table products add column if not exists gst_rate smallint;

do $mig$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.products'::regclass and conname = 'ck_products__hsn_code_format') then
    alter table products add constraint ck_products__hsn_code_format check (hsn_code is null or hsn_code ~ '^[0-9]{4,8}$');
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.products'::regclass and conname = 'ck_products__gst_rate') then
    alter table products add constraint ck_products__gst_rate check (gst_rate is null or gst_rate in (0, 5, 12, 18, 28));
  end if;
end $mig$;

-- ---------------------------------------------------------------------
-- 2. orders: invoice number, date and the frozen tax details of the issued invoice
-- ---------------------------------------------------------------------
alter table orders add column if not exists invoice_no text;
alter table orders add column if not exists invoice_date date;
alter table orders add column if not exists invoice_snapshot jsonb;

do $mig$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.orders'::regclass and conname = 'uq_orders__invoice_no') then
    alter table orders add constraint uq_orders__invoice_no unique (invoice_no);
  end if;
  -- GST rule 46(b): at most 16 characters, unique per financial year. Format <prefix>/<YYYY-YY>/<serial>, e.g. VG/2026-27/00001
  if not exists (select 1 from pg_constraint where conrelid = 'public.orders'::regclass and conname = 'ck_orders__invoice_no_format') then
    alter table orders add constraint ck_orders__invoice_no_format
      check (invoice_no is null or invoice_no ~ '^[A-Z0-9]{1,2}/[0-9]{4}-[0-9]{2}/[0-9]{5,}$');
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.orders'::regclass and conname = 'ck_orders__invoice_fields_together') then
    alter table orders add constraint ck_orders__invoice_fields_together check (
      (invoice_no is null) = (invoice_date is null) and (invoice_no is null) = (invoice_snapshot is null)
      and (invoice_snapshot is null or jsonb_typeof(invoice_snapshot) = 'object'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.orders'::regclass and conname = 'ck_orders__invoice_after_confirmation') then
    alter table orders add constraint ck_orders__invoice_after_confirmation check (invoice_no is null or status <> 'pending_payment');
  end if;
end $mig$;

create table if not exists invoice_counters (
  fy_start_year int         not null,
  last_seq      int         not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint pk_invoice_counters primary key (fy_start_year),
  constraint ck_invoice_counters__fy_range check (fy_start_year between 2000 and 2999),
  constraint ck_invoice_counters__last_seq_nonneg check (last_seq >= 0)
);

-- ---------------------------------------------------------------------
-- 3. newsletter (single opt-in, one row per address, unsubscribe token for the e-mail footer)
-- ---------------------------------------------------------------------
create table if not exists newsletter_subscribers (
  id                uuid        not null default gen_random_uuid(),
  email             text        not null,
  status            text        not null default 'subscribed',
  source            text,
  unsubscribe_token text        not null,
  subscribed_at     timestamptz not null default now(),
  unsubscribed_at   timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint pk_newsletter_subscribers primary key (id),
  constraint uq_newsletter_subscribers__email unique (email),
  constraint uq_newsletter_subscribers__unsubscribe_token unique (unsubscribe_token),
  constraint ck_newsletter_subscribers__email_format check (
    email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and email = lower(email) and char_length(email) <= 254),
  constraint ck_newsletter_subscribers__status check (status in ('subscribed', 'unsubscribed')),
  constraint ck_newsletter_subscribers__source check (source is null or source in ('footer', 'checkout', 'account')),
  constraint ck_newsletter_subscribers__token_format check (unsubscribe_token ~ '^[A-Za-z0-9_-]{43}$'),
  constraint ck_newsletter_subscribers__lifecycle check (
    (status = 'subscribed' and unsubscribed_at is null) or (status = 'unsubscribed' and unsubscribed_at is not null))
);
create index if not exists ix_newsletter_subscribers__status_subscribed_at on newsletter_subscribers (status, subscribed_at desc);

-- ---------------------------------------------------------------------
-- 4. product reviews (verified purchase: a delivered order of the customer contains the product; moderated)
-- ---------------------------------------------------------------------
create table if not exists product_reviews (
  id            uuid        not null default gen_random_uuid(),
  product_id    uuid        not null,
  customer_id   uuid,
  order_id      uuid,
  rating        smallint    not null,
  title         text,
  body          text        not null,
  author_name   text        not null,
  status        text        not null default 'pending',
  reject_reason text,
  reply_body    text,
  replied_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint pk_product_reviews primary key (id),
  constraint fk_product_reviews__product_id foreign key (product_id) references products (id) on delete cascade,
  constraint fk_product_reviews__customer_id foreign key (customer_id) references customers (id) on delete set null,
  constraint fk_product_reviews__order_id foreign key (order_id) references orders (id) on delete set null,
  constraint uq_product_reviews__customer_id_product_id unique (customer_id, product_id),
  constraint ck_product_reviews__rating_range check (rating between 1 and 5),
  constraint ck_product_reviews__status check (status in ('pending', 'approved', 'rejected')),
  constraint ck_product_reviews__text_limits check (
    char_length(title) between 1 and 80 and char_length(btrim(body)) between 10 and 2000 and char_length(btrim(author_name)) between 1 and 60
    and char_length(reject_reason) between 1 and 200 and char_length(reply_body) between 1 and 1000),
  constraint ck_product_reviews__reject_reason_only_rejected check (reject_reason is null or status = 'rejected'),
  constraint ck_product_reviews__reply_pair check ((reply_body is null) = (replied_at is null))
);
create index if not exists ix_product_reviews__product_id_status_created_at on product_reviews (product_id, status, created_at desc);
create index if not exists ix_product_reviews__status_created_at on product_reviews (status, created_at desc);
create index if not exists ix_product_reviews__order_id on product_reviews (order_id) where order_id is not null;

-- products.rating_avg / rating_count are a cache of the approved reviews. The product row is locked first, so two
-- moderations of the same product serialise and the second recount sees the first one's commit (READ COMMITTED).
create or replace function fn_product_reviews_sync_rating() returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  pid uuid;
begin
  foreach pid in array array[case when tg_op <> 'INSERT' then old.product_id end, case when tg_op <> 'DELETE' then new.product_id end] loop
    continue when pid is null;
    perform 1 from public.products where id = pid for update;
    update public.products p
       set rating_avg = coalesce(s.avg_rating, 0), rating_count = s.n
      from (select round(avg(r.rating), 2) as avg_rating, count(*)::int as n
              from public.product_reviews r where r.product_id = pid and r.status = 'approved') s
     where p.id = pid and (p.rating_avg, p.rating_count) is distinct from (coalesce(s.avg_rating, 0), s.n);
  end loop;
  return null;
end;
$$;

drop trigger if exists trg_product_reviews__sync_rating on product_reviews;
create trigger trg_product_reviews__sync_rating after insert or delete or update of status, rating, product_id on product_reviews
  for each row execute function fn_product_reviews_sync_rating();

-- The sample ratings were editorial (fake). From now on the values are derived: recount every product from its approved
-- reviews (none yet, so every product becomes "no rating"). Idempotent: a second run changes nothing.
update products p
   set rating_avg = coalesce(s.avg_rating, 0), rating_count = coalesce(s.n, 0)
  from (select p2.id, round(avg(r.rating), 2) as avg_rating, count(r.id)::int as n
          from products p2 left join product_reviews r on r.product_id = p2.id and r.status = 'approved'
         group by p2.id) s
 where s.id = p.id and (p.rating_avg, p.rating_count) is distinct from (coalesce(s.avg_rating, 0), coalesce(s.n, 0));

-- ---------------------------------------------------------------------
-- 5. updated_at triggers (historic trg_<table>_updated naming) and RLS
-- ---------------------------------------------------------------------
do $mig$
declare t text;
begin
  foreach t in array array['invoice_counters', 'newsletter_subscribers', 'product_reviews'] loop
    if not exists (select 1 from pg_trigger where tgrelid = to_regclass('public.' || quote_ident(t)) and tgname = 'trg_' || t || '_updated' and not tgisinternal) then
      execute format('create trigger %I before update on public.%I for each row execute function public.fn_set_updated_at()', 'trg_' || t || '_updated', t);
    end if;
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $mig$;

-- ---------------------------------------------------------------------
-- 6. erasure: fn_anonymise_customer (008) also reaches reviews and the mailing list
-- ---------------------------------------------------------------------
create or replace function fn_anonymise_customer(p_customer_id uuid, p_redact_orders boolean default false) returns void
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_emails text[];
begin
  if not exists (select 1 from public.customers where id = p_customer_id) then
    raise exception 'customer % not found', p_customer_id using errcode = 'P0002';
  end if;

  -- every e-mail address the person used with the shop (read before the rows below are blanked)
  select coalesce(array_agg(distinct lower(e)) filter (where e is not null), '{}'::text[]) into v_emails
    from (select email as e from public.customers where id = p_customer_id
          union all select identifier from public.customer_identities where customer_id = p_customer_id and kind = 'email'
          union all select email from public.orders where customer_id = p_customer_id) s;

  -- everything that identifies or authenticates the person
  delete from public.customer_identities       where customer_id = p_customer_id;
  delete from public.customer_sessions         where customer_id = p_customer_id;
  delete from public.customer_otp_challenges   where customer_id = p_customer_id;
  delete from public.customer_password_resets  where customer_id = p_customer_id;
  delete from public.customer_addresses        where customer_id = p_customer_id;
  delete from public.wishlist_items            where customer_id = p_customer_id;
  update public.carts set customer_id = null where customer_id = p_customer_id;

  -- reviews stay (they carry the product rating) but lose the author name and the link to the person;
  -- mailing-list rows of any of the person's addresses are deleted
  update public.product_reviews set customer_id = null, author_name = 'Anonymous' where customer_id = p_customer_id;
  delete from public.newsletter_subscribers where email = any (v_emails);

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

revoke all on function fn_product_reviews_sync_rating() from public;
revoke all on function fn_anonymise_customer(uuid, boolean) from public;

-- ---------------------------------------------------------------------
-- 7. documentation inside the database (same format as 007 / 009; COMMENT overwrites, so re-running is safe)
-- ---------------------------------------------------------------------
do $mig$
declare
  line text;
  obj text;
  txt text;
  tbl text;
  col text;
begin
  for line in select l from regexp_split_to_table($doc$
products.hsn_code|HSN code (4-8 digits) printed on the GST invoice. Null = the store default (settings.invoice.defaultHsn, 9403 furniture). To be confirmed by the shop's accountant.
products.gst_rate|GST rate in percent (0, 5, 12, 18 or 28) applied to this product's GST-inclusive price. Null = the store default (settings.invoice.defaultGstRate, 18).
products.rating_avg|Average of the approved product_reviews ratings (1-5, two decimals); 0 when there is none. Derived: maintained by trg_product_reviews__sync_rating, never edited.
products.rating_count|Number of approved product_reviews behind rating_avg (0 = no rating, stars hidden); also the "popular" sort key. Derived by trigger.
orders.invoice_no|GST tax-invoice number <prefix>/<financial year>/<serial>, e.g. VG/2026-27/00001. Assigned once, in the transaction that first moves the order to confirmed; gapless per financial year (invoice_counters). Null = no invoice (never confirmed).
orders.invoice_date|Invoice date: the India (Asia/Kolkata) calendar date of the confirmation. Null together with invoice_no.
orders.invoice_snapshot|Seller details and per-line HSN code / GST rate frozen when the invoice number was assigned, so an issued invoice never changes when settings or product tax codes change. Object; null together with invoice_no. Holds no buyer data.
invoice_counters|Last invoice serial used per Indian financial year (April-March, Asia/Kolkata). The API increments a row with INSERT .. ON CONFLICT DO UPDATE inside the confirming transaction (row lock), so numbers are gapless and never reused.
invoice_counters.fy_start_year|Calendar year in which the financial year starts: 2026 = FY 2026-27 (1 April 2026 - 31 March 2027).
invoice_counters.last_seq|Last serial issued in that financial year (the next invoice gets last_seq + 1). Never decremented.
invoice_counters.created_at|Row creation time (UTC): first invoice of the financial year.
invoice_counters.updated_at|Last modification time (UTC), maintained by trigger: latest invoice of the financial year.
newsletter_subscribers|Newsletter mailing list (single opt-in). The app never sends: admins export the subscribed rows as CSV for an e-mail tool. One row per address; unsubscribing keeps the row as proof of the opt-out.
newsletter_subscribers.id|Primary key (uuid).
newsletter_subscribers.email|Subscriber e-mail address, lower-case, unique.
newsletter_subscribers.status|subscribed or unsubscribed. Subscribing again re-subscribes the same row.
newsletter_subscribers.source|Where the address was given: footer, checkout or account. Null = not stated by the client.
newsletter_subscribers.unsubscribe_token|Random 256-bit token (base64url) for the unsubscribe link in the e-mail footer (/unsubscribe?token=). Only lets its holder unsubscribe this address; exported with the CSV, never returned by public endpoints.
newsletter_subscribers.subscribed_at|When the address last subscribed (UTC).
newsletter_subscribers.unsubscribed_at|When the address unsubscribed. Null while subscribed.
newsletter_subscribers.created_at|First subscription of this address (UTC).
newsletter_subscribers.updated_at|Last modification time (UTC), maintained by trigger.
product_reviews|Verified-purchase product reviews: the customer had a delivered order containing the product (as a product line or a combo piece). Shown only after an admin approves them. Approved ratings drive products.rating_avg / rating_count.
product_reviews.id|Primary key (uuid).
product_reviews.product_id|Reviewed product. Reviews go with a (never sold) product that is deleted.
product_reviews.customer_id|Customer who wrote the review (one review per customer and product). Null after the customer was erased (fn_anonymise_customer).
product_reviews.order_id|Delivered order that made the customer eligible (latest one at submission). Null if unknown.
product_reviews.rating|Stars, 1-5.
product_reviews.title|Optional headline, up to 80 characters. Null = none.
product_reviews.body|Review text, 10-2000 characters.
product_reviews.author_name|Public author label frozen at submission: first name and initial of the last name ("Priya S."). 'Anonymous' after erasure.
product_reviews.status|pending (waiting for moderation), approved (public) or rejected (never shown).
product_reviews.reject_reason|Internal moderation note, only for rejected reviews. Null otherwise.
product_reviews.reply_body|Public reply of the shop shown under the review. Null = no reply.
product_reviews.replied_at|When the reply was last written. Null together with reply_body.
product_reviews.created_at|Submission time (UTC).
product_reviews.updated_at|Last modification time (UTC), maintained by trigger (moderation, reply).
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

  comment on function fn_product_reviews_sync_rating() is 'Trigger function: recounts products.rating_avg / rating_count from the approved product_reviews of the affected product(s) after a review is added, moderated, re-rated or deleted. Locks the product row first.';
  comment on function fn_anonymise_customer(uuid, boolean) is 'Erases the personal data of one customer: removes identities, sessions, codes, addresses, wishlist and mailing-list rows, de-identifies their reviews, blanks the customer row, optionally redacts the order snapshots. Orders, amounts, invoices and stock history are kept.';
end $mig$;
