-- =====================================================================
-- 016 · Customer sign-up with an e-mail one-time code
--
-- A new account is only created once the person proves they own the e-mail address: /auth/register stores a pending sign-up
-- here (password already hashed, code hashed), the 6-digit code goes out by e-mail, and /auth/register/verify turns the pending
-- row into a real customer + identity. Nothing here is ever a login on its own.
-- =====================================================================

create table if not exists public.customer_email_signups (
  id               uuid        not null default gen_random_uuid(),
  email            text        not null,
  name             text        not null,
  phone            text        not null,
  password_hash    text        not null,
  whatsapp_opt_in  boolean     not null default true,
  whatsapp_opt_in_at timestamptz,
  marketing_opt_in boolean     not null default false,
  marketing_opt_in_at timestamptz,
  code_hash       text        not null,
  attempts         int         not null default 0,
  max_attempts     int         not null default 5,
  send_count       int         not null default 1,
  created_at       timestamptz not null default now(),
  last_sent_at     timestamptz not null default now(),
  expires_at       timestamptz not null,
  ip_hash          text,
  constraint pk_customer_email_signups primary key (id),
  constraint uq_customer_email_signups__email unique (email),
  constraint ck_customer_email_signups__email check (
    email = lower(email) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' and char_length(email) <= 254),
  constraint ck_customer_email_signups__phone check (phone ~ '^[6-9][0-9]{9}$'),
  constraint ck_customer_email_signups__code_hash check (code_hash ~ '^[0-9a-f]{64}$'),
  constraint ck_customer_email_signups__attempts check (attempts >= 0 and max_attempts between 1 and 10 and attempts <= max_attempts),
  constraint ck_customer_email_signups__send_count check (send_count >= 1),
  constraint ck_customer_email_signups__ip_hash check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')
);
create index if not exists ix_customer_email_signups__expires_at on public.customer_email_signups (expires_at);

alter table public.customer_email_signups enable row level security;

comment on table public.customer_email_signups is 'A sign-up waiting for its e-mail code. One row per e-mail address; deleted when verified, replaced when the person starts again, swept once expired.';
comment on column public.customer_email_signups.id is 'Primary key (uuid).';
comment on column public.customer_email_signups.email is 'Lower-case e-mail address being verified.';
comment on column public.customer_email_signups.name is 'Full name entered on the sign-up form.';
comment on column public.customer_email_signups.phone is 'Mobile number entered on the sign-up form (10 digits). Not verified.';
comment on column public.customer_email_signups.password_hash is 'bcrypt hash of the password chosen on the sign-up form. Never the password itself.';
comment on column public.customer_email_signups.whatsapp_opt_in is 'Consent to WhatsApp order updates given on the sign-up form.';
comment on column public.customer_email_signups.whatsapp_opt_in_at is 'When the WhatsApp choice was stated on the form (UTC); null when the request did not state one.';
comment on column public.customer_email_signups.marketing_opt_in_at is 'When the marketing choice was stated on the form (UTC); null when the request did not state one.';
comment on column public.customer_email_signups.marketing_opt_in is 'Consent to offers and new-arrival messages given on the sign-up form.';
comment on column public.customer_email_signups.code_hash is 'HMAC-SHA256 of the 6-digit code (keyed with the server secret). The code itself exists only in the e-mail.';
comment on column public.customer_email_signups.attempts is 'Wrong or right guesses counted so far; the code dies at max_attempts.';
comment on column public.customer_email_signups.max_attempts is 'Guesses allowed for the current code.';
comment on column public.customer_email_signups.send_count is 'How many codes were e-mailed for this sign-up (resend cap).';
comment on column public.customer_email_signups.created_at is 'When the sign-up was started (UTC).';
comment on column public.customer_email_signups.last_sent_at is 'When the latest code was e-mailed (UTC); drives the resend wait.';
comment on column public.customer_email_signups.expires_at is 'When the current code stops working (UTC).';
comment on column public.customer_email_signups.ip_hash is 'Salted hash of the requester IP, for abuse review. Never the address.';
