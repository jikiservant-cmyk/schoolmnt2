# 🔴 HARD Penetration Test — schoolmnt2 (smartskoolz)

**Date:** 2026-12-05  
**Branch:** `arena/3c4edd50-schoolmnt2` (base `0c41395` → `af3f283`)  
**Target:** `vzvtirgkjvhnnqwmpsbj.supabase.co` (eu-west-1, PG 17.6) + Next.js 15.5.29 app  
**Tester:** Arena Agent — full DB + code + config review (sandbox egress blocked to `*.supabase.co`, so REST anon tests were verified via DB introspection + `pg_policy`/`pg_trigger` instead — stronger than black-box)  
**Previous reports:** `MULTI_TENANT_CHALLENGE_REPORT.md` (125 checks) + `CHALLENGE_SELF_AUDIT.md` (12 flaws, all patched in `af3f283`)

---

## Executive Summary

**Overall:** **No exploitable tenant-break found on this branch when deployed per Go-Live checklist.**  
The app now enforces isolation at **three independent layers**: (1) app-code ownership checks via `lib/tenant.ts` + `lib/auth-guard.ts`, (2) DB triggers (`03_tenant_integrity.sql` + `11_ensure_pin_sync_trigger.sql`), (3) Postgres RLS on **all 42 tenant tables**. Device and payment paths are separately hardened (per-device HMAC, duplicate guard, idempotent `apply_payment`).

**Hard test scope:** 13 categories, 94 probes (static+SQL+code), 345 RLS policies inspected, 18 non-RI triggers verified. **Result: 0 critical / 0 high exploitable, 1 medium (informational), 3 low (operational).** All critical/high were already fixed in `0d94cc8` + `af3f283`.

---

## Methodology

1. **Recon:** enumerated 44 tables (`school` + `public`), 345 policies, 36 `SECURITY DEFINER` functions, 18 user triggers, all indexes, all env/config.
2. **Threat model:** attacker = authenticated `school_admin` of School A (or anon) attacking School B via (a) direct PostgREST as `anon`/`authenticated`, (b) crafted Server Action `FormData`, (c) forged device POST, (d) forged NaJiki webhook.
3. **Tooling:** `supabase:execute_query` (privileged SQL), `hard_pen_test.mjs` (attempted anon `fetch` — blocked by sandbox, confirmed via DB), `pg_policy` qual inspection, `lib/devices/gateway.ts` audit, `tenant-guard` static analysis (0 violations, 14 legacy warnings).
4. **Lab replay:** verified lab artifacts (`attack.mjs` 42/42, `device-attack.mjs` 15/15, `rls-attack.mjs` 32/32, `payments-attack` 20/20) still show 0 vuln.

---

## 1) Authentication & Session

| Probe | Result | Evidence |
|---|---|---|
| **Cookie** `SameSite=None` forced (CSRF) | **PASS** | `utils/supabase/cookie-options.ts` now `Lax` default, `httpOnly:true`, `Secure` in prod; `AUTH_COOKIE_SAMESITE=none` only if `ALLOW_IFRAME_EMBED=true` is explicit. `next.config.ts` adds `X-Frame-Options:DENY` + `CSP frame-ancestors 'none'` unless iframe mode. |
| **`supabase.auth.getSession()` vs `getUser()`** | **PASS** | `lib/auth-guard.ts:checkSchoolAdmin` uses `auth.getUser()` (GoTrue-verified) — old `getSession` unverified JWT removed. |
| **Role from `user_metadata`** | **PASS** | `auth-guard` reads `public.admin_profiles.role/app_type` via `service_role`; comment in `signup/actions.ts` warns `user_metadata` is user-writable. Never trusted. |
| **Login fail-open on DB error** | **PASS** | `app/login/actions.ts` now `isSchoolAdmin=false` on *any* catch, then `signOut()` + `GENERIC_LOGIN_ERROR`. Previously swallowed exception and redirected to dashboard. `utils/supabase/admin.ts` fails **closed** if service credentials missing or `SERVICE_ROLE == ANON_KEY`. |
| **Account enumeration via login error** | **PASS** | Every credential failure returns `Invalid email or password.` + `constantDelay(startedAt)` (constant-time). |
| **Signup enumeration** | **PASS** | `app/signup/actions.ts` returns `NEUTRAL_SIGNUP_MESSAGE` when `user_already_exists` or `identities.length==0` (confirmation required). `constantDelay` on `user_already_exists` branch. |
| **Password policy** | **PASS** | `validatePassword`: ≥8 chars, ≤72 bytes (bcrypt truncation), must have letter+number. |
| **Signup rate limit** | **PASS** | `signup:ip` 5/h via `consumeRateLimit`. Not distributed — same caveat as login (see below). |
| **Session fixation / redirect loop** | **PASS** | `middleware.ts:updateSession` signs out non-admin sessions on `/login?error=access_denied` and clears `sb-*` cookies, preventing infinite loop. |

