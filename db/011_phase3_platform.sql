-- =====================================================================
-- 011 · Phase 3 platform (BE-B)
--   1. product_images: responsive WebP variants + intrinsic size, written by the image pipeline (services/images.js)
--   2. notifications: e-mail rows. They have no phone number; the recipient is derived when sending
--      (the order's e-mail for the customer, ORDER_ALERT_EMAIL for the shop), so no address is copied here.
-- Same rules as 003: additive, idempotent (every step checks the catalog first), no BEGIN/COMMIT, PostgreSQL 15+ / PGlite.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. product_images: variants / width / height (null for images added by URL or before this migration)
-- ---------------------------------------------------------------------
alter table public.product_images add column if not exists variants jsonb;
alter table public.product_images add column if not exists width int;
alter table public.product_images add column if not exists height int;

-- ---------------------------------------------------------------------
-- 2. notifications: e-mail rows carry no phone number
-- ---------------------------------------------------------------------
alter table public.notifications alter column to_phone drop not null;

-- ---------------------------------------------------------------------
-- 3. constraints (added NOT VALID, then validated; legacy rows never block the migration)
-- ---------------------------------------------------------------------
do $mig$
declare
  r record;
  tbl regclass;
begin
  for r in select * from (values
    ('product_images', 'ck_product_images__variants_object', $c$check (variants is null or jsonb_typeof(variants) = 'object')$c$),
    ('product_images', 'ck_product_images__dimensions',
        $c$check ((width is null) = (height is null) and (width is null or (width between 1 and 20000 and height between 1 and 20000)))$c$),
    ('notifications',  'ck_notifications__recipient',        $c$check (to_phone is not null or channel = 'email')$c$)
  ) as v(tname, cname, def)
  loop
    tbl := to_regclass('public.' || quote_ident(r.tname));
    if not exists (select 1 from pg_constraint where conrelid = tbl and conname = r.cname) then
      execute format('alter table %s add constraint %I %s not valid', tbl, r.cname, r.def);
      begin
        execute format('alter table %s validate constraint %I', tbl, r.cname);
      exception when others then
        raise warning '011: % violates % (left NOT VALID): %', r.tname, r.cname, sqlerrm;
      end;
    end if;
  end loop;
end $mig$;

-- ---------------------------------------------------------------------
-- 4. documentation inside the database
-- ---------------------------------------------------------------------
comment on column public.product_images.url is 'Public image URL (max 2048 chars). For uploaded images: the largest WebP variant.';
comment on column public.product_images.variants is 'JSON object width -> URL of the WebP renditions made at upload ("480", "960", "1600"; never wider than the original). Null for images added by URL.';
comment on column public.product_images.width is 'Pixel width of the image at url (after auto-rotation). Null when unknown (images added by URL).';
comment on column public.product_images.height is 'Pixel height of the image at url (after auto-rotation). Null when unknown (images added by URL).';
comment on column public.notifications.channel is 'whatsapp, sms or email.';
comment on column public.notifications.template is 'Template key such as order_confirmed, out_for_delivery (WhatsApp) or order_placed, order_alert, password_reset (e-mail).';
comment on column public.notifications.to_phone is 'Recipient mobile number (10 digits) for WhatsApp / SMS. Null for e-mail: the address is taken from the order (customer) or the server settings (shop) when sending, never copied here.';
