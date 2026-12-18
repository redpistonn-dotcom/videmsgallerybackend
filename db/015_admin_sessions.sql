-- Admin refresh sessions use hashed, rotating tokens; access JWTs reference the session family.
create table if not exists admin_sessions (
  id             uuid        not null default gen_random_uuid(),
  admin_id       uuid        not null,
  family_id      uuid        not null,
  token_hash     text        not null,
  created_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  rotated_at     timestamptz,
  revoked_at     timestamptz,
  revoked_reason text,
  ip_hash        text,
  constraint pk_admin_sessions primary key (id),
  constraint fk_admin_sessions__admin_id foreign key (admin_id) references admin_users (id) on delete cascade,
  constraint uq_admin_sessions__token_hash unique (token_hash),
  constraint ck_admin_sessions__token_hash_format check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint ck_admin_sessions__expiry check (expires_at > created_at),
  constraint ck_admin_sessions__revoked_reason check (
    (revoked_at is null and revoked_reason is null)
    or (revoked_at is not null and revoked_reason is not null and revoked_reason in ('logout', 'logout_all', 'reuse_detected', 'password_changed', 'deactivated'))),
  constraint ck_admin_sessions__ip_hash_format check (ip_hash is null or ip_hash ~ '^[0-9a-f]{32}$')
);

create index if not exists ix_admin_sessions__admin_id on admin_sessions (admin_id);
create index if not exists ix_admin_sessions__family_id on admin_sessions (family_id);
create index if not exists ix_admin_sessions__expires_at on admin_sessions (expires_at);
alter table admin_sessions enable row level security;

comment on table admin_sessions is 'Hashed rotating refresh tokens for admin sign-in sessions.';
comment on column admin_sessions.id is 'Primary key for this refresh-token generation.';
comment on column admin_sessions.admin_id is 'Admin account that owns this session.';
comment on column admin_sessions.family_id is 'Stable ID shared by all rotations of one login session.';
comment on column admin_sessions.token_hash is 'SHA-256 hash of the opaque refresh token; the token itself is only in an HttpOnly cookie.';
comment on column admin_sessions.created_at is 'Time this refresh-token generation was created.';
comment on column admin_sessions.expires_at is 'Expiry time of this refresh-token generation.';
comment on column admin_sessions.rotated_at is 'Time this token was exchanged for its next generation.';
comment on column admin_sessions.revoked_at is 'Time this session family was revoked.';
comment on column admin_sessions.revoked_reason is 'Why the session family was revoked.';
comment on column admin_sessions.ip_hash is 'Salted hash of the client IP for security auditing; no raw IP is stored.';
