-- =====================================================================
-- 006 · Supabase safety net
--
-- Goal: the browser-facing Supabase roles (anon, authenticated) can reach NOTHING, now or in the future.
-- Only the backend's direct Postgres connection (owner role) reads and writes data.
--   1. row level security on every table (no policies = deny for non-owners)
--   2. no privileges for anon / authenticated / PUBLIC on any current table, view, sequence or function
--   3. default privileges revoked so objects created by FUTURE migrations start closed as well
--   4. every view is security_invoker; every function is SECURITY INVOKER with a fixed search_path
--   5. a DDL event trigger enables RLS on future tables (best effort; scripts/lint-schema.mjs is the hard check)
-- Roles are guarded with existence checks, so the same file runs on plain PostgreSQL and PGlite.
-- =====================================================================

-- 1. RLS everywhere (also catches tables added by 003)
do $mig$
declare t record;
begin
  for t in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') loop
    execute format('alter table public.%I enable row level security', t.relname);
  end loop;
end $mig$;

-- 4a. views must evaluate with the caller's privileges (and therefore the caller's RLS)
do $mig$
declare v record;
begin
  for v in select c.relname from pg_class c
            where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
              and not coalesce(c.reloptions @> array['security_invoker=true'], false) loop
    execute format('alter view public.%I set (security_invoker = true)', v.relname);
  end loop;
end $mig$;

-- 4b. functions: invoker rights and a pinned search_path (no object resolution via a hijacked path)
do $mig$
declare f record;
begin
  for f in select p.oid::regprocedure as sig
             from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prokind = 'f' and pg_get_userbyid(p.proowner) = current_user
              and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') loop
    execute format('alter function %s security invoker', f.sig);
    if not exists (select 1 from pg_proc p where p.oid = f.sig::oid and p.proconfig is not null and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')) then
      execute format('alter function %s set search_path = pg_catalog, public', f.sig);
    end if;
  end loop;
end $mig$;

-- 2 + 3. privileges
do $mig$
declare
  rl text;
begin
  -- nobody gets function execution through the PUBLIC default (trigger functions fire without it)
  begin
    execute 'revoke all on all functions in schema public from public';
  exception when others then
    raise warning 'could not revoke PUBLIC function privileges on every function (%): functions owned by other roles are left alone', sqlerrm;
  end;
  execute 'alter default privileges revoke execute on functions from public';

  foreach rl in array array['anon', 'authenticated'] loop
    continue when not exists (select 1 from pg_roles where rolname = rl);
    execute format('revoke all on all tables    in schema public from %I', rl);
    execute format('revoke all on all sequences in schema public from %I', rl);
    begin
      execute format('revoke all on all functions in schema public from %I', rl);
    exception when others then
      raise warning 'could not revoke function privileges from % (%)', rl, sqlerrm;
    end;
    -- objects created from now on by the migration role
    execute format('alter default privileges in schema public revoke all on tables    from %I', rl);
    execute format('alter default privileges in schema public revoke all on sequences from %I', rl);
    execute format('alter default privileges in schema public revoke all on functions from %I', rl);
    -- and by the Supabase admin role when this role may speak for it (ignored otherwise)
    if exists (select 1 from pg_roles where rolname = 'supabase_admin') then
      begin
        execute format('alter default privileges for role supabase_admin in schema public revoke all on tables    from %I', rl);
        execute format('alter default privileges for role supabase_admin in schema public revoke all on sequences from %I', rl);
        execute format('alter default privileges for role supabase_admin in schema public revoke all on functions from %I', rl);
      exception when others then
        raise notice 'cannot alter default privileges for supabase_admin (%): fine, only the migration role creates objects here', sqlerrm;
      end;
    end if;
  end loop;
end $mig$;

-- 5. future tables get RLS automatically (a table created without it would be readable by anon through PostgREST
--    wherever default grants exist). Needs permission to create event triggers: where that is missing the
--    migration continues and `npm run db:lint` stays the guard.
create or replace function fn_enable_rls_on_new_table() returns event_trigger
language plpgsql
set search_path = pg_catalog
as $$
declare r record;
begin
  for r in select object_identity from pg_event_trigger_ddl_commands()
            where command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') and schema_name = 'public' loop
    execute format('alter table %s enable row level security', r.object_identity);
  end loop;
end;
$$;

do $mig$
begin
  if not exists (select 1 from pg_event_trigger where evtname = 'trg_ddl__enable_rls') then
    create event trigger trg_ddl__enable_rls on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function fn_enable_rls_on_new_table();
  end if;
exception when others then
  raise warning 'event trigger trg_ddl__enable_rls not created (%): rely on npm run db:lint to catch tables without RLS', sqlerrm;
end $mig$;

-- the event-trigger function above was created after the sweep: close it too
revoke all on function fn_enable_rls_on_new_table() from public;
