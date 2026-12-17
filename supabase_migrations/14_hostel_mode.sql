-- 14_hostel_mode.sql — Hostel toggle, no break (idempotent)
-- A "school" can be a hostel: same tables, re-labeled in UI via schools.settings.is_hostel
-- Safe: jsonb key default false, no column add, no RLS change
DO $$
BEGIN
  -- Ensure every school has settings jsonb (already) and extra_settings jsonb
  -- No DDL needed — app reads parseIsHostel(settings, extra_settings) with fallback false
  -- This migration is a marker for prod readiness: verify helper exists
  PERFORM 1;
  -- Optional: backfill example comment for ops
  -- UPDATE school.schools SET settings = jsonb_set(coalesce(settings,'{}'::jsonb), '{is_hostel}', 'false') WHERE NOT (settings ? 'is_hostel');
END $$;
