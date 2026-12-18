-- =====================================================================
-- 009 · Documentation inside the database for the customer account objects (see 007 for the format).
-- Also corrects the 007 sentences that said customers have no accounts. Idempotent (COMMENT overwrites).
-- =====================================================================
do $mig$
declare
  line text;
  obj text;
  txt text;
  tbl text;
  col text;
begin
  for line in select l from regexp_split_to_table($doc$
admin_users|Back-office staff accounts (owner, admin, staff). Completely separate from customer accounts (customers / customer_identities).
customers|People who ordered or registered. A guest row is created from the contact details of a checkout (no credentials); a registered row also has customer_identities. Guest rows are unique by phone, registered rows are not (see uq_customers__phone_guest).
customers.account_status|guest = contact record from a guest checkout; active = registered account; deactivated = login blocked by an admin; anonymised = personal data erased (fn_anonymise_customer).
customers.registered_at|When the account was registered. Null for guests.
customers.last_login_at|Last successful login (password or OTP). Null = never logged in.
customers.deactivated_at|When an admin deactivated the account. Null unless account_status = deactivated.
customers.anonymised_at|When the personal data was erased. Null unless account_status = anonymised.
customers.whatsapp_opt_in|Customer accepts order updates on WhatsApp (transactional messages). Default true because the phone was given to receive order updates; false suppresses them.
customers.whatsapp_opt_in_at|When whatsapp_opt_in was last changed by the customer. Null = never changed (default value).
customers.marketing_opt_in|Customer accepts promotional messages. Default false (explicit opt-in only).
customers.marketing_opt_in_at|When marketing_opt_in was last changed. Null = never changed.
customer_identities|How a registered customer authenticates: one e-mail identity (with password hash) and/or one mobile identity (OTP login). Separate from admin_users.
customer_identities.id|Primary key (uuid).
customer_identities.customer_id|Customer this identity belongs to. Identities are deleted with the customer.
customer_identities.kind|email (login e-mail + password) or phone (mobile number used for OTP login).
customer_identities.identifier|Lower-case e-mail address, or 10-digit mobile number. Unique per kind.
customer_identities.password_hash|bcrypt hash. Present for kind = email only. Never returned by the API.
customer_identities.verified_at|When ownership was proven (OTP for phone, password-reset link for e-mail). Null = unverified: such an identity can log in but can never be used to claim guest orders.
customer_identities.failed_attempts|Consecutive failed password logins; reset on success. Drives the temporary lock.
customer_identities.locked_until|Password login refused until this instant. Null = not locked.
customer_identities.password_changed_at|When the password was last set or reset. Null = never changed since registration.
customer_identities.created_at|Row creation time (UTC).
customer_identities.updated_at|Last modification time (UTC), maintained by trigger.
customer_sessions|Refresh-token sessions. One row per issued refresh token; a login creates a family, every refresh rotates within the family. Only the SHA-256 of the token is stored.
customer_sessions.id|Primary key (uuid).
customer_sessions.customer_id|Customer who owns the session.
customer_sessions.family_id|Identifies one login. Access tokens carry it; revoking the family signs that login out everywhere.
customer_sessions.token_hash|SHA-256 (hex) of the opaque refresh token. The token itself is never stored.
customer_sessions.auth_method|How the login was authenticated: password or otp.
customer_sessions.created_at|When this token was issued (UTC).
customer_sessions.expires_at|Refresh token end of life (absolute).
customer_sessions.rotated_at|Set when this token was exchanged for a new one. Presenting a rotated token again is token reuse: the whole family is revoked.
customer_sessions.revoked_at|Set when the family was revoked. Null = not revoked.
customer_sessions.revoked_reason|Why the session was revoked (logout, logout_all, reuse_detected, password_changed, deactivated, expired_account, anonymised). Null while not revoked.
customer_sessions.ip_hash|Salted SHA-256 prefix of the client IP at issue time (32 hex chars); the raw IP is never stored.
customer_otp_challenges|One-time codes sent to a mobile number (login or phone verification). Only an HMAC of the code is stored.
customer_otp_challenges.id|Primary key (uuid).
customer_otp_challenges.purpose|login (sign in or sign up by phone) or verify_phone (prove ownership of a number for a signed-in customer).
customer_otp_challenges.phone|10-digit mobile number the code was sent to.
customer_otp_challenges.customer_id|Customer verifying a phone (purpose = verify_phone). Null for login challenges.
customer_otp_challenges.code_hash|HMAC-SHA256 (hex) of the code, keyed with a server secret. Compared in constant time.
customer_otp_challenges.attempts|Wrong codes entered so far. The challenge dies at max_attempts.
customer_otp_challenges.max_attempts|Allowed wrong guesses for this challenge (default 5).
customer_otp_challenges.created_at|When the code was issued (UTC); resend throttling and the hourly cap count rows by this time.
customer_otp_challenges.expires_at|Code stops working at this instant (about 5 minutes after issue).
customer_otp_challenges.consumed_at|Set when the code was used successfully (or invalidated because delivery failed). A code works once.
customer_otp_challenges.ip_hash|Salted SHA-256 prefix of the requesting IP (32 hex chars).
customer_password_resets|Password-reset tokens. Single use, short lived, only the SHA-256 of the token is stored.
customer_password_resets.id|Primary key (uuid).
customer_password_resets.customer_id|Customer who asked for the reset.
customer_password_resets.token_hash|SHA-256 (hex) of the reset token that was sent to the customer.
customer_password_resets.created_at|When the reset was requested (UTC).
customer_password_resets.expires_at|Token stops working at this instant (about 30 minutes after the request).
customer_password_resets.used_at|Set when the token was used (or superseded by a newer request). Null = still usable until expiry.
customer_password_resets.ip_hash|Salted SHA-256 prefix of the requesting IP (32 hex chars).
customer_addresses|Saved delivery addresses of a registered customer. At most one default per customer; labels are unique per customer ignoring case.
customer_addresses.id|Primary key (uuid).
customer_addresses.customer_id|Owner of the address. Deleted with the customer.
customer_addresses.label|Short name such as Home or Work (1-40 chars).
customer_addresses.name|Name of the person receiving the delivery.
customer_addresses.phone|10-digit mobile number of the receiver.
customer_addresses.line1|House / flat number and street.
customer_addresses.line2|Second address line. Null = none.
customer_addresses.landmark|Nearby landmark. Null = none.
customer_addresses.city|City.
customer_addresses.state|State name (the API validates it against the list of Indian states).
customer_addresses.pincode|6-digit pincode (first digit 1-9).
customer_addresses.is_default|The address pre-selected at checkout. At most one per customer (uq_customer_addresses__customer_id_default).
customer_addresses.created_at|Row creation time (UTC).
customer_addresses.updated_at|Last modification time (UTC), maintained by trigger.
wishlist_items|Products a registered customer saved for later. One row per customer and product.
wishlist_items.id|Primary key (uuid).
wishlist_items.customer_id|Owner of the wishlist. Deleted with the customer.
wishlist_items.product_id|Saved product. The row is deleted if the product is deleted (archived products stay and are hidden by the API).
wishlist_items.created_at|When the product was saved (UTC).
customer_security_events|Append-only security trail of customer accounts (logins, lockouts, token reuse, resets, claims). Contains no secrets and no personal data.
customer_security_events.id|Primary key (bigserial, chronological).
customer_security_events.customer_id|Customer concerned. Set null if the customer row is deleted; null also for events on unknown accounts.
customer_security_events.event|Event name: register, login_success, login_failed, login_locked, logout, logout_all, refresh_reuse_detected, otp_requested, otp_verified, otp_failed, phone_verified, password_changed, password_reset_requested, password_reset_completed, orders_claimed, deactivated, reactivated or anonymised.
customer_security_events.ip_hash|Salted SHA-256 prefix of the client IP (32 hex chars). Null when unknown.
customer_security_events.detail|Small JSON object with non-personal context (for example the number of orders claimed). Never contains tokens, codes or passwords.
customer_security_events.created_at|When the event happened (UTC).
carts.customer_id|Registered customer the cart belongs to, set when a signed-in customer syncs it. Null = anonymous cart. Lets the cart follow the customer to another device.
coupon_redemptions.customer_id|Registered customer who redeemed the coupon. Null for guest orders (then the phone column identifies the redeemer). Used for per-customer limits and first-order rules.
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

  comment on view v_customer_account is 'Admin customers screen: customer + account state (guest, active, deactivated, anonymised), which logins exist and are verified, address and wishlist counts, consent flags and lifetime order statistics (from v_customer_summary).';
  comment on function fn_customer_security_events_guard() is 'Trigger function: makes customer_security_events append-only (only the FK set-null of customer_id may rewrite a row).';
  comment on function fn_anonymise_customer(uuid, boolean) is 'Erases the personal data of one customer: removes identities, sessions, codes, addresses and wishlist, blanks the customer row, optionally redacts the order snapshots. Orders, amounts and stock history are kept.';
end $mig$;