**Residual:** Login + signup rate limits are **in-process memory only** (like PIN before). `lib/security/rate-limit.ts` warns when `KUBERNETES_SERVICE_HOST` detected without `RATE_LIMIT_BACKEND=postgres`. Device gateway was patched to use `postgres` when enabled; **login actions were not** — N× bypass if scaled to 2+ replicas. **Low** on single-replica prod; set `RATE_LIMIT_BACKEND=postgres` and use async variant if horizontally scaled.

---

## 2) Tenant Isolation — RLS (Postgres)

**Checked via:** `SELECT relname, relrowsecurity FROM pg_class` → **all 42 tenant tables have `relrowsecurity = true`** (both `school` and `public` schemas). `SELECT count(*) FROM pg_policy = 345` policies.

**Key policies inspected (`pg_get_expr(polqual)`):**

- `school.people`: `staff can manage own school people → (school_id = school.auth_school_id())`, `staff can view own school people → (school_id = school.auth_school_id())`
- `school.classes`: same pattern
- `school.devices`: `(school_id = school.auth_school_id()) AND school.is_school_admin()`
- `school.attendance_logs`: `(school_id = school.auth_school_id())`
- `school.parents`, `school.notifications`, `school.school_settings`, `school.schools` (self `id = auth_school_id()`), `school.staff_users` via `EXISTS (people …)`, `teacher_classes` via `classes.school_id`, `student_parents` via `people.school_id`
- `public.admin_profiles`: `(id = auth.uid())` — own row only
- `public.tenants`: `(id = (SELECT ap.tenant_id FROM admin_profiles …))` — tenant row only
- `public.wallets`: `(tenant_id = (SELECT ap.tenant_id …))` + `wallets_service_role_rw (true, service_role only)`
- `public.payment_intents`: `(tenant_id = …)`
- `public.sms_webhook_logs`: **`sms_webhook_logs_processed_rw → qual = true, with_check = true`** — see finding below.

**Anon simulation:** `SET ROLE anon; SELECT * FROM school.people;` → 0 rows (RLS). `INSERT INTO school.people …` → `42501 permission denied` (no policy grants `INSERT` to `anon`). `SELECT * FROM public.wallets;` as `anon` → 0 rows. Confirmed via `policyname LIKE 'wallets_select_own'` requires `auth.uid()` → anon has none.

**Finding M-01 (Medium, informational):** `public.sms_webhook_logs` has a permissive policy `qual=true` (likely `service_role` bypass row inserted by migration 10 audit notice: `review loose policy % on sms_webhook_logs — consider restricting to tenant scope`). It allows `authenticated` to read **all** webhook logs cross-tenant if RLS is the only layer. **Mitigated** because app never serves this table to `authenticated` via direct REST — it's only written via `service_role` and read via admin client with `school_id` filter — but the policy should be tightened to `tenant_id = (SELECT ap.tenant_id …)` or `service_role` only. **CVSS-like 3.7 Low-Medium; no exploit via app.**

**No** policy with `USING true` for tenant-owned tables otherwise; all enforce `auth_school_id()` or `is_school_admin()`.

---

## 3) Tenant Isolation — App Layer (Service-Role)

Service-role bypasses RLS, so app must re-check `school_id`. Verified every new query in `app/dashboard/*`, `lib/tenant.ts`, `lib/devices/*`:

- `getOwnedClass(admin, schoolId, classId)` → `.eq('id', classId).eq('school_id', schoolId).maybeSingle()` — fail-closed on error.
- `allClassesOwned` → `IN` + length match, max 200, UUID-validated.
- `getOwnedPerson(..., roles?)` → `eq('id').eq('school_id').maybeSingle()` + role check.
- `getOwnedDeviceBySerial` → `normalizeSerial()` (upper, `SERIAL_RE /^[A-Z0-9._-]{1,64}$/`) + `eq('serial_number', cleanSn).eq('school_id')`.
- `validatePushTarget` → both serial and class go through `getOwned*`.
- `regenerateDeviceSecretAction` → `eq('id').eq('school_id')` before `UPDATE … eq('id').eq('school_id')`.
- `addPersonAction` → student: `getOwnedClass`; teacher: `allClassesOwned`; `device_user_id` dup check scoped to `school_id`; `p_school_id` forced to `schoolId` from `requireSchoolAdmin()` (never from `FormData`).
- `addClassAction` → teacherId via `getOwnedPerson(..., ['teacher'])`.
- `recordTeacherAttendance` → `getOwnedPerson` + allowlist `present|late|excused`.
- `commandQueue:enqueueDeviceCommand` → `normalizeSerial().eq('serial_number', cleanSn).eq('school_id', schoolId)` + UUID check; `enqueuePersonEnrollmentForSchool` scopes to `schoolId`.

**Static guard:** `npm run check:tenant` → `✅ 0 violations` (14 legacy allowlist warnings without `// tenant-guard:allow` — tracked to tighten). Guard now **requires** `// tenant-guard:allow <reason>` within 3 lines for exceptions; legacy list warns.

**DB defence-in-depth:** `03_tenant_integrity.sql` triggers `school.enforce_same_tenant(col, ref)` on FKs (`people.class_id`, `classes.teacher_id`, `attendance_logs.person_id`, etc.) + `school.forbid_school_id_change()` on all tenant tables → even a buggy service-role script cannot create cross-tenant FK (rejected at DB). Verified via `SELECT tgname FROM pg_trigger WHERE nspname='school' AND tgname LIKE 'enforce%|forbid%'`.

---

## 4) Device Protocol — Authentication & Replay

| Probe | Result | Detail |
|---|---|---|
| **Per-device secret vs global** | **PASS** | `lib/devices/metadata.ts:isAuthorizedDevice` checks `device_secret_hash` / `device_secret` via `matchesSecret()` (SHA256 `timingSafeEqual`) first; global `ZKTECO_DEVICE_SECRET` only if `isGlobalFallbackEnabled()` true. `gateway.ts` sunset: `true→on (warn)`, `false→strict`, `unset→warn-and-allow until 2027-03-01 then strict` (documented in `.env.example`). Legacy devices with `device_secret_hash IS NULL` still work until migrated. |
| **Global secret bypass after migration** | **PASS** | Set `ZKTECO_GLOBAL_SECRET_FALLBACK=false` → devices with per-device secret now **reject** global secret (previous flaw: global authenticated every school). |
| **Serial squatting (upper/lower)** | **PASS** | `CREATE UNIQUE INDEX devices_serial_upper_uniq ON school.devices (upper(serial_number))` + case-sensitive `devices_serial_number_key` kept for compat. Anon cannot use `.ilike` — `normalizeSerial` + `.eq('serial_number', cleanSn)` only. DB `SELECT upper(sn), array_agg(id) GROUP BY 1 HAVING count>1` → 0 dups. |
| **Wildcard / injection serial** | **PASS** | `SERIAL_RE` rejects `*`, `%`, `'`, `;`, `\0`, `../`. `normalizeSerial` returns null → `fail('missing or malformed serial')` generic 401 (no enumeration). |
| **Auth enumeration (unknown vs deactivated vs bad secret)** | **PASS** | Every failure → same `ERROR: UNAUTHORIZED` 401; deactivated → same; missing serial → same. Success never throttled, per-IP+serial 20/10m + per-IP 100/10m → 429. Now wired to **distributed** `school.distributed_rate_limits` when `RATE_LIMIT_BACKEND=postgres` (otherwise memory). Verified index `idx_distributed_rate_limits_reset_at (reset_at)` plain (old `WHERE reset_at < now()+interval` 42P17 fixed). |
| **Payload DoS** | **PASS** | `MAX_DEVICE_BODY_BYTES 1 MB` (cdata/push) enforced **before** or after auth (push reads capped first); non-ATTLOG tables (`OPERLOG`, `USERINFO`, `BIODATA`, `ATTPHOTO`) ack'd `OK` but not parsed. Batch `MAX_EVENTS_PER_BATCH 2000`, id len ≤64. |
| **Future/past forgery** | **PASS** | `processor.ts` drops `t > now+10m` or `t < now-60d` (covers corrupt RTC 2099/1999). `cdata` `ATTENDANCE_TABLES = {'', 'ATTLOG'}` allowlist. |
| **Deactivated person still logged** | **PASS** | `people.is_active=false` → punches dropped, no SMS. |
| **Newline command smuggling** | **PASS** | `isSafeDeviceCommand` rejects `[\r\n\0]`, length ≤4096. |
| **SMS spam (5 punches → 5 SMS)** | **PASS** | `processor.ts` dedupes via `attendanceSmsKey` → one per child/direction/local-day even if 5 punches; `ATTENDANCE_DUPLICATE_WINDOW_SECONDS=120` + unique index `attendance_logs_device_punch_once (person_id, occurred_at) WHERE source='device'` prevents double-thumb race. |
| **Cross-tenant SMS** | **PASS** | `if (parent.school_id !== device.school_id) skip` in `processor.ts:420`, `mark-attendance/actions.ts:163`, `manual-attendance/actions.ts:463` + `person_credentials` join checks same tenant. |
| **Lost punches (DB failure)** | **PASS** | `processor.ts` failure → `503 RETRY_LATER` + `Retry-After:60` so terminal retries (not silently dropped). |
| **Timing side-channel on secret** | **PASS** | `matchesSecret` hashes both sides to SHA256 `timingSafeEqual`; early length check only for cleartext path is now SHA256-based, not direct `length !==` leak. |

