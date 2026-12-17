# Multi-Tenant Integrity Challenge — SmartSkoolz (2025-12-05)
*Branch: arena/3c4edd50-schoolmnt2 @ f9070f1 | DB: vzvtirgkjvhnnqwmpsbj (eu-west-1) — DB health = UNHEALTHY at test time (see §0), so this is a **static + migration-verified** challenge with live checks marked TODO-live.*

> Goal: can a school admin (any authenticated user) read/write another school’s rows?

---

## 0) Environment

- Migrations applied (repo): 01→12 (`01_add_multi_vendor_device_columns` → `12_fix_sms_webhook_logs_rls`)
- Auth chain (static): `lib/auth-guard.ts` → `checkSchoolAdmin()` = `auth.getUser()` (validated vs GoTrue, not `getSession()` cookie) + `public.admin_profiles.role = 'school_admin'` (service_role read, never `user_metadata`) + `supabase.rpc('auth_school_id')` must return valid UUID. Every failure = fail CLOSED. Middleware `utils/supabase/middleware.ts:isWorkingSchoolAdmin()` mirrors this.
- Live DB probes `execute_query` / `get_project_health` → timeout / `db healthy=false UNHEALTHY` (Supabase health check failed) on 2025-12-05. No SQL results returned — findings below are from migrations + app code. Re-run §3 live when DB recovers.

---

## 1) What the system claims

| Layer | Mechanism | Provenance |
|-------|-----------|------------|
| **RLS** | `ALTER TABLE school.<t> ENABLE RLS` + `tenant_access` (permissive) + `tenant_guard` (restrictive) both `USING/WITH CHECK (school_id = school.auth_school_id())` for 11 tenant tables + `school.schools` read-only own row + `student_parents` scoped via `EXISTS(p.school_id=auth_school_id)` | `04_rls_tenant_isolation.sql` |
| **Secret columns** | `REVOKE SELECT … FROM authenticated` then `GRANT SELECT (<non-secret cols>)` for `staff_users(pin_hash,failed_attempts,locked_until)` and `devices(device_secret, device_secret_hash)`; writes server-only | `04` §3 |
| **School row** | `REVOKE INSERT/UPDATE/DELETE ON school.schools FROM authenticated` (balance in `settings` cannot be self-topped) | `04` §2c, `06` §6 |
| **Tenant triggers** | `school.enforce_same_tenant()` on every FK (`class_id→classes`, `teacher_id→people`, `person_id`, `device_id`, `class_id` on people, etc.) + `enforce_student_parent_same_tenant()` + `forbid_school_id_change()` on all tables with `school_id` | `03_tenant_integrity.sql` |
| **Money** | `public.wallets`/`transactions`/`tenants`/`profiles` → `ENABLE RLS`, `anon` has nothing, `authenticated` can only `SELECT` own tenant (`tenant_id::text = auth_school_id()::text OR school_id::text = …`), all function `EXECUTE` revoked from `PUBLIC/anon/authenticated`, only `service_role` | `04 §5` (opt-in via `smartskoolz.harden_public=on`) then mandatory in `06_money_lockdown.sql` §1-4 (covers wallets, transactions, tenants, profiles regardless of setting) |
| **Payments** | `school.payment_intents` + `school.apply_payment(p_refs,p_provider_ref,p_amount,p_currency,p_claimed_school,…)` → advisory lock `pg_advisory_xact_lock`, duplicate via `payment_events.provider_ref`, `currency_mismatch`, `school_mismatch` (`p_claimed_school <> v_intent.school_id → return`), never credits > intent `amount`, only `service_role` can call | `05_sms_payment_integrity` + `07_payment_hardening` (adds `provider_ref` dedupe) + `08_payment_retry_dedupe` |
| **Webhooks** | `verifyNajikiSignature()` HMAC-SHA256 `t.<body>` with 72h replay window (QStash) + `MAX_BODY_BYTES=64KB`; errors = 5xx so provider retries | `app/api/webhooks/najiki/handler.ts` |
| **SMS webhook logs** | `public.sms_webhook_logs` was `authenticated USING true` cross-tenant leak (pen-test M-01) → `12_fix_sms_webhook_logs_rls.sql` drops that policy, `REVOKE ALL FROM anon,authenticated`, `CREATE POLICY … TO service_role USING true`, `REVOKE` remains | `12` |
| **App layer** | Every server action: `await requireSchoolAdmin()` → then admin client queries always add `.eq('school_id', schoolId)` + helpers `lib/tenant.ts:getOwnedClass/getOwnedPerson/getOwnedDeviceBySerial/allClassesOwned` (UUID regex, `SERIAL_RE`, `.eq('school_id',schoolId)`, fail-closed on error). Example: `classes/actions.ts` checks both `fromCls`+`toCls` belong to `schoolId` and every `studentId` is `.eq('school_id',schoolId).eq('class_id',fromClassId)` | `lib/tenant.ts`, `app/dashboard/*/actions.ts` |
| **Device gateway** | `ZKTECO_GLOBAL_SECRET_FALLBACK` defaults to transition→strict; per-device secret required, serial normalized uppercase, `isGlobalFallbackEnabled()` audit | `utils/zkteco/*` |
| **Promotion** | `03` ensures `people.class_id→classes.school_id` must match; promotion action preserves `attendance_logs.class_id_at_time` untouched | `13` promotion history (not in this branch) |

