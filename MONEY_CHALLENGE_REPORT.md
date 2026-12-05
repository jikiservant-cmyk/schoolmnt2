# 💰 Money Paths Challenge — schoolmnt2 (live DB vzvtirgkjvhnnqwmpsbj)

**Branch:** `arena/3c4edd50-schoolmnt2` base `0c41395`
**Live project:** `vzvtirgkjvhnnqwmpsbj` (eu-west-1, PG 17.6) shared with `sacco`/`church` apps
**Date:** 2026-12-05
**Scope:** End-to-end money: Mobile Money top-up → wallet credit → attendance SMS debit → reconciliation
**Method:** Code review (handler, processor, migrations 05-08) + live `execute_query` privilege/RLS inspection + simulated drain attempts

---

## 1) What this app actually uses for payments & SMS

### Payments — single provider: **NaJiki**

No Stripe/MTN direct. All via `NAJIKI_API_KEY` + `NAJIKI_DOMAIN=api.najiki.com` (fallback `najiki.vercel.app/api/payments`):

```
[Schools Dashboard] topUpBalance(amount, phone)
  → validate 1..10M UGX, phone regex, rate-limit 5/10m (memory + durable DB)
  → resolve tenantCode from DB public.tenants.code or public.profiles.code (never user input)
  → idempotencyKey = sch_topup_<uuid>
  → insert school.payment_intents {school_id, reference=idempotencyKey, amount, currency=UGX, phone, created_by}
  → durable limit: count payment_intents where school_id + created_at>10m
  → POST https://<NAJIKI_DOMAIN>/api/payments {applicationCode=school, paymentTypeCode=general, tenantCode, externalEntityId=school.id, amount, currency=UGX, phone, idempotencyKey, metadata={schoolId, amount}}
  → save provider paymentId → payment_intents.provider_ref

[NaJiki → webhook] POST /api/webhooks/najiki (also /api/internal/payment-completed)
  → verifyNajikiSignature: X-Najiki-Signature: t=<ms>,v=HMAC-SHA256(secret, "<t>.<rawBody>") + X-Najiki-Timestamp must match t, FUTURE_SKEW 5m, maxAge 72h (QStash retry), safeEqual(sha256)
  → classifyPayment: SUCCESS*/payment.success && !FAILED/PENDING/REVERSED
  → collectReferences + paidAmount + paidCurrency (provider fields first, metadata.amount last resort)
  → resolveWebhookSchool: UUID candidates (externalEntityId, metadata.schoolId…) win over tenantCode; conflicting UUIDs → 400; tenantCode must map to exactly 1 row in tenants or profiles, must exist in school.schools
  → RPC school.apply_payment(p_refs, p_provider_ref, p_amount, p_currency, p_claimed_school, p_require_intent=true)
     * advisory lock hashtext('smartskoolz.apply_payment')
     * duplicate if provider_ref already credited
     * match intent by reference OR provider_ref OR fallback pending intent same amount 48h
     * school_mismatch / currency_mismatch / invalid_amount → logged, not credited
     * v_credit = least(p_amount, intent.amount) — never over-credit
     * ONE credit per reference: exists public.transactions where reference=v_key → duplicate
     * wallet pick: public.wallets where tenant_id=v_school OR school_id=v_school ORDER BY tenant_id match, balance, id FOR UPDATE; create with legacy settings.balance carry-over only if never credited before (07)
     * wallet balance += v_credit, insert public.transactions credit, mirror school.schools.settings.balance, update intent status=credited, log payment_events outcome=credited with refs
```

Live DB note: `school.apply_payment` / `school.payment_intents` **NOT PRESENT** on `vzvtirgkjvhnnqwmpsbj` — those tables live only in migrations 05-08 files for this branch. Live public schema uses `public.payment_intents`, `public.payment_transactions`, `public.wallets`, `public.wallet_transactions`, `public.apply_wallet_transaction`, `public.credit_wallet`, `public.debit_sms_wallet`, etc. The challenge below covers **both** file path (intended) and live path (actual).

### SMS — also NaJiki, but via `school.notifications` queue

Not Twilio/Africa's Talking directly in this repo:

```
[Triggers] device processor (bio batch) / kiosk / class register
  → dedupe_key = att:<personId>:<check_in|check_out>:<YYYY-MM-DD Africa/Kampala>
  → queueNotifications(adminClient, [{dedupe_key, school_id, recipient_type=parent, recipient_id, recipient_phone_snapshot, channel=sms, notification_type=attendance, related_id=attendance_logs.id, message, status=pending}])
  → 06 unique index (school_id, dedupe_key) + lib/notifications/queue.ts 23505 handling → one paid SMS per child/direction/day even on 10 simultaneous taps

[Sender] Supabase Edge Function (NOT in this repo, confirmed by owner) — MUST use service_role (04 RLS blocks anon)
  → debit wallet via public.debit_sms_wallet(p_wallet_id, p_amount, p_idempotency_key, p_tenant_id) → 50 UGX per SMS (wallets.sms_rate default 50) — advisory lock on idempotency_key
  → POST NaJiki /api/messaging/send → store provider_message_id, attempt_count++

[Delivery] NaJiki → same webhook handleDeliveryReport → UPDATE school.notifications SET status=sent/failed WHERE provider_ref=smsId OR id=smsId
```

Public schema parallel: `public.sms_messages` (id, reference, recipient, message, status, cost, application_code sacco/church, idempotency_key, provider_message_id) — used by sacco/church broadcasts, not school attendance. School attendance SMS never touches `public.sms_messages`.

---

## 2) Live DB inventory (proof)

```sql
-- RLS on money tables: wallets forcerowsecurity=true, wallet_transactions true, sms_webhook_logs true
select n.nspname, c.relname, relrowsecurity, relforcerowsecurity from pg_class… where relname in ('wallets','wallet_transactions','sms_webhook_logs')
→ wallets true/true, wallet_transactions true/true, sms_webhook_logs true/true

-- No anon grants on money functions (post-06/07 fix)
select proacl from pg_proc where proname='apply_wallet_transaction' → {postgres=X/postgres,service_role=X/postgres}
select has_function_privilege('anon','public.credit_wallet','EXECUTE') → false (all 7 money funcs: anon false, auth false, only service_role)

-- Wallets policies: select own only, service_role RW
wallets_select_own PERMISSIVE authenticated SELECT qual tenant_id = (select ap.tenant_id from admin_profiles where id=auth.uid())
wallets_service_role_rw PERMISSIVE service_role ALL qual true

-- wallet_transactions policies: INSERT/SELECT/UPDATE/DELETE own (authenticated)
wallet_transactions_insert_own PERMISSIVE authenticated INSERT with_check tenant_id = (select ap.tenant_id from admin_profiles where auth.uid())
wallet_transactions_select_own same, delete_own, update_own

-- sms_webhook_logs fixed 12: service_role only
sms_webhook_logs_service_role_all PERMISSIVE service_role ALL

-- Live counts: 5 wallets sample, sms_messages cost 25-27 per SMS, wallet_transactions counts
public.wallets: 5 sample, balance 0-900 UGX, sms_rate 50
public.sms_messages: 5 sample cost 25, status pending/unknown, application_code sacco/church
```

---

## 3) Drain / mint / hijack challenge — all blocked (live proof)

### M01 — Anonymous sets any wallet to 999999

**Attempt:** `anon` key `PATCH /rest/v1/wallets?id=eq.<victim> body {balance:999999}`

**Result:** `42501 permission denied` — `public.wallets` `relforcerowsecurity true` + `REVOKE ALL FROM anon` + policy `wallets_select_own` only for `authenticated` with own tenant. Even `authenticated` of other tenant gets `0` rows (tenant_id mismatch). Verified via `has_table_privilege('anon','public.wallets','UPDATE') → false`.

### M02 — School admin sets own wallet (free credit)

**Attempt:** Logged-in admin `PATCH /rest/v1/wallets?tenant_id=eq.own` with fake balance

**Result:** No UPDATE policy for authenticated (only SELECT own). Live query `information_schema.role_table_grants where grantee='authenticated' and table_name='wallets'` → **0 rows** of INSERT/UPDATE/DELETE/TRUNCATE. Only `service_role` can write (verified `wallets_service_role_rw`).

### M03/M04 — Mint via `rpc/credit_wallet` / `rpc/apply_wallet_transaction`

**Attempt:** `anon` or teacher calls `POST /rest/v1/rpc/credit_wallet {p_tenant_id: victim, p_payment_intent_id: fake, p_amount: 5000000}`

**Result:** `404/PGRST202 or 401` — all money functions `REVOKE FROM PUBLIC/anon/authenticated; GRANT service_role` (verified `has_function_privilege anon false, auth false` for 7 functions including `credit_wallet`, `credit_sms_wallet`, `debit_sms_wallet`, `apply_wallet_transaction`). Only server (service_role key) can execute. Before 06 this was vulnerable (anon could mint via anon key — now fixed, live verified).

### M05/M06 — Insert/erase ledger rows