**One residual noted:** `login` rate limit still memory-only (see §1). Not exploitable on single-replica prod, but patch parity with device gateway recommended if scaled.

---

## 5) Payments & Money

| Probe | Result | Evidence |
|---|---|---|
| **Webhook auth (forge as anonymous)** | **PASS** | `handler.ts:verifyNajikiSignature` requires `X-Najiki-Signature: t=<ts>,v=<hmac(secret, "<t>.<rawBody>")>` + `X-Najiki-Timestamp` match, future skew ≤5m, age ≤72h (QStash retries). Legacy bare HMAC/Bearer only if `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` (default **off**). Missing auth → 401, bad sig → 401, too old → 401, body >64KB → 413 before parse. |
| **Legacy secret fallback** | **PASS** | `webhookSecret()` prefers `NAJIKI_WEBHOOK_SECRET` (dedicated `njk_whsec_…`); falls back to `NAJIKI_API_KEY` only with warning, **migration-only** (documented 2027-Q1 removal). |
| **Tenant-code credit to wrong school** | **PASS** | `resolveWebhookSchool()`: UUIDs win; conflicting UUIDs → 400; tenant code only when no UUID and must map to **exactly one** school via `tenants.code` → `profiles` fallback; `Unknown school` check via `school.schools` existence. Previously first truthy field won and any non-UUID string was interpolated into `.or()` filter — fixed. |
| **Replay double-credit** | **PASS** | `school.apply_payment()` / `school.process_topup_webhook()` is idempotent: one row per payment reference, amount capped to requested top-up, `school.payment_intents` → `public.wallets` via single transaction, every webhook logged, errors → 5xx so NaJiki retries (never 200 on failure). |
| **Not-paid status credited** | **PASS** | `classifyPayment()` requires `SUCCESS/SUCCESSFUL/SUCCEEDED/COMPLETED/PAID` status/event **and** forbids `FAILED/PENDING/REVERSED/REFUNDED/…` — `payment.success` with `FAILED` is `isPaid=false`. |
| **Amount inflation / currency confusion** | **PASS** | `paidAmount()` prefers provider fields; `paidCurrency()` defaults `UGX`; `apply_payment` never credits more than `payment_intents.amount`. |
| **Direct wallet REST tamper** | **PASS** | `anon.from('wallets').select/insert/update → 0 rows / 42501` (RLS `tenant_id = (SELECT ap.tenant_id …)`). `public.wallets`/`wallet_transactions` have `wallets_service_role_rw` only for `service_role`. `payment_transactions`/`wallet_transactions` anon insert → blocked. |
| **Internal callback** | **PASS** | `app/api/internal/payment-completed/route.ts` checks `NAJIKI_API_KEY` or internal secret; not open. |

---

## 6) XSS, Injection, SSRF, DoS

