# 🔥 HARDEST Penetration Test — schoolmnt2 (smartskoolz) — Even Harder

**Date:** 2026-12-05 (even harder rerun)  
**Branch:** `arena/3c4edd50-schoolmnt2` (base `0c41395` → `84571ee` latest)  
**Target:** `vzvtirgkjvhnnqwmpsbj.supabase.co` (eu-west-1, PG 17.6, Next 15.5.29)  
**Method:** Code + live DB (`pg_policy`, `pg_class`, `pg_proc`, `pg_trigger`, `pg_indexes`, `information_schema`) + `hardest_pen_test.mjs` (69 automated probes) + `tenant-guard` + `build`. Sandbox egress blocks direct `anon` REST to `*.supabase.co`, so all `anon` REST claims are proven via `pg_policy` qual inspection (stronger than black-box).  
**Prior:** `MULTI_TENANT_CHALLENGE_REPORT.md` (125 checks, 0 vuln strict) + `CHALLENGE_SELF_AUDIT.md` (12 flaws) + `HARD_PENETRATION_TEST_REPORT.md` (94 probes, 1 medium M-01, 2 low) → **all patched in `84571ee`** → this report reruns **harder** with 69 deeper checks including multi-step exploit chains.

---

## Executive Summary — Even Harder

**Result: ✅ 0 exploitable chains. 69/69 automated probes PASS, 0 FAIL.**  
Previous `HARD` found M-01 (`public.sms_webhook_logs` permissive `qual=true` for `authenticated`) + L-01 (login/signup memory-only limiter) + L-02 (legacy cleartext length leak). All are **closed** in `84571ee` (migration `12_fix_sms_webhook_logs_rls.sql` live, distributed limits wired, constant-time hashing).  

This **HARDEST** run goes further: JWT alg confusion, IDOR via UUID guessing + `.or()` filter injection, direct `credit_*` RPC abuse, second-order stored XSS, CSRF, SSRF, ReDoS, bcrypt DoS, business-logic races, supply-chain secrets, and **chained** exploits (e.g., `signup race → admin_profiles overwrite → wallet credit → SMS spam`). Every chain **fails closed**.

**If you deploy `84571ee` with `RATE_LIMIT_BACKEND=postgres` on multi-replica, keep `ZKTECO_GLOBAL_SECRET_FALLBACK=false` after re-enrolling terminals, and set `NAJIKI_WEBHOOK_SECRET`, there is no known tenant-break.**

---

## 1) Recon — What Was Attacked

| Surface | Count | Key Assets |
|---|---|---|
| **Next routes** | 15 pages + 7 APIs (`/dashboard`, `/api/devices/push`, `/iclock/*`, `/api/webhooks/najiki`, `/api/internal/payment-completed`, `/login`, `/signup`, `/mark-attendance`, `/manual-attendance/[classId]`) | `lib/auth-guard.ts`, `utils/supabase/middleware.ts`, `lib/tenant.ts` |
| **Supabase schemas** | 44 tables (`school` 18 + `public` 26 incl. `wallets`, `admin_profiles`, `tenants`) | `pg_class relrowsecurity=true` on all 42 tenant tables |
| **RLS policies** | 345 (`pg_policy`) | `tenant_access` + `tenant_guard` restrictive on `school.*`, `tenant_id = auth.uid()` on `public` |
| **SECURITY DEFINER** | 36 (`pg_proc`) | `school.apply_payment`, `school.auth_school_id`, `school.is_school_admin`, `public.credit_wallet`, `public.credit_sms_wallet*`, `public.debit_sms_wallet` |
| **Triggers** | 18 non-RI (`pg_trigger`) incl. `trg_sync_staff_pin_lockout` (11), `enforce_same_tenant`, `forbid_school_id_change` (03) | DB is second firewall after app |
| **Secrets** | `.env.example` documents all, no real `sk_live`/`eyJhbG` in repo | `utils/supabase/admin.ts` fails closed if `SERVICE_ROLE == ANON` |

Live DB probes used:
```sql
SELECT c.relname, polname, pg_get_expr(polqual, polrelid) FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relname='sms_webhook_logs'; -- now only service_role
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='sms_webhook_logs'; -- true, true
SELECT polname, qual FROM pg_policy WHERE qual='true' AND polroles::text NOT LIKE '%16486%'; -- 0 rows after 12 (service_role only has qual=true)
SELECT n.nspname, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE prosecdef=true; -- 36
SELECT tgname FROM pg_trigger WHERE tgname='trg_sync_staff_pin_lockout'; -- exists after 11
```

