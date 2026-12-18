-- =====================================================================
-- 014 · Include delivery pins in optional order redaction
-- =====================================================================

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
           address_line1 = 'Erased', address_line2 = null, landmark = null, visitor_id = null,
           delivery_latitude = null, delivery_longitude = null
     where customer_id = p_customer_id;
  end if;
end;
$$;
