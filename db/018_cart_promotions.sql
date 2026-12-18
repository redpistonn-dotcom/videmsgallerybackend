-- =====================================================================
-- 018 · Abandoned-cart promotions
--
-- One row per promotional e-mail an admin sent to a customer about a cart they left behind. It powers the "last contacted" column
-- in the admin abandoned-carts list, the cool-down (no second promo to the same customer within a few days) and the audit trail.
-- The message body is never stored, only its subject and the coupon code that was offered.
-- =====================================================================

create table if not exists public.cart_promotions (
  id           uuid        not null default gen_random_uuid(),
  cart_id      uuid,
  customer_id  uuid,
  admin_id     uuid,
  channel      text        not null default 'email',
  subject      text        not null,
  coupon_code  text,
  status       text        not null,
  sent_at      timestamptz not null default now(),
  constraint pk_cart_promotions primary key (id),
  constraint fk_cart_promotions__cart_id foreign key (cart_id) references public.carts (id) on delete set null,
  constraint fk_cart_promotions__customer_id foreign key (customer_id) references public.customers (id) on delete set null,
  constraint fk_cart_promotions__admin_id foreign key (admin_id) references public.admin_users (id) on delete set null,
  constraint ck_cart_promotions__channel check (channel in ('email')),
  constraint ck_cart_promotions__status check (status in ('sent', 'failed')),
  constraint ck_cart_promotions__subject check (char_length(subject) between 1 and 200),
  constraint ck_cart_promotions__coupon_code check (coupon_code is null or char_length(coupon_code) between 1 and 40)
);
create index if not exists ix_cart_promotions__cart_id on public.cart_promotions (cart_id, sent_at desc);
create index if not exists ix_cart_promotions__customer_id on public.cart_promotions (customer_id, sent_at desc);
create index if not exists ix_cart_promotions__admin_id on public.cart_promotions (admin_id) where admin_id is not null;

alter table public.cart_promotions enable row level security;

comment on table public.cart_promotions is 'Promotional e-mails an admin sent about an abandoned cart. Subject and coupon only, never the message body.';
comment on column public.cart_promotions.id is 'Primary key (uuid).';
comment on column public.cart_promotions.cart_id is 'The abandoned cart the message was about; null once that cart row is gone.';
comment on column public.cart_promotions.customer_id is 'Customer who received the message; null after the account is erased.';
comment on column public.cart_promotions.admin_id is 'Admin user who sent it; null if that admin was removed.';
comment on column public.cart_promotions.channel is 'Delivery channel. Only e-mail is sent from the server (calls and WhatsApp chats are made by hand).';
comment on column public.cart_promotions.subject is 'Subject line of the message.';
comment on column public.cart_promotions.coupon_code is 'Coupon code offered in the message, if any.';
comment on column public.cart_promotions.status is 'sent = the mail server accepted it; failed = delivery failed.';
comment on column public.cart_promotions.sent_at is 'When the send was attempted (UTC).';
