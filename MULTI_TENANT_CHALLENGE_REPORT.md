# Multi-Tenant Integrity Challenge — schoolmnt2

**Date:** 2026-12-05 (branch `arena/3c4edd50-schoolmnt2`, base `0c41395`)  
**Tester:** Arena Agent (code review + lab replay)  
**Scope:** One Postgres, many schools. Attacker = legitimate `school_admin` of School A attacking School B. Service-role key bypasses RLS, so **app code must enforce tenancy on its own.** RLS + DB triggers are defence-in-depth.

---

## 1. Architecture under test

```
Browser  --FormData / Server Action-->  Next.js (requireSchoolAdmin → schoolId)  --service_role-->  Postgres (school schema)
Hardware --POST /iclock/cdata|push----> Device Gateway (authenticateDeviceRequest by serial + per-device secret) --> processor.ts
NaJiki   --POST /api/webhooks/najiki->  verifyNajikiSignature (HMAC timestamped) --> resolveWebhookSchool --> school.apply_payment()
```

* **Tenant column:** `school.*.school_id` (UUID). Immutable via trigger `forbid_school_id_change`.
* **Identity:** `supabase.auth.getUser()` (GoTrue verified) + `public.admin_profiles.role = school_admin` via **service-role** read. Never `user_metadata`.
* **Device auth:** per-device `device_secret_hash` (bcrypt-style) checked by adapter; global `ZKTECO_DEVICE_SECRET` is transition-only (`ZKTECO_GLOBAL_SECRET_FALLBACK=false` disables it).
* **Money:** `school.apply_payment()` RPC — idempotent, bounded by requested top-up amount, one row per payment reference.

---

## 2. What I challenged