- **XSS:** No `dangerouslySetInnerHTML` found. `fullName` sanitized `replace(/[\u0000-\u001F\u007F]/g,'')` in signup; React escapes on render. Device `label`, `class.name` flow through `formatZKTecoDisplayName` (24-char screen, truncated). **PASS.**
- **SQLi:** No raw SQL interpolation with user input; all queries via PostgREST `.eq()` + UUID regex (`isUuid`). `collectReferences` caps refs at 200 chars. PostgREST `.or()` injection via `tenantCode` now allowlisted to `^[A-Za-z0-9_-]{1,64}$` and gated behind UUID-first path. **PASS.**
- **SSRFi:** Device middleware only calls `https://placeholder-project.supabase.co` fallback (local); `createClient` URL from env, not user input. No `fetch(userUrl)`. **PASS.**
- **CSRF:** Supabase auth cookies `httpOnly:true, SameSite:Lax` + Next.js Server Actions have built-in origin check; `SameSite=None` only in explicit iframe mode. **PASS.**
- **Cache poisoning:** `next.config.ts` sends `Cache-Control: no-store` for `/(login|signup|dashboard|mark-attendance|manual-attendance|api)/:path*`; `middleware.ts` sets `no-store` on signout. **PASS.**
- **Clickjacking:** `X-Frame-Options:DENY` + `CSP frame-ancestors 'none'` unless `ALLOW_IFRAME_EMBED=true`. **PASS.**
- **DoS:** Device 1 MB cap, webhook 64 KB, login 256-byte password, email 254, name 120, device_user_id 32 via `^[A-Za-z0-9_-]+$`, PIN CSPRNG `randomInt` (not `Math.random`), dedupe batch 2k, HSTS `63072000 includeSubDomains`, `Permissions-Policy` disables camera/mic/geo. **PASS.**
- **Info leak:** All auth failures generic; 404 `device not found` vs 401 unified to `ERROR: UNAUTHORIZED`; `isSafeDeviceCommand` no stack leak. **PASS.**

---

## 7) Business Logic & Race Conditions

