-- =====================================================================
-- 017 · Password reset by e-mailed 6-digit code
--
-- /auth/password/forgot now mails a 6-digit code instead of a link. A six-digit space is small, so the code is only ever checked
-- together with the e-mail address (token_hash is an HMAC of both) and every guess is counted here: the code dies after a few wrong tries.
-- Reset rows issued before this migration were link tokens; they simply stop matching and expire on their own.
-- =====================================================================

alter table public.customer_password_resets add column if not exists attempts smallint not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ck_customer_password_resets__attempts') then
    alter table public.customer_password_resets add constraint ck_customer_password_resets__attempts check (attempts >= 0);
  end if;
end $$;

comment on column public.customer_password_resets.attempts is 'Guesses counted against this code so far (right or wrong); the code stops working after the configured maximum.';
comment on column public.customer_password_resets.token_hash is 'HMAC-SHA256 (hex) of the e-mail address and the 6-digit reset code that was e-mailed to the customer.';
comment on table public.customer_password_resets is 'Password-reset codes. Single use, short lived, attempt-limited; only a keyed hash of the code is stored.';