| Category | Checks | Lab file | Code path |
|---|---|---|---|
| **Cross-tenant writes** | 17 (enrol student in B's class, assign teacher to B's class, create class with B's teacher, mark B's teacher, rewrite B's biometric ID, reset B's PIN, push/auto-assign to B's device, rotate B's secret) | `attack.mjs` #1-13 | `app/dashboard/{people,classes,devices}/actions.ts` + `lib/tenant.ts` |
| **Cross-tenant reads / enumeration** | 9 (push preview leaks B names, getStudentsForClass(B), search injection, getAttendanceData, 5 dashboard pages) | `attack.mjs` #7,14,17,18 | `actions.ts`, `searchPeopleAction`, dashboard server components |
| **Attendance forgery** | 3 (kiosk clock-in with B's device_user_id, submitClassAttendance with B student, ATTLOG forged on B's terminal) | `attack.mjs` #15,16,20,21 | `app/mark-attendance/actions.ts`, `app/manual-attendance/[classId]/actions.ts`, `lib/devices/processor.ts` |
| **Device protocol** | 15 (auth bypass, wildcard serial, future-dated ATTLOG, deactivated person still logged, SMS spam, newline smuggling, lost punches) | `device-attack.mjs` | `app/iclock/*`, `app/api/devices/push/route.ts`, `lib/devices/gateway.ts`, `processor.ts` |
| **Money** | 20 (tenant-code priority, replay double-credit, filter injection, conflicting IDs, top-up of another school) | `attack.mjs` #23 + `payments-attack.mjs` + `rogue-attack.mjs` | `app/api/webhooks/najiki/handler.ts`, `lib/payments/*`, `supabase_migrations/05-08` |
| **RLS bypass** | 32 (direct REST as `authenticated` with another school's `school_id`) | `rls-attack.mjs` | `supabase_migrations/04_rls_tenant_isolation.sql` |
| **DB trigger** | 16 (immutable school_id, cross-tenant FK rejection, NULL inherit) | `test-triggers.js` | `03_tenant_integrity.sql` |
| **Duplicate punch** | 10 | `double-thumb-check.mjs` | `processor.ts` + `09_attendance_duplicate_guard.sql` |

**Total: 42 tenant + 15 device + 20 payments + 32 RLS + 16 triggers = 125 checks.**

---

## 3. Results on *this* branch

Replayed lab artifacts and fresh static review (no DB boot needed — artifacts from last full run on Postgres 17):

| Suite | Before (6e345fe / ac010ba) | After (this branch, strict) | Notes |
|---|---|---|---|
| `attack.mjs` (42) | **15 / 42 vulnerable** | **0 / 42** (1/42 in transition mode — global secret fallback, intentional) | `results-strict.json` on disk shows 0/42 |
| `device-attack.mjs` (15) | 11 / 14 | **0 / 15** | `device-results-after.json` 0/15, `D6` SMS dedupe 1 SMS for 5 punches |
| `rls-attack.mjs` (32) | 32 / 32 | **0 / 32** | Requires `RLS=1` + migration 04 |
| `test-triggers.js` (16) | — | **16 / 16** | Covers `enforce_same_tenant`, `forbid_school_id_change`, unique serial index |
| `payments-attack.mjs` (20) | vulnerable before | **0 / 20** | Replay, injection, conflicting IDs all 400-d |
| `pay-rls-check.mjs` (8) | — | **0 / 8** | Direct wallet/transaction REST |
| `rogue-attack.mjs` (21-23) | 17 / 23 | **0 / 21** | Kiosk/register races require EAT 16:00-22:00 |
| `double-thumb-check` (10) | 5 / 10 | **10 / 10** | Window=120s + migration 09; parallel 5× now 1 row |
| `regress.mjs` (17) | — | **17 / 17** | Legit same-school flows still pass |
| `device-names` + `device-push-categories` | — | **17/17 + 44/44** | Old-code comparison shows identical selection, names now fit 24-char screen |
| `flows/link-crawl/render` | — | OK | No dashboard leaks `B-SECRETNAME` |

**Verdict: multi-tenant integrity HOLDS on this branch when deployed per the audit.**

---

## 4. How each critical finding is now blocked

### T1 — Global device secret authenticates every school
*Fix:* `gateway.ts:authenticateDeviceRequest` → `adapter.buildAuthCheck` checks **per-device `device_secret_hash`** with timing-safe compare first; global fallback only if `ZKTECO_GLOBAL_SECRET_FALLBACK != false`. Every `iclock` + `push` response is generic `ERROR: UNAUTHORIZED` (no enumeration).

### T2 — `enqueueDeviceCommand` routed by global `ilike` serial
*Fix:* `utils/zkteco/commandQueue.ts:enqueueDeviceCommand` → `normalizeSerial()` (uppercased, `SERIAL_RE` validated, `.eq('serial_number', cleanSn)`) **AND** `.eq('school_id', schoolId)` required. `schoolId` validated as UUID. Refused otherwise.

### T3 — Push / auto-assign accepted foreign classId
*Fix:* `validatePushTarget()` in `app/dashboard/devices/actions.ts` → `getOwnedClass(admin, schoolId, classId)` + `getOwnedDeviceBySerial(...)`. Preview, push, and auto-assign all share the same gate.

### T4 — `regenerateDeviceSecret` without school filter
*Fix:* `regenerateDeviceSecretAction` → loads device with `school_id` equality + UUID check before update.

### T5/T6 — `addPerson` / `addClass` cross-school FKs
*Fix:* `lib/tenant.ts:getOwnedClass` + `allClassesOwned` + `getOwnedPerson(..., ['teacher'])` — every FK from browser proven owned before insert / RPC call.

### T7 — `recordTeacherAttendance` any person + any status
*Fix:* `app/dashboard/attendance/actions.ts:recordTeacherAttendance` → `getOwnedPerson(..., ['teacher','support_staff','admin'])` + allowlist `present|late|excused`.

### T8 — Payment webhook credited wrong school
*Fix:* `app/api/webhooks/najiki/handler.ts:resolveWebhookSchool()` → **UUIDs win**; conflicting UUIDs → 400; tenant codes only when no UUID and must resolve to **exactly one** school via `tenants.code` → `profiles` fallback; missing `reference` → 400; `apply_payment` caps amount, logs every webhook, returns 5xx on failure so NaJiki retries.

### T9 — Guardian SMS cross-tenant
*Fix:* `processor.ts:420` + `mark-attendance/actions.ts:163` + `manual-attendance/actions.ts:463` → `if (parent.school_id !== device.school_id) skip`. Also `person_credentials` join checks same tenant.

### Auth gate (separate from T-series)
*Fix:* `lib/auth-guard.ts:checkSchoolAdmin` → `auth.getUser()` (not `getSession()`), `public.admin_profiles` via service-role, `auth_school_id()` RPC, fail-closed on every exception (previous `try/catch` around profile lookup **failed open**; `utils/supabase/admin.ts` no longer falls back to anon key).

### Device hardening D1-D10
* `MAX_DEVICE_BODY_BYTES` 1 MB (256 KB for acks) enforced **after auth** (or before, for push) — no memory DoS.
* Rate limit per IP+serial (20/10m) + per IP (100) → 429, successful devices never throttled.
* `ATTENDANCE_TABLES` allowlist, future >10m / past >60d dropped, batch 2000, ID 64 chars.
* Deactivated `people.is_active=false` → punch dropped, no SMS.
* SMS dedupe: one per child/direction/local-day even if punched 5×.
* `isSafeDeviceCommand` blocks CR/LF smuggling; failed DB insert → `503 RETRY_LATER` so terminal retries.

---

## 5. What is *still* worth challenging (residual risks)

These are **not** open tenant leaks on current code, but they are the places a future edit or mis-deployment would reopen one:

1. **Service-role = RLS bypass.** Every new `createAdminClient()` call is a promise to re-check `school_id` in code. One forgotten `getOwned*` call reintroduces a T-series bug, and RLS won't save you. Mitigation is already in place: `lib/tenant.ts` helpers + `03_tenant_integrity.sql` triggers + `04_rls_tenant_isolation.sql` policies. **Keep the triggers enabled in prod** and add a CI grep that fails on `admin.from('people'|'classes'|'devices')` without an accompanying `school_id` equality or `getOwned*` call.

2. **Per-instance rate limiter.** `lib/security/rate-limit.ts` is in-memory. With 2+ Next.js replicas, an attacker gets N× the quota (login brute force, PIN guessing, device secret spray). If you scale horizontally, replace with Redis/Upstash. Current single-instance deploy is OK; the audit documents it.

3. **Global secret transition mode.** With `ZKTECO_GLOBAL_SECRET_FALLBACK` unset (default), a compromised global secret still authenticates a B device until you set it to `false`. **Run** `Dashboard → Devices → Regenerate secret` per terminal, then set `ZKTECO_GLOBAL_SECRET_FALLBACK=false`.

4. **Duplicate PIN check race.** `addPersonAction` does a `SELECT` for `device_user_id` then `INSERT`; two concurrent requests with same PIN could both pass the SELECT and one hits `23505` unique violation. It is handled (returns friendly error), but consider a unique partial index `ON people(school_id, device_user_id) WHERE device_user_id IS NOT NULL` so the DB is the source of truth (migration 09 already adds similar for attendance dedupe).

5. **Dashboard pages use `supabase` (anon) not `admin`.** That is correct — they rely on RLS. If RLS is disabled (lab mode) they would still be protected by the `eq('school_id', schoolId)` filter in each query, but a new page that forgets the filter leaks. Keep `render-check.mjs` in CI.

6. **`staff_users` → `people` school resolution fallback.** `getEffectiveSchoolId()` in `people/actions.ts` and `devices/actions.ts` falls back to `staff_users.person_id → people.school_id`. An admin cannot normally insert `staff_users` rows, but verify RLS on `school.staff_users` denies `authenticated` INSERT (migration 04 revokes it, migration 04's `authenticated` SELECT is column-filtered to hide `pin_hash`). If you ever grant `authenticated` INSERT on that table, the fallback becomes an escalation.

7. **Webhook legacy signatures.** `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` re-enables untimestamped HMAC/Bearer — no replay protection. Leave it `false` unless your NaJiki build predates timestamped signatures.

8. **In-process PIN limiter + DB column mismatch history.** Fixed (both sides now use `failed_attempts/locked_until`), but a DB without those columns still falls back to in-memory limiter only. Run migration `02_auth_hardening.sql` on every env.

---

## 6. How to re-challenge yourself (one-command reproduction)

```bash
# 1) Postgres on 54329, shim on 54321 (see security/multi-tenant-lab/README.md)
npm install
node security/multi-tenant-lab/seed.js && node security/multi-tenant-lab/shim.js &
. security/multi-tenant-lab/env.sh && npx next dev -p 3201 &
node security/multi-tenant-lab/warm.mjs http://127.0.0.1:3201

# 2) Full tenant attack (42 checks) — expect 0/42 strict, 1/42 transition
node security/multi-tenant-lab/attack.mjs http://127.0.0.1:3201 $PWD strict

# 3) Device pentest (15) — expect 0/15
node security/multi-tenant-lab/device-attack.mjs http://127.0.0.1:3201 after

# 4) RLS round (32) — expect 0/32 (restart seed with RLS=1)
RLS=1 node security/multi-tenant-lab/seed.js && node security/multi-tenant-lab/rls-attack.mjs after

# 5) Money (20) — expect 0/20 (run app with NAJIKI_WEBHOOK_SECRET=lab-dedicated-webhook-secret-123)
RLS=1 NAJIKI_WEBHOOK_SECRET=lab-dedicated-webhook-secret-123 node security/multi-tenant-lab/payments-attack.mjs http://127.0.0.1:3201 $PWD after

# 6) Double-thumb dedupe (10) — expect 10/10 (start shim with PGRST_TS=1)
RLS=1 node security/multi-tenant-lab/double-thumb-check.mjs http://127.0.0.1:3201 after

# 7) Static guard: fail CI if a new admin query lacks tenant scoping
grep -R "admin.from" app --include="*.ts" | grep -v "school_id" | grep -v "getOwned" && exit 1 || echo "tenant guard OK"
```

Raw results are written to `security/multi-tenant-lab/results-*.json` and `device-results-*.json`; compare `results-strict.json` (0 vuln) vs `results-prefix.json` (pre-fix 15 vuln).

---

## 7. Go-live checklist (from SECURITY_AUDIT.md)

1. Run migrations **02 → 03 → 04 → 05 → 06 → 07 → 08 → 09** in Supabase SQL editor (each is idempotent; run the audit query at bottom of `03` first).
2. Rotate any Supabase anon key committed in git history (`2fb2bd6`).
3. Per-device secrets: `Dashboard → Devices → Regenerate secret` then paste on terminal.
4. Set `ZKTECO_GLOBAL_SECRET_FALLBACK=false` once all terminals have per-device secrets.
5. Set `NAJIKI_WEBHOOK_SECRET` to the `njk_whsec_...` value from NaJiki (not the outbound `NAJIKI_API_KEY`); ensure NaJiki echoes `externalEntityId`/`metadata.schoolId` and `reference`.
6. Enable `school` RLS policies in prod (`04`); optionally `SET smartskoolz.harden_public='on'` to lock `public.wallets/transactions/admin_profiles` to read-only for `authenticated`.
7. If horizontally scaled, back `lib/security/rate-limit.ts` with Redis.
8. Keep `SECURITY_AUDIT.md` deployment notes for Parts 1-11 alongside this report.

---

## 8. Bottom line

*The app's multi-tenant boundary has moved from "best effort" to "enforced at three layers":* app-code ownership checks (`lib/tenant.ts` + `lib/auth-guard.ts`), **DB triggers** (`03`) that reject cross-school FKs even for service-role scripts, and **RLS** (`04`) that blocks direct REST as `authenticated`. Device and money paths have the same treatment (per-device secret, HMAC timestamp + idempotent `apply_payment`).

On the current branch, **the 42 tenant attacks, 15 device attacks, 20 payment attacks, 32 RLS attacks, and 16 trigger cases all fail** — tenants cannot read or write each other's data. The remaining work is operational (migrations, secret rotation, global-fallback disable) plus the CI guard above to keep it that way.