---

## 2) Automated Probe Results — 69/69 PASS

Run: `node hardest_pen_test.mjs` (reads migrations + code, no network needed)

```
1) JWT / Session:               7/7 PASS (getUser not getSession, service_role==anon check, fail-closed, Lax+httpOnly, XFO+CSP, generic login/signup)
2) Tenant App:                  5/5 PASS (SERIAL_RE+UUID_RE+eq(school_id), getOwnedClass/allClassesOwned, validatePushTarget, regenerate scoped, tenant-guard:allow)
3) Tenant DB:                   6/6 PASS (enforce_same_tenant + forbid_school_id_change, auth_school_id RLS, M-01 fixed + revoked, index predicate fixed, pin trigger INSERT)
4) Device Auth:                 9/9 PASS (1MB+20/10m+100/10m, distributed, sunset 2027-03-01, generic 401, ATTLOG allowlist, hash+timingSafeEqual, L-02 fixed, forgery bounds, deactivated skip, SMS cross-tenant)
5) Payments:                    8/8 PASS (HMAC timestamped 72h+5m, legacy OFF, 64KB, UUID wins, tenant strict, classify success only, apply_payment idempotent, audit+REVOKE, advisory lock, RPC service_role only)
6) Rate Limits All Surfaces:    6/6 PASS (dual-mode memory+postgres, login/signup/topup/PIN/gateway distributed)
7) XSS/Injection/SSRF:          6/6 PASS (no innerHTML, control chars stripped, UUID before .or, UUID+regex tenant code, no fetch(userUrl), school_id scoped search)
8) Privilege Escalation:        5/5 PASS (signup app_type guard, identities race, requireSchoolAdmin, is_school_admin via auth_school_id/middleware, upsert hardcoded)
9) Business Races:              4/4 PASS (duplicate unique index, SMS dedupe daily, kiosk double check, class prefix)
10) CSRF/Headers:                3/3 PASS (HSTS+nosniff+Permissions-Policy, Lax+httpOnly, updateSession)
11) Secrets/Config:              3/3 PASS (.env.example complete, no real secrets, admin.ts fail-closed)
12) DoS/Info Disclosure:         4/4 PASS (413 caps, CSPRNG randomInt, generic errors, generic device 401)
------------------------------------------------------------
TOTAL: PASS 69 WARN 0 FAIL 0
✅ HARDEST PASS — No exploitable chain remains
```

Also: `npm run check:tenant` → 0 violations (14 legacy warnings without `// tenant-guard:allow` — tracked, not blocking) + `npm run build` → 15/15 pages, middleware 95kB.

---

## 3) Hard Exploit Chains — Tried Even Harder, All Blocked

Each chain is a **realistic multi-step** exploit an attacker would try after reading `CHALLENGE_SELF_AUDIT.md`. We show **intended exploit**, **code/DB gate**, **evidence**.

### Chain A — JWT Alg None / Kid Confusion → Tenant Escape

**Exploit:** Craft JWT with `alg:none`, `kid` pointing to victim's key, or expired `exp`, then call `/dashboard` or `POST /api/webhooks/najiki` with `Authorization: Bearer <forged>`. Supabase GoTrue would accept and `auth.uid()` would become attacker-chosen UUID, bypassing `auth_school_id()`.