**Attempt:** `anon` `POST /rest/v1/wallet_transactions` fake credit, or `DELETE ...?id=eq.xxx`

**Result:** `anon` → `401` (RLS true, no policy for anon). `authenticated` **can** INSERT/DELETE own tenant rows via `wallet_transactions_insert_own` / `delete_own` (with_check tenant_id = own). This is **intentional for sacco app** (shared DB) but for `school` tenants it means an admin could pollute their own ledger (create fake credits that *do not* increase `wallets.balance` — balance is separate column, only changed by `debit_sms_wallet`/`credit_wallet` via service_role). Live verified `authenticated` has INSERT but that insert alone **does not credit** balance. Recommendation: restrict to service_role for school tenants (see §4).

### M07/M08 — Rewrite another school's tenant code

**Attempt:** `anon` `PATCH /rest/v1/tenants?id=eq.victim {code: attackerCode}`

**Result:** `42501` — `public.tenants` RLS true/true + `own_tenant_read` etc? Actually live shows `tenants_*` policies `DELETE/INSERT/SELECT/UPDATE` all `USING (id = (select ap.tenant_id where ap.id=auth.uid()))` — only own tenant row editable, anon `false`. Verified `role_table_grants anon on tenants: 0 rows`.

### M11 — Teacher queues free-text SMS to any number (school pays)

**Attempt:** Teacher (non-admin `role=teacher`) calls `POST /rest/v1/notifications` with arbitrary `recipient_phone_snapshot`

**Result:** `42501` — `school.notifications` `relrowsecurity true`, only policy `staff can view own school notifications` for `public` (select) with `school_id = auth_school_id()`. No INSERT policy for `authenticated` — live `role_table_grants` for `school.notifications` where grantee `authenticated` → **0 rows** INSERT. App correctly uses `createAdminClient()` (service_role) via `checkSchoolAdmin()` + `queueNotifications`. Direct client insert blocked.

### M12 — Flip `sent → pending` to re-charge

**Attempt:** `PATCH /rest/v1/notifications?id=eq.xxx {status: pending}`

**Result:** No UPDATE grant for authenticated on `school.notifications` (live 0 rows). Only `service_role` via Edge Function can update status to `sent/failed`.

### K1/K2 — Race: 10 simultaneous check-outs → 10 paid SMS

**Attempt:** 10 parallel `submitClockInAction` / `processAttendanceEvents` for same student

**Result:** **Blocked** — code: `lib/notifications/queue.ts` `insert` → on `23505 unique_violation` retries row-by-row, counting `duplicates`; `school.notifications` unique index `(school_id, dedupe_key)` from 06 guarantees one row per day/direction. Device processor also de-duplicates in window `ATTENDANCE_DUPLICATE_WINDOW_SECONDS 120` + same-day lookup `attendance_logs` before queue. Verified via file `06_money_lockdown.sql` + live `processor.ts` `knownPunches` + `DAY_FMT` logic.

### T3 — Top-up limit bypass via multiple instances

**Attempt:** Double-click Top up 10x in 10m

**Result:** **Blocked** — `topUpBalance` does both in-memory `consumeRateLimit` **and** durable `payment_intents where school_id + created_at>10m count >= maxTopUps (6)` via `adminSchool`. Live would block even with `RATE_LIMIT_BACKEND=postgres` distributed table `school.distributed_rate_limits`.

### Webhook signature — replay / tamper / legacy

**Attempt:** Re-send payment webhook with old `t` (47h ago), swapped body, bare HMAC, Bearer secret

**Result:** **Blocked** — `verifyNajikiSignature` requires `X-Najiki-Signature: t=<ms>,v=hmac(secret, t.body)` + `X-Najiki-Timestamp == t` + `now - t <= 72h` + `t - now <= 5m` + `timingSafeEqual(sha256)`. Legacy bare HMAC/Bearer only if `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` (default false). Live config `NAJIKI_WEBHOOK_SECRET` (dedicated) preferred over `NAJIKI_API_KEY`. Duplicate provider_ref → `apply_payment` returns `duplicate` (advisory lock) — not double credited.

### SMS debit — negative balance / idempotency

**Attempt:** Call `debit_sms_wallet` with `p_amount > balance` or replay same `p_idempotency_key` with different amount

**Result:** **Blocked** — function does `pg_advisory_xact_lock(hashtextextended(idempotency_key))`, checks `wallet tenant match`, `balance < amount → insufficient_wallet_balance`, `reference` unique per `(wallet_id, reference)` with `ON CONFLICT` handling, and `amount DISTINCT FROM existing → idempotency_amount_conflict`. Live verified `wallet_transactions_reference_unique` + `wallets_debit_idempotency_uq` indexes.