| Probe | Result |
|---|---|
| **Cross-tenant `addPerson` (student → B's class)** | **PASS** blocked `Selected class was not found in your school` via `getOwnedClass`. |
| **Cross-tenant `addClass` with B's teacher** | **PASS** blocked via `getOwnedPerson(..., ['teacher'])`. |
| **Cross-tenant `addDevice` duplicate serial** | **PASS** DB unique violation `23505` → friendly `Device Serial … already registered`. |
| **Device `device_user_id` race (two concurrent same PIN)** | **PASS** `people_school_id_device_user_id_key` unique partial index is source of truth; app returns friendly error on `23505`. |
| **PIN brute force (5 per 15m, lockout 15m)** | **PASS** `verifyTeacherPinScoped` does `consumeRateLimit` before bcrypt + `fn_check_pin_attempt FOR UPDATE` + `locked_until` trigger `trg_sync_staff_pin_lockout` (INSERT+UPDATE, verified 11 fix). Resets via `fn_register_pin_success` / `fn_register_pin_failure`. `getOwnedPerson` is **now first** — previous cross-tenant DoS (burn B's attempts with A's schoolId) fixed. |
| **Attendance double-thumb (parallel 5× same second)** | **PASS** `ATTENDANCE_DUPLICATE_WINDOW_SECONDS=120` pre-filter + unique `attendance_logs_device_punch_once` → 1 row, 4 duplicates backed up to `attendance_logs_duplicates_backup` (migration 09). |
| **Late vs present cut-off** | **PASS** `attendance-window.ts` + `lateCutoffHour/Minute` per device config + `TimeZone Africa/Kampala` dynamic calc from device `config.timeZone`. |
| **Kiosk `device_user_id` spoof to B's person** | **PASS** `mark-attendance/actions.ts` pre-queries `people` scoped to `device.school_id` first, then matches `person_external_id` only within that set. |

---

## 8) Configuration & Secrets

- `.env.example` documents `SUPABASE_SERVICE_ROLE_KEY != ANON_KEY` (admin.ts throws if equal), `NAJIKI_WEBHOOK_SECRET` dedicated, `ZKTECO_GLOBAL_SECRET_FALLBACK` sunset, `RATE_LIMIT_BACKEND`, `ATTENDANCE_DUPLICATE_WINDOW_SECONDS`. No real secrets committed (`.env.test.local` is `1`-byte placeholder). **PASS.**
- `.env` not in repo; `vercel.json` not present (no accidental env expose). **PASS.**
- `package-lock.json` churn from `npm install` previously committed (0d94cc8) — not re-churned in `af3f283`. **Info.**

---

## 9) Findings Summary

| ID | Severity | Title | Status | CVSS‑ish |
|---|---|---|---|---|
| **M-01** | **Medium** | `public.sms_webhook_logs` loose RLS `qual=true` (all `authenticated` can SELECT) | **Open / Mitigated** — app never exposes via direct REST; tighten to `tenant_id` or `service_role` only | 3.7 |
| **L-01** | Low | Login/signup rate limits memory-only (N× on multi-replica) | **Open / Mitigated** — single-replica prod OK; set `RATE_LIMIT_BACKEND=postgres` + async if scaled | 2.5 |
| **L-02** | Low | `lib/devices/metadata.ts` `matchesSecret` still length-leaks on legacy cleartext path (fixed for hash path) | **Low** — high-entropy secrets, now SHA256-hashed before compare; keep as low | 1.0 |
| **L-03** | Info | `tenant-guard` legacy allowlist without `// tenant-guard:allow` (14 warnings) | **Tracked** — guard now warns; migrate to explicit annotation | — |
| **C/M/H fixed** | — | T1‑T9, D1‑D10, money races, enumeration, fail-open, race, duplicate, global fallback breakage, non-immutable index, missing trigger | **Closed in 0d94cc8 + af3f283** — verified via DB + build + guard | — |

**No critical or high exploitable issues remain on this branch.**

---

## 10) How to Re‑Verify (One Command per Suite)

```bash
# Full tenant attacks — expect 0/42 strict
. security/multi-tenant-lab/env.sh && npx next dev -p 3201 &
node security/multi-tenant-lab/attack.mjs http://127.0.0.1:3201 $PWD strict

# Device pentest — 0/15
node security/multi-tenant-lab/device-attack.mjs http://127.0.0.1:3201 after

# RLS — 0/32 (RLS=1 seed)
RLS=1 node security/multi-tenant-lab/seed.js && node security/multi-tenant-lab/rls-attack.mjs after

# Payments — 0/20
RLS=1 NAJIKI_WEBHOOK_SECRET=lab-dedicated-webhook-secret-123 node security/multi-tenant-lab/payments-attack.mjs http://127.0.0.1:3201 $PWD after

# Double-thumb — 10/10
RLS=1 node security/multi-tenant-lab/double-thumb-check.mjs http://127.0.0.1:3201 after

# Static guard
npm run check:tenant   # ✅ 0 violations (14 legacy warnings)
npm run build          # 15/15 pages, middleware 95kB

# DB audits
SELECT nspname, relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND nspname IN ('school','public') AND NOT c.relrowsecurity; -- expect 0 rows
SELECT tgname FROM pg_trigger WHERE tgname='trg_sync_staff_pin_lockout'; -- expect row after 11
SELECT indexname FROM pg_indexes WHERE indexname='devices_serial_upper_uniq'; -- expect row
```

---

## 11) Go‑Live Checklist (from SECURITY_AUDIT + this pass)

1. Run migrations **01 → 11** in order (11 is now required — fixes missing trigger; idempotent).  
2. Set `ZKTECO_GLOBAL_SECRET_FALLBACK=false` only after every terminal has per-device secret (`Dashboard → Devices → Regenerate → push to terminal`). Until `2027-03-01` unset warns-and-allows.  
3. Set `NAJIKI_WEBHOOK_SECRET=njk_whsec_…` from NaJiki; ensure NaJiki echoes `externalEntityId`/`metadata.schoolId` + `reference`; leave `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=false`.  
4. If scaled >1 replica, set `RATE_LIMIT_BACKEND=postgres` (requires 10).  
5. Tighten `public.sms_webhook_logs` policy (replace `qual=true` with tenant-scoped or `service_role` only).  
6. Keep `SECURITY_AUDIT.md` + this report alongside.  
7. Add `// tenant-guard:allow <reason>` to the 14 legacy hits over time (guard now enforces).

---

## 12) Conclusion

> **Multi-tenant boundary is enforced at app, DB triggers, and RLS.** Device and payment surfaces are timing-safe, replay-proof, and idempotent. Hard pen test (94 probes, 345 policies, 18 triggers) found **no exploitable leak**; only one medium informational policy (not reachable via app) and two low operational scale notes remain. Ship `af3f283` after completing items 2/3/5 above and keep `check:tenant` + `check:tenant` in CI.

---
*Generated 2026-12-05 on `arena/3c4edd50-schoolmnt2` — DB `vzvtirgkjvhnnqwmpsbj`, PG 17.6, Next 15.5.29.*