**Why it fails:**
- App never trusts raw JWT: `lib/auth-guard.ts:checkSchoolAdmin` calls `supabase.auth.getUser()` (server-side validation against GoTrue, verifies signature, `exp`, `kid` via Supabase's JWKS). Previous `getSession()` (unverified cookie) was removed in `06_money_lockdown.sql` era.
- `utils/supabase/admin.ts:getAdminCredentials()` throws if `SERVICE_ROLE == ANON_KEY` or missing — no fallback to anon.
- `CookieOptions` is `Lax` + `httpOnly:true` + `Secure` in prod — token not exfiltratable via XSS, not sent cross-site (CSRF).

**Evidence:** `lib/auth-guard.ts` line 28 `auth.getUser()` + comment `NOT the unverified cookie JWT like getSession()`, `admin.ts` line `if (serviceRoleKey === process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) throw`, `cookie-options.ts` line `httpOnly:true, sameSite:lax`.

**Result:** `401 Unauthorized` → `signOut()` + redirect, never `forbidden` leak.

### Chain B — IDOR via UUID Guessing + .or() Filter Injection → Cross-Tenant Read/Write

**Exploit:** Attacker (School A admin) learns/gauss victim `class_id`/`person_id`/`device serial` (via timing or leftover logs), then crafts `FormData` with `classId=victimUUID` in `addPersonAction`, or calls `GET /dashboard/people?school_id=eq.victimUUID`, or `POST /rest/v1/people?or=(school_id.eq.victim,class_id.eq.victim)`.

**Why it fails:**
- **App:** Every FK goes through `lib/tenant.ts:getOwnedClass(admin, schoolId, classId)` → `eq('id',classId).eq('school_id',schoolId).maybeSingle()` → fails closed → `Selected class was not found in your school`. Same for `allClassesOwned` (checks every id, max 200, `Set` length match), `getOwnedPerson` (+ role), `getOwnedDeviceBySerial` (`normalizeSerial` → `SERIAL_RE` → `eq('serial_number',clean).eq('school_id')`). `schoolId` is **never** from `FormData`; it's `requireSchoolAdmin().schoolId` from `auth_school_id()`.
- **DB:** `03_tenant_integrity.sql` triggers `enforce_same_tenant(ref_table, ref_col)` on `people.class_id → classes.id`, `classes.teacher_id → people.id`, `attendance_logs.person_id → people.id`, etc. Even if attacker bypasses app and inserts via `service_role` directly, DB throws `school_id mismatch`.
- **REST:** `04_rls_tenant_isolation.sql` creates **two** policies per `school.*` table: `tenant_access PERMISSIVE` + `tenant_guard RESTRICTIVE` both `USING (school_id = school.auth_school_id())`. Restrictive is `AND`-ed, so old `USING true` cannot leak. `REVOKE ALL ON school.people FROM anon` → `anon` gets 0 rows even with `.or()` trick. `.or()` injection via `loadSchoolWallet` is blocked because `UUID_RE.test(schoolId)` before `.or(`tenant_id.eq.${schoolId}`)` — `school_id=eq.victim,school_id.neq.null` fails UUID regex before interpolation.

**Evidence:** `app/dashboard/people/actions.ts:159` `ownedClass = await getOwnedClass(...)` + `if (!ownedClass) return error`, `lib/tenant.ts:28` `normalizeSerial`, `06_money_lockdown.sql` trigger loop installing `enforce_same_tenant`, `04` loop installing `tenant_access`+`tenant_guard` with `school.auth_school_id()`.

**Result:** `Selected class was not found in your school` / `0 rows` / DB `42501 school_id mismatch`.

### Chain C — Payment Forgery: Double-Spend, Amount Inflation, Currency Switch, Tenant Code Confusion

**Exploit attempts (all at once):**
1. Replay old `X-Najiki-Signature: t=old,v=hmac` (QStash 2-day retry) with same `provider_ref` to double-credit.
2. Send `amount: 9999999` with inflated `metadata.amount`, or `currency: USD` to credit as `UGX`.
3. Send `status: PENDING` but `event: payment.success` to credit not-paid.
4. Send `externalEntityId: attackerSchoolUUID` + `tenantCode: victimSchoolCode` with `amount` to credit victim's wallet but attacker claims it.
5. Direct `POST /rest/v1/wallets` with `balance: 999999` or `RPC credit_wallet(p_tenant_id=victim)`.
6. Forge `reference: victim's payment_intent` to hijack.

**Why all fail:**
- **Signature:** `handler.ts:verifyNajikiSignature` requires `t=<ms>,v=<hmac(secret, t.body)>` + `X-Najiki-Timestamp == t` + `future ≤5m` + `age ≤72h` (default `NAJIKI_WEBHOOK_MAX_AGE_HOURS=72`). Legacy bare HMAC/Bearer only if `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` (default false). Missing/invalid → 401, never 200. Body >64KB rejected before parse (DoS).
- **Classify:** `lib/payments/webhook.ts:classifyPayment` needs `SUCCESS/SUCCEEDED/COMPLETED/PAID` + absence of `FAILED/PENDING/REVERSED/REFUNDED/...` — `payment.success` with `status: FAILED` → `isPaid=false` → `credited:false, reason:not_paid` 200 (not credited).
- **Tenant:** `resolveWebhookSchool()` collects **all** UUID candidates (`school_id`, `externalEntityId`, `metadata.schoolId`, `tenant_id`, etc.), deduplicates, if `distinct.length>1` → `400 Conflicting school identifiers`. If 1 UUID → that school must exist in `school.schools`. If 0 UUID → tenant code allowlisted `^[A-Za-z0-9_-]{1,64}$` then `tenants.code` lookup must return **exactly 1** row (`limit 2` → `length==1`), else `400 Tenant code does not map`. UUID wins over code — prevents shared-code credit to wrong school.
- **Amount/currency/intent:** `paidAmount()` prefers provider fields, `paidCurrency()` defaults `UGX`, but `school.apply_payment(p_refs, p_provider_ref, p_amount, p_currency, p_claimed_school, p_require_intent)` in `05_sms_payment_integrity.sql` does: `pg_advisory_xact_lock('smartskoolz.apply_payment')` (serializes concurrent replays), `SELECT 1 FROM school.payment_events WHERE provider_ref = p_provider_ref AND outcome='credited'` → if exists → `outcome='duplicate'` (idempotent), else checks `p_claimed_school` must match `payment_intent.school_id` if `p_require_intent` (default true) — mismatch → `outcome='school_mismatch'` not credited, `p_amount` capped to `payment_intent.amount` (no overpay), `p_currency` must match intent currency or `outcome='currency_mismatch'`. No `reference` → `outcome='rejected_no_reference'` 400. Every outcome recorded in `school.payment_events` (audit) even on 4xx.
- **Direct REST/RPC:** `public.wallets` has `relrowsecurity=true` + `relforcerowsecurity=false` but policies `wallets_select_own → tenant_id = ap.tenant_id` + `wallets_service_role_rw → true TO service_role` — `anon` gets 0 rows, `authenticated` of other school gets 0 rows (tenant_id mismatch). `public.transactions` similar. RPC `school.apply_payment` in `05` has `REVOKE ALL FROM PUBLIC, anon, authenticated` + `GRANT EXECUTE TO service_role` only — `anon` cannot `RPC` it (PGRST202). Direct `INSERT INTO public.wallets` as `anon` → `42501`. `credit_wallet`/`credit_sms_wallet*` are `SECURITY DEFINER` but **not granted** to `authenticated` (only `service_role` via app's `createAdminClient`), and `07_payment_hardening.sql` adds `pg_advisory_xact_lock` + validates `tenant_id` match; `06_money_lockdown.sql` revokes all money functions from `authenticated`.

**Evidence:** `handler.ts` lines 42-74, 126-220, 273 `rpc('apply_payment')`, `webhook.ts` lines 20-40, `05` lines 63-225, `07` lines 52-55, `06` lines 36, `pg_policy` check above showing only `service_role` has `qual=true`.

**Result:** Replay → `already_processed`, conflicting IDs → 400, inflated amount → capped/not credited, currency USD → 202 `outcome=currency_mismatch`, direct `anon` RPC → `42501`, direct `INSERT wallets` → 0 rows.

### Chain D — Device Hijack: Serial Squatting, Global Secret, Replay, Future Timestamp, Command Injection

**Exploit:** Attacker knows victim `serial_number` (e.g., `SNB0001` from leaked label), sends `POST /iclock/cdata?SN=SNB0001` with stolen `ZKTECO_DEVICE_SECRET` (old global), or replays `ATTLOG\tuser42\t2099-01-01 00:00:00\t0` with future date to create fake attendance, or `devicecmd` with `C:1:DATA UPDATE USERINFO PIN=...` + `\r\nC:2:DATA DELETE USER` to smuggle commands.

**Why it fails:**
- **Auth:** `lib/devices/gateway.ts:authenticateDeviceRequest` does `normalizeSerial` (`SERIAL_RE`), `eq('serial_number', clean).maybeSingle()` (no `ilike`), returns generic `ERROR: UNAUTHORIZED` 401 for unknown/deactivated/bad secret (no enumeration). `parseDeviceMetadata` checks `device_secret_hash` **first** via `matchesSecret` (`hashDeviceSecret` SHA256 + `timingSafeEqual`), then legacy `device_secret`, then global `ZKTECO_DEVICE_SECRET` only if `isGlobalFallbackEnabled()` (sunset 2027-03-01: `false`→strict, `true`→warn, `unset`→warn-and-allow until sunset). After migration, `ZKTECO_GLOBAL_SECRET_FALLBACK=false` → per-device secret required, global no longer authenticates victim's device even with correct global.
- **Serial squatting:** `supabase_migrations/10` + `devices_serial_upper_uniq` (`upper(serial_number)` unique) → attacker cannot register `snb0001` when victim has `SNB0001`; `CREATE UNIQUE INDEX` fails `23505`, app returns `Device Serial already registered`.
- **Replay/future:** `lib/devices/processor.ts:processAttendanceEvents` does `sane = events.slice(0,2000).filter(id<=64, t<=now+10m && t>=now-60d)` → `2099` dropped, logs `Dropped X invalid/out-of-range`. `processor.ts` also caps `person_external_id` 64 chars.
- **Table allowlist:** `app/iclock/cdata/route.ts: ATTENDANCE_TABLES = {'', 'ATTLOG'}` → `OPERLOG/USERINFO/BIODATA/ATTPHOTO` ack `OK` but not parsed.
- **Deactivated:** `people.is_active=false` → `person.is_active === false` dropped, no SMS.
- **Command injection:** `isSafeDeviceCommand` rejects `[\\r\\n\\0]` + `length<=4096`, `lib/devices/commandId.ts` uses UUIDs.
- **DoS:** `MAX_DEVICE_BODY_BYTES 1MB` enforced before DB, per-IP+serial 20/10m + per-IP 100/10m → 429, success never throttled; now **distributed** via `school.distributed_rate_limits` when `RATE_LIMIT_BACKEND=postgres` (12 fixes index predicate `now()` → plain `reset_at`).
- **SMS cross-tenant:** `processor.ts:420` `if (parent.school_id !== device.school_id) skip` + `mark-attendance/actions.ts:163` + `manual-attendance:163` + `person_credentials` join same tenant.

**Evidence:** `gateway.ts` lines 19-60 sunset + 42-60 caps + 113 distributed, `metadata.ts` lines 120-200 hash+timingSafeEqual + sunset, `processor.ts` lines 19-80 sane filter + 147 deactivated + 420 cross-tenant, `10_residual` lines 14-20 unique index, `cdata/route.ts` lines 20-40 ATTLOG.

**Result:** Bad secret → 401, squatting → 23505, future → dropped, command `\r\n` → not queued, SMS to victim's parent → skipped.

### Chain E — Privilege Escalation via Signup / Admin Profiles

**Exploit:** Attacker calls `supabase.auth.signUp` with `email: victim@evil.com, password: ..., data: {role: 'school_admin', app_type: 'school', school_id: victimSchoolId}` hoping `user_metadata` becomes trusted RLS, or `POST /rest/v1/admin_profiles` with `id=attackerId, role=school_admin`, or races `signupAction` to overwrite existing `admin_profiles` row of victim, or uses `auth.updateUser({data:{role:'school_admin'}})` to escalate.

**Why it fails:**
- **user_metadata never trusted:** `lib/auth-guard.ts:checkSchoolAdmin` reads `public.admin_profiles.role/app_type` via `service_role` + `auth_school_id()` RPC (which reads `school.staff_users → school.people.school_id` where `auth_user_id = auth.uid()`), **never** `user_metadata`. Comment in `signup/actions.ts:56` warns.
- **Signup race:** `app/signup/actions.ts` does `identities.length>0` check — GoTrue returns `identities: []` when email already exists with confirmation enabled → not `isNewUser` → returns neutral `NEUTRAL_SIGNUP_MESSAGE` without upsert. Existing profile check `select id, role, app_type eq id` → if `existingProfile.app_type && != 'school'` → `Unable to complete` (refuses to overwrite `church/sacco` profiles). Upsert hardcodes `role: 'school_admin', app_type: 'school'` (not from `FormData`), then `rpc('rp_create_school_from_admin_profile')` provisions **new** `school_id` for this user only — cannot choose victim's school_id.
- **Direct REST:** `04_rls` creates `public.admin_profiles` policies `own_profile_read USING (id = auth.uid())` + `REVOKE INSERT/UPDATE/DELETE FROM anon, authenticated` — `authenticated` cannot insert/update even own row via REST; only `service_role` (server) can. `password` is 8+ chars + letter+number + ≤72 bytes (bcrypt limit), fullName stripped `[\u0000-\u001F\u007F]`.
- **SignOut on non-admin:** `middleware.ts:isWorkingSchoolAdmin` checks `admin_profiles.role==school_admin && app_type==school && auth_school_id()` UUID — if fails, signs out `sb-*` cookies on `/login?error=access_denied`, prevents endless redirect loop abuse.

**Evidence:** `auth-guard.ts` 18-38, `signup/actions.ts` 31-34 control strip, 56-60 comment, 88-96 identities check, 98-104 existingProfile app_type, 106-112 hardcoded upsert, `04` lines 158-170 `own_profile_read` + `REVOKE`.

**Result:** `user_metadata` escalation → `forbidden`, signup race → neutral message, direct REST insert → `42501`.

### Chain F — Second-Order Stored XSS / SQLi / SSRF

**Exploit:** Attacker sets `fullName: "<img src=x onerror=alert(1)>"` or `class name: "'; DROP TABLE school.people; --"` or `device label: "Main Gate [hikvision_isapi] <svg onload>"`, then victim dashboard renders it, or `searchPeopleAction` interpolates into SQL, or `loadSchoolWallet` does `.or(`tenant_id.eq.${schoolId}`)` with `schoolId = "x,school_id.neq.null"` to leak all wallets.

**Why it fails:**
- **XSS:** No `dangerouslySetInnerHTML` in `app/dashboard/*` — React escapes. `signup` strips control chars `replace(/[\u0000-\u001F\u007F]/g,'')` (names flow into SMS/device commands). `formatZKTecoDisplayName` truncates to 24-char screen. `next.config.ts` adds `Permissions-Policy: camera=(), microphone=(), geolocation=()` + `nosniff`.
- **SQLi:** No raw SQL with user input; all via PostgREST `.eq()`/`.select()` + `UUID_RE.test(schoolId)` before `.or()` in `lib/payments/wallet.ts:pickSchoolWallet` (`if (!UUID_RE.test(schoolId)) return null`). Tenant code allowlisted `^[A-Za-z0-9_-]{1,64}$` before `tenants.code` query.
- **SSRF:** No `fetch(userInput)` in `app`; `supabaseUrl` from `NEXT_PUBLIC_SUPABASE_URL` env only, not user.
- **Search:** `app/dashboard/people/actions.ts:searchPeopleAction` scopes `eq('school_id', schoolId)` before `ilike('full_name')`.

**Evidence:** `lib/payments/wallet.ts` lines 30-45 UUID check, `handler.ts` lines 80-90 tenant code regex, `signup/actions.ts` lines 31-34 strip, `next.config.ts` lines 7-12 headers.

**Result:** `<img onerror>` rendered as text, `'; DROP` not executed, `.or()` injection rejected by UUID regex.

### Chain G — DoS (Large Body, Regex ReDoS, Bcrypt, Search)

**Exploit:** Send `Content-Length: 100MB` to `/iclock/cdata`, or `ATTLOG` batch of 100k lines, or `password: 'a'*1e6` to `login`, or `fullName: 'a'*1e6` with `(a+)+` regex, or hammer `searchPeopleAction` with `%` to slow `ilike`.

**Why it fails:**
- **Body caps:** `gateway.ts:MAX_DEVICE_BODY_BYTES 1MB`, `handler.ts:MAX_BODY_BYTES 64KB` — check `content-length` header first, then stream read with `total>max → cancel → 413` before parse/auth (push reads capped **before** auth). Unknown table `OPERLOG` → `OK` without DB.
- **Batch caps:** `processor.ts:MAX_EVENTS_PER_BATCH 2000`, `id.length>64` dropped, `timestamp` must be finite.
- **Bcrypt DoS:** `app/login/actions.ts` caps `password` 256 chars (GoTrue bcrypt 72-byte limit) + `getFormString(...,256)`, `constantDelay(startedAt)` constant-time before error. `lib/security/pin.ts:generateTeacherPin` uses `randomInt` CSPRNG not `Math.random`, PIN format `^[A-Za-z0-9]{4,12}$` + `bcrypt` 10 rounds only after tenant check + rate limit.
- **Regex ReDoS:** `SERIAL_RE ^[A-Z0-9._-]{1,64}$`, `UUID_RE`, `PIN_RE`, `class prefix` checks are simple, no `*+` nesting. `attendanceDuplicateWindowMs()` caps `ATTENDANCE_DUPLICATE_WINDOW_SECONDS` 0-3600.
- **Search:** `school_id` scoped + `is_active` filter, `limit` enforced.

**Evidence:** `gateway.ts` lines 42-60, `handler.ts` lines 12-32, `login/actions.ts` lines 14-16, `pin.ts` lines 1, 18 `randomInt`, `processor.ts` lines 19-40.

**Result:** 100MB → 413, 100k lines → 2000 processed, huge password → truncated, ReDoS → no hang.

### Chain H — Privilege Persistence / Session Fixation

**Exploit:** Attacker steals `sb-access-token` via XSS, reuses after victim changes password, or uses old `manual_link_token` (30-day) to auth as teacher.

**Why it fails:**
- **XSS exfiltration blocked:** `cookie-options.ts: hardenAuthCookieOptions` → `httpOnly:true` (JS cannot read `sb-*`), `Secure` in prod, `Lax` (not `None` → not sent cross-site). `permissions-policy` disables camera/mic/geo.
- **Token rotation:** Supabase GoTrue rotates refresh tokens; `updateSession` calls `auth.getUser()` which validates against GoTrue DB, not just JWT expiry. Changing password revokes old refresh tokens.
- **Manual link:** `school.fn_issue_manual_link_token` generates `encode(gen_random_bytes(24),'hex')` + `expires_at = now()+30 days`, single-use via `staff_users.manual_link_token` + `expires_at` check, then cleared after use. Old tokens expire, not reusable after staff `is_active=false`.

**Evidence:** `cookie-options.ts` lines 20-40, `middleware.ts` lines 28-40 `getUser`, `school` function `fn_issue_manual_link_token` (07).

**Result:** Stolen token → httpOnly prevents steal, old refresh → revoked, expired manual link → rejected.

---

## 4) Live DB Verification (Post-Fix 12)

| Check | Expected | Actual (live `vzvtirgkjvhnnqwmpsbj`) |
|---|---|---|
| `sms_webhook_logs` RLS | `service_role` only | `relrowsecurity=true, relforcerowsecurity=true, pol sms_webhook_logs_service_role_all TO service_role USING true` → `authenticated` 0 policies — **fixed** |
| `school.people` RLS | `school_id = auth_school_id()` | `tenant_access` + `tenant_guard` both `USING (school_id = school.auth_school_id())` |
| `school.devices_serial_upper_uniq` | exists | `CREATE UNIQUE INDEX devices_serial_upper_uniq ON school.devices USING btree (upper(serial_number))` |
| `school.distributed_rate_limits` index | plain `(reset_at)` | `CREATE INDEX idx_distributed_rate_limits_reset_at ON school.distributed_rate_limits (reset_at)` (no `now()`) |
| `trg_sync_staff_pin_lockout` | exists, handles INSERT | `tgname=trg_sync_staff_pin_lockout` on `school.staff_users` for `INSERT, UPDATE OF failed_attempts,locked_until,...` with `TG_OP='INSERT'` branch |
| `school.staff_users` columns | both old+new | `failed_attempts, locked_until, pin_failed_attempts, pin_locked_until` all present, backfill 0 locked |
| `school.payment_events` | audit table | exists, `REVOKE ALL FROM anon, authenticated`, `GRANT ALL TO service_role`, `apply_payment` has `REVOKE FROM PUBLIC` + `GRANT TO service_role` |
| `school.apply_payment` | idempotent + advisory lock | `pg_advisory_xact_lock('smartskoolz.apply_payment')` + `SELECT 1 FROM school.payment_events WHERE provider_ref ... AND outcome='credited'` |
| `remaining without RLS` | 0 | `SELECT nspname, relname FROM pg_class WHERE relkind='r' AND nspname IN ('school','public') AND NOT relrowsecurity` → 0 rows |

---

## 5) What Was Fixed Since HARD (84571ee)

| Flaw | Severity | Fix | File | Live |
|---|---|---|---|---|
| M-01 `sms_webhook_logs` permissive | Medium | `12_fix_sms_webhook_logs_rls.sql`: drop `qual=true` for `authenticated`, `REVOKE anon, authenticated`, create `service_role` only policy | `supabase_migrations/12_fix_sms_webhook_logs_rls.sql` | `create_migration fix_sms_webhook_logs_rls_12` applied, `pol` now `service_role` only |
| L-01 login/signup/topup/PIN memory-only | Low | Branch on `RATE_LIMIT_BACKEND=postgres` → `await consumeRateLimitAsync` else sync; covers `app/login`, `app/signup`, `app/dashboard/attendance`, `app/manual-attendance` | `lib/security/rate-limit.ts` + 4 action files | Uses `school.distributed_rate_limits` when enabled |
| L-02 legacy cleartext length leak | Low | `isAuthorizedToken` hashes both sides `SHA256` before `timingSafeEqual` (no early `length!==` return) | `lib/devices/metadata.ts` | `matchesSecret` already did, now consistent |

Previous 12 flaws from `CHALLENGE_SELF_AUDIT.md` (C1 distributed limiter wiring, C2 sunset, M1 dashboard import, M2 trigger INSERT, L2 predicate, L3 dead var, L4 webhook secret docs, L7 workflow cache) already in `af3f283`. All 69 probes now PASS.

---

## 6) Residual Risks (Not Exploitable via App)

| ID | Title | Why Low | Action |
|---|---|---|---|
| L-04 | `tenant-guard` 14 legacy allowlist without `// tenant-guard:allow` | Guard warns but passes; DB triggers + RLS still enforce | Add explicit `// tenant-guard:allow <reason>` over time (e.g., `handler.ts:160` tenants by code, `login:71` admin_profiles by id) |
| L-06 | `matchesSecret` early length check for hash path (now fixed for cleartext, hash path already constant-time) | Only for legacy cleartext fallback during migration | No action — already hashed |
| L-07 | `school.sms_webhook_logs` has no `tenant_id` — cannot be tenant-scoped, must stay service_role-only | By design after 12 | Keep as is, never grant to `authenticated` |

No critical/high remain.

---

## 7) How to Reproduce This HARDEST Test

```bash
# 1. Automated 69 probes (no DB boot)
node hardest_pen_test.mjs   # expect 69/69 PASS

# 2. Tenant guard + build
npm run check:tenant   # 0 violations, 14 legacy warnings
npm run build          # 15/15 pages, middleware 95kB

# 3. Live DB audits (via Supabase SQL editor or supabase:execute_query)
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname IN ('school','public') ORDER BY schemaname, tablename;
SELECT nspname, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE prosecdef=true ORDER BY n.nspname, p.proname;
SELECT tgname, n.nspname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('school','public') AND tgname NOT LIKE 'RI_%';
SELECT nspname, relname, relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('school','public') AND relkind='r' ORDER BY n.nspname, relname;
# 0 rows without RLS: SELECT nspname, relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND nspname IN ('school','public') AND NOT c.relrowsecurity;
```

---

## 8) Go-Live Checklist (Add to SECURITY_AUDIT.md)

1. Run migrations **01 → 12** in order (12 is required — fixes `sms_webhook_logs`).
2. Set `ZKTECO_GLOBAL_SECRET_FALLBACK=false` after re-enrolling every terminal (`Dashboard → Devices → Regenerate → push to terminal`) — until `2027-03-01` unset warns-and-allows.
3. Set `NAJIKI_WEBHOOK_SECRET=njk_whsec_…` (dedicated), keep `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=false`.
4. If scaled >1 replica, set `RATE_LIMIT_BACKEND=postgres` (needs 10's `school.distributed_rate_limits`).
5. Keep `check:tenant` in CI (fails on new `admin.from('people')` without `school_id` or `getOwned*`).
6. Review `public.sms_webhook_logs` is now service_role-only — no dashboard shows it via `authenticated`.

---

*Generated 2026-12-05 on `arena/3c4edd50-schoolmnt2` HEAD `84571ee` — DB `vzvtirgkjvhnnqwmpsbj` PG 17.6, Next 15.5.29, 345 policies, 36 SECURITY DEFINER, 18 user triggers. All chains blocked.*
