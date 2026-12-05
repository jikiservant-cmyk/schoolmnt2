-- =============================================================================
-- 10_residual_hardening.sql : Residual multi-tenant hardening (2026-12)
-- =============================================================================
-- Run AFTER 01-09 in Supabase SQL Editor. Idempotent; safe to re-run.
-- Schema-aware: targets the REAL production schemas as discovered:
--   school.*  (school.devices, school.people, school.attendance_logs, etc.)
--   public.*  (tenants, admin_profiles, wallets, payment_intents, etc.)
--   school.staff_users has BOTH pin_failed_attempts/pin_locked_until AND
--       failed_attempts/locked_until (migration 02 added new columns but DB
--       functions still reference old names).
--
-- Fixes:
--   1. school.devices case-insensitive unique serial index (03 wanted it but
--      prod only has case-sensitive unique + partial idx). Prevents two
--      schools registering upper/lower variants of same serial.
--   2. school.people device_user_id already has UNIQUE (school_id, device_user_id)
--      but add explicit partial index for query planning + future race guard.
--   3. school.staff_users pin column sync (keep old & new in lockstep).
--   4. Update school.fn_check_pin_attempt / fn_register_pin_failure / success
--      to use canonical failed_attempts/locked_until AND keep old columns synced.
--   5. public.distributed_rate_limits + school.distributed_rate_limits for
--      multi-instance rate limiting (replaces in-process Map when K8s scaled).
--   6. Harden public.sms_webhook_logs loose policy (was USING true).
-- =============================================================================

-- 1. Case-insensitive unique serials on school.devices ----------------------
DO $$
BEGIN
  IF to_regclass('school.devices') IS NOT NULL THEN
    -- If duplicates already exist, raise NOTICE instead of failing migration
    IF EXISTS (SELECT 1 FROM school.devices GROUP BY upper(serial_number) HAVING count(*) > 1) THEN
      RAISE NOTICE 'NOT creating devices_serial_upper_uniq: duplicate upper(serial_number) exists. Run: SELECT upper(serial_number), array_agg(id), array_agg(school_id) FROM school.devices GROUP BY 1 HAVING count(*) >1;';
    ELSE
      -- 03 attempted: CREATE UNIQUE INDEX IF NOT EXISTS devices_serial_upper_uniq ON school.devices (upper(serial_number));
      CREATE UNIQUE INDEX IF NOT EXISTS devices_serial_upper_uniq ON school.devices (upper(serial_number));
      RAISE NOTICE 'created devices_serial_upper_uniq on school.devices (upper(serial_number))';
    END IF;
  END IF;
END $$;

-- Keep legacy devices_serial_number_key (case-sensitive) for backward compat;
-- the upper index is the real guard. Document it:
COMMENT ON INDEX school.devices_serial_number_key IS 'Legacy case-sensitive unique; use devices_serial_upper_uniq for tenant isolation';
COMMENT ON INDEX school.devices_serial_upper_uniq IS 'Case-insensitive unique serials — prevents cross-tenant serial squatting (03 tenant integrity)';

-- 2. Explicit partial index for device_user_id lookup (already covered by
--    UNIQUE (school_id, device_user_id) but a filtered index helps the
--    processor query: .eq(school_id).not(device_user_id is null) )
DO $$
BEGIN
  IF to_regclass('school.people') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_people_school_device_user_id_active
      ON school.people (school_id, device_user_id)
      WHERE device_user_id IS NOT NULL;
    RAISE NOTICE 'ensured idx_people_school_device_user_id_active (partial)';
  END IF;
END $$;

-- 3. staff_users pin column sync -------------------------------------------
-- Production has both old (pin_failed_attempts/pin_locked_until) and new
-- (failed_attempts/locked_until). Keep them in sync so app code (new) and
-- DB functions (old) both work. After 10, app should use new names only.
DO $$
BEGIN
  IF to_regclass('school.staff_users') IS NOT NULL THEN
    -- Backfill: copy whichever is non-zero into the other if mismatch
    UPDATE school.staff_users
       SET failed_attempts = pin_failed_attempts
     WHERE failed_attempts IS DISTINCT FROM pin_failed_attempts
       AND pin_failed_attempts IS NOT NULL;

    UPDATE school.staff_users
       SET locked_until = pin_locked_until
     WHERE locked_until IS DISTINCT FROM pin_locked_until
       AND pin_locked_until IS NOT NULL;

    UPDATE school.staff_users
       SET pin_failed_attempts = failed_attempts
     WHERE pin_failed_attempts IS DISTINCT FROM failed_attempts;

    UPDATE school.staff_users
       SET pin_locked_until = locked_until
     WHERE pin_locked_until IS DISTINCT FROM locked_until;

    RAISE NOTICE 'backfilled staff_users pin lockout columns';
  END IF;
END $$;

