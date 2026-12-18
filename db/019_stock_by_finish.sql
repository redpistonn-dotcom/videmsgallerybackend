-- =====================================================================
-- 019 · Stock per finish (optional, per product)
--
-- A product can count stock per finish (Teak / Walnut ...). Its inventory row keeps the total of all finishes, so every
-- existing report, low-stock alert and storefront badge keeps working; the finish rows hold the split.
-- Units ordered without a finish (combos) are drawn from the product's first active finish.
-- order_items.variant_id remembers which finish a line reserved, so a later rename of the finish does not matter.
-- =====================================================================

alter table public.products add column if not exists stock_by_finish boolean not null default false;
alter table public.product_variants add column if not exists qty_on_hand int not null default 0;
alter table public.product_variants add column if not exists qty_reserved int not null default 0;
alter table public.order_items add column if not exists variant_id uuid;
alter table public.inventory_movements add column if not exists variant_id uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ck_product_variants__qty_on_hand') then
    alter table public.product_variants add constraint ck_product_variants__qty_on_hand check (qty_on_hand >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ck_product_variants__qty_reserved') then
    alter table public.product_variants add constraint ck_product_variants__qty_reserved check (qty_reserved >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'fk_order_items__variant_id') then
    alter table public.order_items add constraint fk_order_items__variant_id foreign key (variant_id) references public.product_variants (id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'fk_inventory_movements__variant_id') then
    alter table public.inventory_movements add constraint fk_inventory_movements__variant_id foreign key (variant_id) references public.product_variants (id) on delete set null;
  end if;
end $$;

create index if not exists ix_order_items__variant_id on public.order_items (variant_id) where variant_id is not null;
create index if not exists ix_inventory_movements__variant_id on public.inventory_movements (variant_id) where variant_id is not null;

comment on column public.products.stock_by_finish is 'true = stock is counted per finish (product_variants.qty_*); inventory then holds the total of all finishes.';
comment on column public.product_variants.qty_on_hand is 'Physical units of this finish (used only when products.stock_by_finish).';
comment on column public.product_variants.qty_reserved is 'Units of this finish held for unpaid orders (used only when products.stock_by_finish).';
comment on column public.order_items.variant_id is 'Finish whose stock this product line reserved (null when the product does not count stock per finish).';
comment on column public.inventory_movements.variant_id is 'Finish the movement belongs to, for products that count stock per finish; null otherwise.';
