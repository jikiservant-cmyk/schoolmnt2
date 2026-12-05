-- =============================================================================
-- 12_fix_sms_webhook_logs_rls.sql : Fix M-01 from HARD_PENETRATION_TEST
-- =============================================================================
-- public.sms_webhook_logs had a permissive policy:
--   sms_webhook_logs_processed_rw  PERMISSIVE  roles {authenticated}  qual=true  cmd=ALL
-- This let any authenticated user read ALL webhook logs (payload, etc.)
-- cross-tenant. The table has NO tenant_id column, so it must be
-- service_role-only. Migration 10 only RAISE NOTICE'd it.
--
-- This migration locks it down to service_role only.
-- Idempotent.
-- =============================================================================

-- Drop the overly permissive policy discovered in hard pen test
DROP POLICY IF EXISTS sms_webhook_logs_processed_rw ON public.sms_webhook_logs;

-- Ensure RLS stays enabled (and forcerowsecurity stays true as prod has)
ALTER TABLE public.sms_webhook_logs ENABLE ROW LEVEL SECURITY;

-- Remove any lingering perms for anon/authenticated
REVOKE ALL ON TABLE public.sms_webhook_logs FROM anon, authenticated;

-- service_role needs explicit policies because relforcerowsecurity=true on this table
-- (checked in live DB: service_role would otherwise be blocked after DROP)
DO $$
BEGIN
  -- Create service_role policies if not exists
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='sms_webhook_logs' AND policyname='sms_webhook_logs_service_role_all') THEN
    CREATE POLICY sms_webhook_logs_service_role_all ON public.sms_webhook_logs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- Ensure service_role has table privileges
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sms_webhook_logs TO service_role;

COMMENT ON TABLE public.sms_webhook_logs IS 'SMS webhook logs (NaJiki delivery reports) — service_role only after 12_fix (hard pen test M-01). No tenant column, so cannot be tenant-scoped; must not be readable by authenticated.';

-- Verify no authenticated policy remains with qual=true
DO $$
DECLARE rec record;
BEGIN
  FOR rec IN SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='sms_webhook_logs' AND 'authenticated' = ANY (string_to_array(roles::text, ',')) LOOP
    RAISE WARNING 'Remaining authenticated policy on sms_webhook_logs: % — should be service_role only', rec.policyname;
  END LOOP;
END $$;
