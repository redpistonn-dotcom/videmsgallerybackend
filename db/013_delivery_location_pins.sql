-- =====================================================================
-- 013 · Delivery address map pins
-- =====================================================================

alter table public.customer_addresses
  add column if not exists latitude numeric(8,5),
  add column if not exists longitude numeric(8,5);

alter table public.orders
  add column if not exists delivery_latitude numeric(8,5),
  add column if not exists delivery_longitude numeric(8,5);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ck_customer_addresses__coordinates' and conrelid = 'public.customer_addresses'::regclass) then
    alter table public.customer_addresses add constraint ck_customer_addresses__coordinates
      check (
        (latitude is null and longitude is null)
        or (latitude is not null and longitude is not null and latitude between -90 and 90 and longitude between -180 and 180)
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ck_orders__delivery_coordinates' and conrelid = 'public.orders'::regclass) then
    alter table public.orders add constraint ck_orders__delivery_coordinates
      check (
        (delivery_latitude is null and delivery_longitude is null)
        or (delivery_latitude is not null and delivery_longitude is not null
            and delivery_latitude between -90 and 90 and delivery_longitude between -180 and 180)
      );
  end if;
end
$$;

comment on column public.customer_addresses.latitude is 'Optional customer-selected delivery pin latitude; collected only after explicit customer action.';
comment on column public.customer_addresses.longitude is 'Optional customer-selected delivery pin longitude; collected only after explicit customer action.';
comment on column public.orders.delivery_latitude is 'Delivery pin latitude snapshotted from the chosen address when the order was placed.';
comment on column public.orders.delivery_longitude is 'Delivery pin longitude snapshotted from the chosen address when the order was placed.';
