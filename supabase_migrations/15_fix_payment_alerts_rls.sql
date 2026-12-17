-- 15_fix_payment_alerts_rls.sql — Enable RLS on payment_alerts (was disabled after 13)
-- Idempotent, safe to re-run. Closes medium flaw: anon could read payment alerts via PostgREST when exposed.
ALTER TABLE school.payment_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE school.payment_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payment_alerts_tenant_read ON school.payment_alerts;
DROP POLICY IF EXISTS payment_alerts_service_all ON school.payment_alerts;
CREATE POLICY payment_alerts_tenant_read ON school.payment_alerts FOR SELECT TO authenticated USING (school_id = school.auth_school_id());
CREATE POLICY payment_alerts_service_all ON school.payment_alerts FOR ALL TO service_role USING (true) WITH CHECK (true);
REVOKE ALL ON school.payment_alerts FROM anon, authenticated;
GRANT SELECT ON school.payment_alerts TO authenticated;
GRANT ALL ON school.payment_alerts TO service_role;