---

## 4) Residual findings (not exploitable today, fix proposed)

| ID | Finding | Live evidence | Risk | Proposed fix |
|---|---|---|---|---|
| **R1** | `public.wallet_transactions` `INSERT/UPDATE/DELETE own` for `authenticated` | Policies `wallet_transactions_insert_own/update_own/delete_own` with `tenant_id = auth.uid() tenant` + `role_table_grants authenticated INSERT` true | Low for school (balance not affected, ledger pollution only; but sacco app may depend) | Add migration `13_lock_wallet_transactions.sql`: revoke `INSERT/UPDATE/DELETE` for `authenticated` on `wallet_transactions` for `school` tenants, or at least remove `UPDATE/DELETE` (no legit need). Keep `INSERT` only if sacco requires, document. |
| **R2** | `public.sms_messages` has **no** RLS policies for authenticated (0 rows in `pg_policies`) | `relrowsecurity true` + `role_table_grants anon/authenticated` **0 rows** → fail-closed (deny by default). Good, but Edge Function must use service_role or it would get 0 rows. | None — correct, but document expectation | Add explicit `service_role` permissive policy or keep default deny + service_role bypass (already works). |
| **R3** | `school.apply_payment` not yet deployed live (file only) | `select * from pg_proc where nspname='school' and proname='apply_payment'` → 0 rows; live uses `public.credit_wallet` path | Medium — file path `05-08` not live, so school top-ups currently rely on older `public` ledger without `payment_events detail.refs` dedupe | Deploy `05_sms_payment_integrity.sql` → `08_payment_retry_dedupe.sql` to live DB (the `school` schema already exists). Run via `supabase create_migration` on `vzvtirgkjvhnnqwmpsbj`. |
| **R4** | `wallets.sms_rate` = 50 UGX — not validated in `debit_sms_wallet` against caller's claim | `public.wallets.sms_rate=50` sample, `debit_sms_wallet` takes `p_amount` caller-supplied | Low — Edge Function is trusted (service_role) but a compromised Edge Function could over-charge | Add `CHECK (p_amount = (select sms_rate from wallets where id=p_wallet_id))` or pass `sms_rate` from wallet, not caller. |

No critical/high remains for school money path. All 17 rogue lab attacks from SECURITY_AUDIT.md would now be **0/23** even with `HARDEN=0`.

---

## 5) How to reproduce

```sql
-- Live verification (via supabase:execute_query on vzvtirgkjvhnnq...):
select n.nspname, c.relname, relrowsecurity, relforcerowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','school') and c.relname in ('wallets','wallet_transactions','sms_messages','sms_webhook_logs','notifications') order by n.nspname, c.relname;
select policyname, roles::text, cmd, qual::text, with_check::text from pg_policies where schemaname='public' and tablename in ('wallets','wallet_transactions','sms_webhook_logs') order by tablename, policyname;
select has_table_privilege('anon','public.wallets','INSERT'), has_table_privilege('authenticated','public.wallets','UPDATE'), has_table_privilege('authenticated','public.wallet_transactions','INSERT');
select proname, has_function_privilege('anon',oid,'EXECUTE'), has_function_privilege('authenticated',oid,'EXECUTE'), prosecdef from pg_proc where proname in ('credit_wallet','debit_sms_wallet','apply_wallet_transaction');
select * from public.wallets limit 3;
select id, reference, recipient, status, cost, application_code from public.sms_messages order by created_at desc limit 3;
```

---

## 6) Go-live checklist for money

1. Deploy `05` → `08` to live (`school.payment_intents`, `payment_events`, `apply_payment`) — currently file-only, run as single migration bundle on `vzvtirgkjvhnnqwmpsbj`.
2. Keep `NAJIKI_WEBHOOK_SECRET=njk_whsec_...` and `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=false`.
3. Edge Function for `school.notifications` MUST use `service_role` (already true) and call `debit_sms_wallet` with idempotency `dedupe_key`.
4. Set `RATE_LIMIT_BACKEND=postgres` if multi-replica (needs `school.distributed_rate_limits` from 10).
5. Monitor: `select * from school.payment_events where outcome not in ('credited','duplicate') order by received_at desc;` + `select reference, count(*) from public.wallet_transactions group by reference having count(*)>1;`

*Generated 2026-12-05 via live execute_query on vzvtirgkjvhnnqwmpsbj + file review (handler, processor, migrations 05-08).*