---

## 2) Simulated attacks (static reasoning — blocked path noted)

### A. Direct anon REST (public anon key shipped in browser)
```js
await supabaseAnon.from('people').select('*') // no auth
```
**Expected:** 401 / empty — `REVOKE ALL ON school.* FROM anon` (04). **Live TODO.**

### B. Authenticated cross-tenant read
Authenticated user from School A tries:
```sql
SELECT * FROM school.people WHERE school_id = '<School-B-uuid>'
-- via anon key + their JWT
```
**Expected blocked:** RLS `tenant_access`+`tenant_guard` both require `school_id = auth_school_id()` where `auth_school_id()` = `SELECT staff_users.school_id WHERE auth_user_id=auth.uid()`. School B rows fail `USING`. Even if an old `USING(true)` policy existed, restrictive `tenant_guard` is AND-ed (04) → still blocked.

### C. Authenticated cross-tenant write (plant student in other school’s class)
```sql
INSERT INTO school.people (school_id, class_id, role) VALUES ('<A>', '<B-class-uuid>', 'student')
```
Should be rejected at two layers:
1. RLS `WITH CHECK (school_id = auth_school_id())` → `school_id='<A>'` would pass for A, but…
2. Trigger `enforce_same_tenant(class_id → school.classes)` looks up `classes.school_id` for that `class_id` and raises `23514 cross-tenant reference rejected` if `people.school_id != classes.school_id`.

**App layer also blocks:** `people/actions.ts` uses `getOwnedClass` for every `classId` + `SERIAL_RE` etc.

**Live TODO:** `INSERT INTO school.people …` as authenticated.

### D. Steal another school’s teacher
```sql
UPDATE school.classes SET teacher_id = '<teacher-from-B>' WHERE id='<my-class>'
```
→ Trigger `enforce_same_tenant(teacher_id → people)` checks `people.school_id` vs `classes.school_id` → `23514`.

### E. school_id hoisting / move school
```sql
UPDATE school.people SET school_id = '<B>' WHERE id = '<my-student>'
```
→ `forbid_school_id_change()` trigger raises `23514` on `UPDATE OF school_id`. Covers `school.schools`, `notifications`, `staff_users`, `payment_intents`, etc. (03).

### F. user_metadata spoof
Old anti-pattern: `auth.jwt() ->> 'user_metadata' ->> 'school_id'`. **This branch does NOT use it.** `auth_school_id()` default (04) is `SELECT school_id FROM school.staff_users WHERE auth_user_id=auth.uid()`. 04 warns if `src ILIKE '%user_metadata%'` — not present. `lib/auth-guard` never reads `user.user_metadata.role`. So `supabase.auth.updateUser({data:{school_id:'B'}})` has no effect.

### G. Money: bump own wallet / mint transactions
```sql
UPDATE public.wallets SET balance=999999 WHERE tenant_id='<B>'
INSERT INTO public.transactions (wallet_id, amount, reference) VALUES ('<any>', 100000, 'evil')
SELECT * FROM public.wallets WHERE tenant_id='<B>'
```
- 06: `REVOKE INSERT/UPDATE/DELETE/TRUNCATE ON public.wallets/transactions FROM authenticated`, `REVOKE ALL FROM anon`. Even `SELECT *` is limited by `school_wallet_read` policy `tenant_id::text = auth_school_id()::text`. Cross-tenant SELECT returns 0 rows.
- Functions `public.credit_wallet`, `school.apply_payment`, any `*wallet*/*sms*/*payment*` → `REVOKE EXECUTE FROM anon,authenticated` (06 §1). Only `service_role` (server, Edge Function with service key, NaJiki Prisma) can call.

### H. Payment webhook tenant confusion
NaJiki webhook for School B is delivered with `p_claimed_school = <B>`. Attacker tries to credit it to School A by replaying same `paymentId`:
- `school.apply_payment` line `IF p_claimed_school IS NOT NULL AND p_claimed_school <> v_intent.school_id THEN log 'school_mismatch' → return` (05/07). Intent’s `school_id` was set when School A (or B) created the top-up; mismatch is logged and not credited to attacker.
- `provider_ref` duplicate check + advisory lock prevents double-credit even if webhook resent inside 72h window.

