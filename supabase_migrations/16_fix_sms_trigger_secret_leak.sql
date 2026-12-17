-- 16_fix_sms_trigger_secret_leak.sql — Remove hardcoded service_role JWT from dispatch-notification-webhook
-- Previous trigger leaked Bearer eyJ... service_role token in pg_trigger definition (readable via SQL).
-- Fix: switch Edge Function send-attendance-sms to verify_jwt=false (done via API), then recreate trigger without Authorization header.
-- If you re-enable JWT, use Vault: select decrypted_secret from vault.decrypted_secrets where name='attendance_sms_service_role'.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT trigger_name, event_object_table FROM information_schema.triggers
           WHERE trigger_schema='school' AND trigger_name='dispatch-notification-webhook'
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON school.%I CASCADE', r.trigger_name, r.event_object_table);
  END LOOP;
END $$;
CREATE TRIGGER "dispatch-notification-webhook"
AFTER INSERT ON school.notifications
FOR EACH ROW
EXECUTE FUNCTION supabase_functions.http_request(
  'https://vzvtirgkjvhnnqwmpsbj.supabase.co/functions/v1/send-attendance-sms',
  'POST',
  '{"Content-type":"application/json"}',
  '{}',
  '5000'
);