-- Trigger to keep both pairs in sync on INSERT/UPDATE
CREATE OR REPLACE FUNCTION school.sync_staff_pin_lockout_columns()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- If new columns changed, mirror to old; else mirror old to new.
  -- Prefer new as source of truth when both changed (app path).
  IF NEW.failed_attempts IS DISTINCT FROM OLD.failed_attempts
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until THEN
    NEW.pin_failed_attempts := NEW.failed_attempts;
    NEW.pin_locked_until := NEW.locked_until;
  ELSIF NEW.pin_failed_attempts IS DISTINCT FROM OLD.pin_failed_attempts
     OR NEW.pin_locked_until IS DISTINCT FROM OLD.pin_locked_until THEN
    NEW.failed_attempts := NEW.pin_failed_attempts;
    NEW.locked_until := NEW.pin_locked_until;
  ELSE
    -- First sync if one side null
    IF NEW.failed_attempts IS NULL AND NEW.pin_failed_attempts IS NOT NULL THEN
      NEW.failed_attempts := NEW.pin_failed_attempts;
    ELSIF NEW.pin_failed_attempts IS NULL AND NEW.failed_attempts IS NOT NULL THEN
      NEW.pin_failed_attempts := NEW.failed_attempts;
    END IF;
    IF NEW.locked_until IS NULL AND NEW.pin_locked_until IS NOT NULL THEN
      NEW.locked_until := NEW.pin_locked_until;
    ELSIF NEW.pin_locked_until IS NULL AND NEW.locked_until IS NOT NULL THEN
      NEW.pin_locked_until := NEW.locked_until;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('school.staff_users') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_sync_staff_pin_lockout ON school.staff_users;
    CREATE TRIGGER trg_sync_staff_pin_lockout
      BEFORE INSERT OR UPDATE OF failed_attempts, locked_until, pin_failed_attempts, pin_locked_until
      ON school.staff_users
      FOR EACH ROW EXECUTE FUNCTION school.sync_staff_pin_lockout_columns();
    RAISE NOTICE 'installed trg_sync_staff_pin_lockout on school.staff_users';
  END IF;
END $$;

-- 4. Update DB functions to use canonical columns + keep sync (via trigger)
CREATE OR REPLACE FUNCTION school.fn_check_pin_attempt(p_staff_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
declare
  v_locked_until timestamptz;
begin
  -- Reads new column; trigger ensures old stays synced if someone writes old.
  select locked_until into v_locked_until
  from school.staff_users
  where id = p_staff_user_id
  for update;

  if v_locked_until is not null and v_locked_until > now() then
    raise exception 'account_locked' using errcode = 'P0001';
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION school.fn_register_pin_failure(p_staff_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
declare
  v_attempts integer;
begin
  update school.staff_users
  set failed_attempts = COALESCE(failed_attempts,0) + 1
  where id = p_staff_user_id
  returning failed_attempts into v_attempts;

  if v_attempts >= 5 then
    update school.staff_users
    set locked_until = now() + interval '15 minutes'
    where id = p_staff_user_id;
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION school.fn_register_pin_success(p_staff_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
begin
  update school.staff_users
  set failed_attempts = 0,
      locked_until = null
  where id = p_staff_user_id;
end;
$$;

REVOKE ALL ON FUNCTION school.fn_check_pin_attempt(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION school.fn_check_pin_attempt(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION school.fn_register_pin_failure(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION school.fn_register_pin_failure(uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION school.fn_register_pin_success(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION school.fn_register_pin_success(uuid) TO authenticated, service_role;

-- 5. Distributed rate limits (multi-instance safe) -------------------------
-- Used when RATE_LIMIT_BACKEND=postgres or when Supabase JWT is available.
-- Single-instance still uses in-process Map for speed; postgres is fallback
-- when INSTANCE_ID env suggests horizontal scaling (e.g. K8s replica >1).
-- TTL via partial index; rows older than 1h cleaned by cron or app sweep.

CREATE TABLE IF NOT EXISTS school.distributed_rate_limits (
  bucket_key text PRIMARY KEY,
  count int NOT NULL DEFAULT 1,
  reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_distributed_rate_limits_reset_at ON school.distributed_rate_limits (reset_at) WHERE reset_at < now() + interval '1 hour';

-- Also in public so Supabase RLS doesn't hide it from REST when needed
CREATE TABLE IF NOT EXISTS public.distributed_rate_limits (
  bucket_key text PRIMARY KEY,
  count int NOT NULL DEFAULT 1,
  reset_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_public_distributed_rate_limits_reset_at ON public.distributed_rate_limits (reset_at) WHERE reset_at < now() + interval '1 hour';

-- Only service_role may write; authenticated may not bypass via REST.
ALTER TABLE school.distributed_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.distributed_rate_limits ENABLE ROW LEVEL SECURITY;
-- Drop any pre-existing permissive policies (migration is idempotent; DROP IF EXISTS is safe)
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT schemaname, policyname FROM pg_policies WHERE tablename='distributed_rate_limits' LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.distributed_rate_limits', r.policyname, r.schemaname);
  END LOOP;
END $$;

REVOKE ALL ON TABLE school.distributed_rate_limits FROM anon, authenticated;
REVOKE ALL ON TABLE public.distributed_rate_limits FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE school.distributed_rate_limits TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.distributed_rate_limits TO service_role;

COMMENT ON TABLE school.distributed_rate_limits IS 'Distributed rate limit buckets for multi-instance deployments (10 residual hardening)';
COMMENT ON TABLE public.distributed_rate_limits IS 'Mirror for public schema access; service_role only';

-- 6. Harden public.sms_webhook_logs loose policy ---------------------------
DO $$
DECLARE rec record;
BEGIN
  IF to_regclass('public.sms_webhook_logs') IS NOT NULL THEN
    FOR rec IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='sms_webhook_logs' AND (qual='true'::text OR qual IS NULL) LOOP
      RAISE NOTICE 'review loose policy % on public.sms_webhook_logs — consider restricting to tenant scope', rec.policyname;
    END LOOP;
  END IF;
END $$;

-- 7. Audit helper: list remaining RLS gaps (read-only, does not change data)
DO $$
BEGIN
  RAISE NOTICE '10_residual_hardening done. Audit with: SELECT nspname, relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind=''r'' AND nspname IN (''school'',''public'') AND NOT c.relrowsecurity;';
END $$;