### I. SMS webhook logs exfiltrate
```sql
SELECT payload FROM public.sms_webhook_logs LIMIT 10
```
- Before 12: `PERMISSIVE FOR ALL TO authenticated USING (true)` → any logged-in user could read every school’s delivery reports. **After 12:** that policy dropped, `REVOKE ALL FROM anon,authenticated`, only `service_role USING(true)`. Static audit loop in 12 warns if any `authenticated` policy remains.

### J. Device command injection
- Attacker queues command for another school’s device by `serial_number`:
  - `getOwnedDeviceBySerial(admin, schoolId, serial)` does `eq('school_id', schoolId).eq('serial_number', clean)` with `SERIAL_RE` uppercase/no-wildcards. Returns null if not owned. `commandQueue` verifies again before insert. Trigger `enforce_same_tenant` on `device_commands.device_id → devices` as final guard.

### K. student_parents without school_id
`student_parents` has no `school_id`; scoping via `EXISTS(SELECT 1 FROM people p WHERE p.id=student_id AND p.school_id=auth_school_id())` (04 §2b). So guardian of B linked to student of A fails `enforce_student_parent_same_tenant()` trigger.

---

## 3) What we COULD NOT verify live (DB unhealthy)

- `SELECT 1` already timed out → `connection timeout`. `get_project_health(db)` → `healthy=false UNHEALTHY`.
- TODO-live when DB recovers (run against `vzvtirgkjvhnnqwmpsbj`):
  1. `SELECT schemaname,tablename,rowsecurity FROM pg_tables WHERE schemaname='school'`
  2. `SELECT * FROM pg_policies WHERE schemaname='school'`
  3. `SHOW` that `auth_school_id()` prosrc uses `staff_users` not `user_metadata`
  4. Authenticated pen test: create two test schools/users, assert A cannot `SELECT` B rows, cannot `INSERT` with B `class_id`, gets `23514` on `school_id` update
  5. `SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' AND grantee IN ('anon','authenticated')` — should show no `INSERT/UPDATE/DELETE` on wallets/transactions/tenants
  6. `SELECT proname FROM pg_proc JOIN pg_namespace ON pronamespace=pg_namespace.oid WHERE nspname IN ('public','school') AND has_function_privilege('anon', oid, 'EXECUTE')` — should be empty for money functions
  7. Verify `sms_webhook_logs` has no `authenticated` policy (`SELECT * FROM pg_policies WHERE tablename='sms_webhook_logs'`)

---

## 4) Findings / verdict

**Strengths (would survive a hard pen test on current migrations + code):**
- Double RLS (permissive+restrictive) defeats old leaky policies.
- DB triggers make service-role misuse still fail (important because most app code uses `createAdminClient()` which bypasses RLS — without triggers a bug in `lib/tenant.ts` would be game over).
- `forbid_school_id_change` prevents silent tenant hopping.
- Money fully locked to `service_role`; client cannot INSERT transactions or move tenant_code.
- Webhook log leak M-01 is now closed (12).
- Auth chain is textbook: `getUser()` + service-role `admin_profiles` + `staff_users` → `auth_school_id()`; never trusts `user_metadata`.

**Residual risks / notes:**
- `public.wallets` hard lock now unconditional (06) — good; but 04’s `public` hardening was behind `SET smartskoolz.harden_public='on'` and did nothing unless someone ran it. Teams must remember to run 06 after 04 (docs say so, but migrations are independent).
- `school.payment_intents` RLS is `GRANT SELECT TO authenticated` (05) so users can list their own intents; they still cannot credit without `apply_payment` (which is revoked). That read is intentional for UI, but means intent references are readable by owner — acceptable.
- `staff_users` secret columns are hidden only for `authenticated`; any code that still uses anon key outside middleware would bypass — but middleware now blocks all protected routes for anon, and `admin.ts` throws if `SERVICE_ROLE == ANON_KEY`.
- DB health degraded at test time — no live proof; treat this as code-review PASS pending live run.

---

## 5) Recommendation re-run

When `vzvtirgkjvhnnqwmpsbj` is healthy:

```sql
-- quick smoke (as postgres owner or anon+auth check via REST)
select school.auth_school_id(); -- should return own school or null for anon
select * from pg_policies where schemaname='school' limit 5;
select grantee, privilege_type, table_schema, table_name
from information_schema.role_table_grants
where grantee in ('anon','authenticated') and table_schema='public' and table_name in ('wallets','transactions','tenants','sms_webhook_logs');
```

If those return 0 dangerous grants and RLS rows show `USING (school_id = school.auth_school_id())`, mark challenge **PASS**.

*Report generated from repo static analysis + Supabase migration SQL. DB liveness not proven.*
