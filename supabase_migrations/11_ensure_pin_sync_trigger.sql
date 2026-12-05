-- =============================================================================
-- 11_ensure_pin_sync_trigger.sql : Fix missing trigger from 10 (pg_trigger 0 rows)
-- =============================================================================
-- 10 created school.sync_staff_pin_lockout_columns() but the DO wrapper did
-- not persist the trigger on PG 17.1 (to_regclass inside DO + CREATE TRIGGER
-- interaction). Verified live: SELECT count(*) FROM pg_trigger WHERE tgrelid='school.staff_users'::regclass returned 0.
-- This migration creates it unconditionally and fixes the function to handle
-- INSERT (OLD is null).
-- Idempotent; safe to re-run.
-- =============================================================================

-- Fix function to handle INSERT (OLD is null) correctly
CREATE OR REPLACE FUNCTION school.sync_staff_pin_lockout_columns()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.failed_attempts IS NOT NULL THEN
      NEW.pin_failed_attempts := NEW.failed_attempts;
    ELSIF NEW.pin_failed_attempts IS NOT NULL THEN
      NEW.failed_attempts := NEW.pin_failed_attempts;
    END IF;
    IF NEW.locked_until IS NOT NULL THEN
      NEW.pin_locked_until := NEW.locked_until;
    ELSIF NEW.pin_locked_until IS NOT NULL THEN
      NEW.locked_until := NEW.pin_locked_until;
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: prefer new columns as source of truth when both changed (app path)
  IF NEW.failed_attempts IS DISTINCT FROM OLD.failed_attempts
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until THEN
    NEW.pin_failed_attempts := NEW.failed_attempts;
    NEW.pin_locked_until := NEW.locked_until;
  ELSIF NEW.pin_failed_attempts IS DISTINCT FROM OLD.pin_failed_attempts
     OR NEW.pin_locked_until IS DISTINCT FROM OLD.pin_locked_until THEN
    NEW.failed_attempts := NEW.pin_failed_attempts;
    NEW.locked_until := NEW.pin_locked_until;
  ELSE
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

DROP TRIGGER IF EXISTS trg_sync_staff_pin_lockout ON school.staff_users;
CREATE TRIGGER trg_sync_staff_pin_lockout
  BEFORE INSERT OR UPDATE OF failed_attempts, locked_until, pin_failed_attempts, pin_locked_until
  ON school.staff_users
  FOR EACH ROW EXECUTE FUNCTION school.sync_staff_pin_lockout_columns();

COMMENT ON TRIGGER trg_sync_staff_pin_lockout ON school.staff_users IS 'Keeps staff_users failed_attempts/locked_until <-> pin_failed_attempts/pin_locked_until in sync (10 residual hardening + 11 fix)';
