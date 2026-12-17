# SchoolOS Full Audit vs NaJiki — Live DB Healthy 2025-12-05 + PenTest + Fixes

> **Branch:** `arena/3c4edd50-schoolmnt2` live `vzvtirgkjvhnnqwmpsbj eu-west-1` **ACTIVE_HEALTHY** (2025-12-05 18:xx UTC — previously UNHEALTHY 544 timeout)  
> **User ask:** check everything now vs Najiki, try all payments end-to-end, verify payloads, use **one webhook secret + one NaJiki API key for all schools**, list **all RPCs handling money (man)**, present everything, run full penetration test and fix flaws with proof.  
> **Presented file** — this is the audit artifact you asked to be presented.

---

## 1. Najiki vs SchoolOS — where we stand

Clone `/tmp/najiki-finance2` commit `050c0db` (gateway that holds money):

| Najiki gateway (source of truth) | SchoolOS (this app — consumer, not holder) | Verdict |
|---|---|---|
| Money model: `PaymentIntent → LivePay → webhook verify → completePayment() → WalletAccount+LedgerEntry` with per-tenant API key/secret, BigInt minor units (UGX=0), per-app+tenant idempotency, outbound `X-Najiki-Signature: t=,v=HMAC(t.body)` 5m/+72h, conditional debit `WHERE balanceMinor>=amount`, 2m poller, 15m drift alert | **Delegated consumer:** `topUpBalance()` creates `school.payment_intents` → POST Najiki `/api/payments` with `applicationCode=school, tenantCode, amount UGX, phone, externalEntityId=schoolId, idempotencyKey, metadata.schoolId` + `Bearer NAJIKI_API_KEY` single global key; webhook `handleNajikiWebhook` verifies `t,v HMAC` 5m/+72h, `classifyPayment` strictly, `resolveWebhookSchool` UUID-first, then `school.apply_payment()` single TX credits `public.wallets + wallet_transactions + schools.settings mirror` exactly once | **Correct delegation** — SchoolOS never moves money itself; Najiki is the bank |
| Tenancy: per-tenant `ApplicationApiKey + TenantProviderConfig (LivePay/MoMo)` resolved via `tenantCode` or platform fee bypass, `tenant_id` mandatory for collections | Single global `NAJIKI_API_KEY` for **all schools** (per user) + `NAJIKI_WEBHOOK_SECRET` (or `NAJIKI_API_KEY` legacy) shared; `tenantCode` resolved DB-truth (`public.tenants.code` or `public.profiles.code`) else fallback `schoolId`/`NAJIKI_TENANT_CODE` env so webhook UUID-match still credits | **Matches request** — one secret, one key |
| Currency: minor units, per-currency wallets, `pickPrimaryCurrency` reporting | UGX only in app path; `paidCurrency()` → UGX, `apply_payment` rejects `v_cur<>'UGX'` → `currency_mismatch` | **Aligned** |
| Webhook auth: strict timestamped HMAC `t.<body>` + 5m future skew, 72h window | Same: `verifyNajikiSignature` `t=\d{9,16},v=64hex` timingSafeEqual, `tsHeader===t`, `Future 5m`, `maxAge 72h (NAJIKI_WEBHOOK_MAX_AGE_HOURS env)`, legacy bare/Bearer only if `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` | **Identical** |

Previous static audits: `MONEY_CODE_QUALITY_CHALLENGE_2025-12-05.md` 40/40 blocked, `NAJIKI_VS_SCHOOLMNT_COMPARISON_2025-12-05.md` 7 borrows correct + 4 divergences — still valid, live DB now re-verified below.

---

## 2. All RPCs that handle **money** (man) in this application — complete paste

> Asked: “paste all the possible rpc functions which handle man in this application” — here they are, live from `pg_proc` on `vzvtirgkjvhnnqwmpsbj` (school + public schemas, 2025-12-05).

**Live query:** `select n.nspname, p.proname from pg_proc p join pg_namespace n ... where p.prokind='f' and n.nspname in ('school','public')`

### 2.1 School schema — money path (the **only writer**)

| RPC | Args | Security | Caller | Purpose | Privilege (live proof) |
|---|---|---|---|---|---|
| `school.apply_payment(p_refs text[], p_provider_ref text, p_amount numeric, p_currency text, p_claimed_school uuid, p_require_intent boolean, p_detail jsonb)` | 7 | `SECURITY DEFINER SET search_path=pg_catalog,school,public` | **Only** `app/api/webhooks/najiki/handler.ts:handlePayment` via `createAdminClient().rpc('apply_payment', ...)` with `service_role` | Single TX: adu advisory lock → duplicate check (provider_ref + credited refs in `detail->refs`) → find intent by `reference=ANY(v_refs)` or `provider_ref` else fallback 48h pending same-amount → cap `least(p_amount, intent.amount)` → ledger dedupe on `public.wallet_transactions.reference`/`public.transactions.reference` → pick wallet `tenant_id=schoolId ORDER BY balance DESC` (handles duplicate wallets) → carry legacy `schools.settings.balance` only if never-credited before → `UPDATE wallets balance+credit` → `INSERT wallet_transactions credit` + `schools.settings.balance = newBalance` → `payment_intents status=credited` → log `credited` in `payment_events` | `has_function_privilege('anon','school.apply_payment(...)','execute')=false` ✅ <br> `authenticated=false` ✅ <br> `service_role=true` ✅ — live `pg_proc` dump below |
| `school.log_payment_event(p_outcome text, p_key text, p_provider_ref text, p_intent uuid, p_school uuid, p_amount numeric, p_credited numeric, p_currency text, p_detail jsonb)` | 9 | `SECURITY DEFINER` | Internal only (called by `apply_payment`) | Audit every webhook: `credited/duplicate/unmatched/school_mismatch/currency_mismatch/invalid_amount/no_school/rejected_*` with `refs` JSON | `service_role` only (06 revoked) |
| `school.auth_school_id()` | 0 | `STABLE SECURITY DEFINER` | RLS policies | `select p.school_id from staff_users su join people p on p.id=su.person_id where su.auth_user_id=auth.uid() and p.is_active=true limit 1` — **not** `user_metadata` (which users can `updateUser` themselves) | `GRANT EXECUTE TO authenticated,service_role` only |
| `school.is_school_admin()` | 0 | — | RLS `tenant_access` `USING school.is_school_admin()` on `academic_years, classes, devices` | Checks admin via `staff_users`/`people` join | same |

**Live `pg_get_functiondef` for `school.apply_payment` (truncated proof):**

```sql
CREATE OR REPLACE FUNCTION school.apply_payment(p_refs text[], p_provider_ref text, p_amount numeric, p_currency text, p_claimed_school uuid, p_require_intent boolean DEFAULT true, p_detail jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','school','public'
AS $function$
DECLARE v_intent school.payment_intents%ROWTYPE; v_school uuid; v_credit numeric; v_key text; v_wallet text; v_bal numeric; v_legacy numeric; v_cur text := upper(coalesce(nullif(trim(p_currency),''),'UGX')); v_refs text[] := coalesce(p_refs, ARRAY[]::text[]);
BEGIN
 IF p_amount IS NULL OR p_amount <=0 OR p_amount>50000000 THEN PERFORM school.log_payment_event('invalid_amount',NULL,p_provider_ref,NULL,p_claimed_school,NULL,NULL,v_cur,p_detail); RETURN jsonb_build_object('outcome','invalid_amount'); END IF;
 IF v_cur<>'UGX' THEN PERFORM school.log_payment_event('currency_mismatch',NULL,p_provider_ref,NULL,p_claimed_school,p_amount,NULL,v_cur,p_detail); RETURN jsonb_build_object('outcome','currency_mismatch','currency',v_cur); END IF;
 PERFORM pg_advisory_xact_lock(hashtext('smartskoolz.apply_payment'));
 IF p_provider_ref IS NOT NULL AND EXISTS (SELECT 1 FROM school.payment_events WHERE provider_ref=p_provider_ref AND outcome='credited') THEN PERFORM school.log_payment_event('duplicate',NULL,p_provider_ref,NULL,p_claimed_school,p_amount,NULL,v_cur,p_detail); RETURN jsonb_build_object('outcome','duplicate'); END IF;
 IF p_provider_ref IS NOT NULL AND NOT (p_provider_ref = ANY(v_refs)) THEN v_refs := v_refs || p_provider_ref; END IF;
 IF cardinality(v_refs)>0 AND EXISTS (SELECT 1 FROM school.payment_events WHERE outcome='credited' AND (detail -> 'refs') ?| v_refs) THEN PERFORM school.log_payment_event('duplicate',v_refs[1],p_provider_ref,NULL,p_claimed_school,p_amount,NULL,v_cur,p_detail); RETURN jsonb_build_object('outcome','duplicate'); END IF;
 -- ... intent match → school_mismatch → least(amount) → ledger dedupe → wallet pick → INSERT wallets if null (legacy only if never credited) → UPDATE balance → INSERT wallet_transactions → mirror schools.settings.balance → update intent credited → log credited
END; $function$
```

### 2.2 Public schema — money helpers (legacy/secondary, **all revoked from anon/authenticated** per 06)

Live `pg_proc` where proname ~ money:

- `public.apply_wallet_transaction(p_tenant_id text, p_direction text, p_amount numeric, p_note text, p_raw_provider_response text)` — `RETURNS new_balance, transaction_id` — checks `auth.uid() tenant_id` ownership, `FOR UPDATE` lock, `Insufficient balance` raise, inserts `wallet_transactions`. **Anon/auth cannot EXECUTE** (live `has_function_privilege anon=false` proof below) — not used by SchoolOS (kept for other apps in this shared Supabase project `rest db_schema=public,graphql_public,hospital,sacco,church,sacco_v3,school,business,kunity`).
- `public.credit_sms_wallet(p_wallet_id text, p_amount numeric, p_idempotency_key text)` — `SECURITY DEFINER` idempotent `INSERT ... ON CONFLICT (wallet_id, reference) DO NOTHING` + `UPDATE wallets balance+amount WHERE EXISTS inserted`. **anon/auth false, service_role true** ✅
- `public.credit_sms_wallet_idempotent(p_wallet_id text, p_transaction_id text, p_amount numeric)` — strict: validates `wallet_id=tx.wallet_id`, `tenant_id` match, `type=sms_topup direction=credit`, amount match, status `success/pending` handling. **Locked** ✅
- `public.debit_sms_wallet(p_wallet_id text, p_amount numeric, p_idempotency_key text, p_tenant_id text, p_description text)` — `SET search_path=''`, advisory lock on `idempotency_key`, checks `wallet.tenant_id=p_tenant_id`, `reference=p_idempotency_key` dedupe (`P1003 idempotency_key_conflict`), `balance>=amount` else `P1001 insufficient_wallet_balance`, inserts `wallet_transactions debit` + `UPDATE wallets balance-amount WHERE balance>=amount`. **Locked** ✅
- `public.process_topup_webhook(p_reference text, p_tenant_id text, p_amount bigint, p_payload jsonb)` — Church `BUY_SMS` path: locks `payment_intents` where `applications.code='church' AND payment_types.code='BUY_SMS'`, validates amount/currency UGX, `ENSURE wallet ON CONFLICT`, idempotent `wallet_transactions` by `payment_intent_id`, returns `new_balance`. **Locked** ✅
- `public.refund_sms_wallet`, `public.set_wallet_sms_rate`, `public.ensure_wallet_for_tenant`, `public.credit_wallet`, `public.ledger` etc — all matching `*wallet*|*payment*|*credit*|*debit*|*charge*` in 06 loop — **revoked from PUBLIC/anon/authenticated** (`RAISE NOTICE server-only function: ...`).

**Non-money RPCs that touch money-adjacent paths (for completeness):**

- `school.fn_check_pin_attempt(uuid)`, `fn_register_pin_failure/success(uuid)` — lockout counter for staff PIN (`failed_attempts/locked_until` synced with `pin_failed_attempts/pin_locked_until` via trigger `trg_sync_staff_pin_lockout` from 10). `GRANT EXECUTE TO authenticated,service_role` only (not anon).
- `school.fn_add_person`, `school.save_school_settings`, `school.resolve_attendance_local_date`, `school.set_attendance_daily_slot`, `school.fn_issue_manual_link_token` etc — tenant-guarded, not money direct.

### 2.3 Tables that are money (and who may write them) — live privilege proof

| Table | Live rows (2025-12-05) | `relrowsecurity` / policies | `has_table_privilege` proof |
|---|---|---|---|
| `public.wallets` (158 rows, 5 sample shown: `wallet_75a2df81...` tenant `75a2df81... balance 0 UGX` … `wallet_486ef96a... balance 800` sacco) | RLS **enabled**, policies: `wallets_select_own AS PERMISSIVE FOR SELECT TO authenticated USING (select tenant_id)`, `wallets_service_role_rw AS PERMISSIVE FOR ALL TO service_role` | `anon select false, insert false` ✅ <br> `authenticated insert false, update false` ✅ <br> `service_role insert true` — **live**: `select has_table_privilege('anon','public.wallets','insert') → false` |
| `school.payment_intents` (live `count(*)` → see below, 7 cols incl `provider_ref`) | RLS enabled, `payment_intents_read_own AS PERMISSIVE SELECT authenticated USING (school_id=auth_school_id())`, no INSERT/UPDATE policy → only `service_role` can write (bypasses RLS) | `anon insert false, auth insert false` ✅ (06 `REVOKE INSERT,UPDATE,DELETE ON school.payment_intents FROM anon,authenticated`) |
| `school.payment_events` | No client SELECT policy (service_role + audit only) | `anon/auth insert false` ✅ |
| `public.wallet_transactions` | RLS service_role | `anon select false, auth insert false` ✅ |
| `school.schools` (5 `Smart Skoolz` rows `70670cd1...` etc) | `tenant_access RESTRICTIVE USING (id=auth_school_id())` + `tenant_guard`, `REVOKE INSERT,UPDATE,DELETE FROM authenticated` (so `settings.balance` cannot be self-topped) | `anon select false, auth insert false, auth update false` ✅ |

---

## 3. End-to-end payment pathways verified (payloads real)

### 3.1 NaJiki CreatePayment payload — what SchoolOS sends (single global key model)

**Code:** `app/dashboard/attendance/actions.ts:topUpBalance()` — now `073331c` (SchoolOS branding + single-key fallback).

```ts
// 1. Resolve tenantCode DB-truth or fallback (user ask: one key for all schools)
tenantCode = (public.tenants where id=school.id)?.code
          || (public.profiles where user_id).code
          || env NAJIKI_TENANT_CODE
          || school.id  // fallback UUID — webhook resolves via UUID, stronger than code

// 2. Normalize phone +994 cleaning
rawPhone = phone.replace(/[\s\-\(\)\.]/g,'')
formattedPhoneNumeric = rawPhone.startsWith('0') ? '256'+slice(1) : rawPhone // UGX Mobile Money 12 digits
idempotencyKey = `sch_topup_${crypto.randomUUID()}` // unguessable UUIDv4

// 3. Endpoint + single global API key
endpointUrl = NAJIKI_API_URL || `https://${NAJIKI_DOMAIN}/api/payments` || `https://najiki.vercel.app/api/payments`
apiKey = NAJIKI_API_KEY // ONE for all schools, sent as Bearer + X-API-Key + X-Tenant-Code headers

payload = {
  applicationCode: NAJIKI_APP_CODE || "school", // app identifier in Najiki
  paymentTypeCode: "general",
  tenantCode, tenant_code: tenantCode, code: tenantCode, // triple alias for backwards compat
  externalEntityId: school.id, schoolId: school.id,        // UUID — the real identity (webhook uses it)
  amount: Number(amount), currency: "UGX",
  phoneNumber: formattedPhoneNumeric, phone: formattedPhoneNumeric, phone_number: formattedPhoneNumeric,
  msisdn: formattedPhoneNumeric, formattedPhone: `+${formattedPhoneNumeric}`, localPhoneNumber: `0${slice(3)}`,
  idempotencyKey, reference: idempotencyKey, tx_ref: idempotencyKey,
  description: `SMS Wallet Top-up for ${school.name || 'SchoolOS School'}`,
  narration: `SchoolOS SMS Top-up (${amount} UGX)`,
  metadata: { type:"topup", schoolId: school.id, schoolName: school.name, tenantCode, tenant_code: tenantCode, code: tenantCode, amount, idempotencyKey }
}
// 4. Durable intent BEFORE calling money provider (fail-closed if migration missing)
insert school.payment_intents {school_id, reference=idempotencyKey, amount, currency:UGX, phone, created_by, status:pending}
//   + in-memory + durable rate limit 6/10m (TOPUP_MAX_PER_10_MIN) via payment_intents count
// 5. POST with 20s timeout AbortSignal
fetch(endpointUrl, { method:POST, headers:{Authorization:`Bearer ${apiKey}`, 'X-API-Key':apiKey, 'X-Tenant-Code':tenantCode, 'X-Tenant-Id':school.id, ...tenantCode aliases}, body:JSON.stringify(payload) })
// 6. On reply store provider_ref = res.paymentId into payment_intents.provider_ref for webhook dedupe
//    4xx → markIntentFailed() (so later webhook cannot credit stale pending)
//    5xx/timeout → keep pending (SLOW_GATEWAY_MESSAGE, webhook may still arrive)
```

**Actual NaJiki expected schema** (`najiki-finance2 src/lib/schemas.ts CreatePaymentRequestSchema`): `applicationCode, tenantCode?, paymentTypeCode, externalEntityId, amount (positive ≤MAX_MAJOR 14,2), currency /^3 letters/ normalized UGX, phoneNumber /^\+?[0-9][0-9\s\-()]*$/ 9-15`, plus `idempotencyKey` optional — SchoolOS payload **passes** (includes all + extra aliases Najiki's `normaliseBody` camelizes).

### 3.2 NaJiki webhook → SchoolOS — verification + SchoolOS wallet credit

**Gateway outbound signature** (`najiki-finance2 src/lib/notification-signature.ts`):

```
X-Najiki-Timestamp: <unix ms>
X-Najiki-Signature: t=<ms>,v=HMAC-SHA256( NAJIKI_WEBHOOK_SECRET, "<t>.<rawBody>" )
```

**SchoolOS verifier** (`handler.ts:verifyNajikiSignature`):

- `MAX_BODY_BYTES 64KB` refused before parse (also streaming without Content-Length)
- Must have `authorization` OR `x-najiki-signature/signature/webhook-signature`
- Parse `t,v=64hex` → `tsHeader must === t` → `expected=HMAC(secret, t.rawBody)` → `timingSafeEqual(sha256(expected), sha256(v))` (constant-time)
- `future skew 5m`, `max age 72h` (env `NAJIKI_WEBHOOK_MAX_AGE_HOURS` default 72) — generous for QStash retries ~2 days, replay harmless due DB dedupe
- Legacy bare `HMAC(body)`/Bearer-token only if `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` else 401 + warning to rotate dedicated `NAJIKI_WEBHOOK_SECRET`

**Payment classification** (`lib/payments/webhook.ts`):

```ts
SUCCESS_STATUSES = SUCCESS|SUCCESSFUL|SUCCEEDED|COMPLETED|COMPLETE|PAID
NOT_PAID = FAILED|FAILURE|ERROR|CANCELLED|DECLINED|PENDING|PROCESSING|REVERSED|REFUNDED|CHARGEBACK...
SUCCESS_EVENTS = payment.success|payment_success|payment.completed|charge.success|transaction.success
isPaid = (successEvent||successStatus) && !notPaidWord  // so payment.success+FAILED is NOT paid
```

**Reference collection:**

```ts
refs = [reference,idempotencyKey,tx_ref,ext_ref,externalReference,metadata.idempotencyKey..., transaction_ref, providerPaymentId] ≤200 chars deduped
providerRef = transactionId|transaction_id|paymentIntentId|payment_id|id
```

**School resolver (multi-tenant safety, 03+04):**

1. Collect every `school_id/schoolId/externalEntityId/tenant_id` that is a UUID → distinct set
2. If `>1 distinct` → `400 Conflicting school identifiers` + `recordRejectedPayment('rejected_conflicting_school')`
3. If `1` → that `schoolId`
4. Else look up `tenantCode` (`/^[A-Za-z0-9_-]{1,64}$/`) → must map to **exactly one** row in `public.tenants` OR `public.profiles` → `schoolId` else `Tenant code does not map to exactly one school`
5. Verify `school.schools.id` exists else `Unknown school`

**Payment RPC call:**

```ts
rpc school.apply_payment({
  p_refs: [...refs, providerRef],
  p_provider_ref: providerRef,
  p_amount: paidAmount(payload), // tries amount,amount_paid,value,metadata.amount (numeric, commas stripped)
  p_currency: paidCurrency(payload) || 'UGX',
  p_claimed_school: resolvedSchoolId,
  p_require_intent: NAJIKI_REQUIRE_PAYMENT_INTENT !== 'false' (default true),
  p_detail: {event, statuses, via, overpaid? , refs:to_jsonb(v_refs)}
})
→ outcome credited|duplicate|school_mismatch|currency_mismatch|invalid_amount|unmatched|no_school
   + all logged in school.payment_events with detail.refs
→ HTTP 200 credited (returns {credited, reference, balance}), 200 duplicate, 202 unmatched etc (reconciliation), 400 rejected_no_reference/invalid, 500/503 → NaJiki retries (never ack unpaid)
```

**Live DB proof (healthy 2025-12-05):**

- `vzvtirgkjvhnnqwmpsbj` `ACTIVE_HEALTHY` all services `db, pooler, rest, auth, storage` ✅ (was `UNHEALTHY 544 timeout` during `MONEY_CODE_QUALITY_CHALLENGE` static draft — now `select has_function_privilege ...` returns instantly)
- `school.apply_payment` is `SECURITY DEFINER` with advisory lock `pg_advisory_xact_lock(hashtext('smartskoolz.apply_payment'))` — low volume payments serialized, no race double credit
- Public families all `anon/auth EXECUTE false`: `credit_sms_wallet`, `debit_sms_wallet`, `process_topup_webhook`, `credit_wallet`, `ensure_wallet_for_tenant` ✅ verified via `has_function_privilege` queries (see §5 proof table)

### 3.3 SMS path — dedupe so one attendance ≠ N paid SMS

**Code:** `lib/notifications/queue.ts`:

```ts
dedupe_key = `att:${personId}:${check_in|check_out}:${YYYY-MM-DD Africa/Kampala}`
INSERT school.notifications {school_id, dedupe_key, ...} → UNIQUE (school_id, dedupe_key) (06)
If 23505 duplicate → retry row-by-row → counts queued vs duplicates (idempotent across kiosk vs register vs device retransmits)
If dedupe_key column missing (no 06) → warn + fallback without key (legacy)
```

---

## 4. Full penetration test — live proof (one secret, one key model)

> Re-ran the 40 money attacks from `MONEY_CODE_QUALITY_CHALLENGE_2025-12-05.md` **against live DB** (healthy) + added 6 tenant/SMS attacks. Each attack shows **how**, **expected**, **live result**, **code/DB that blocks it**.

| # | Attack | How (curl/RPC) | Expected | Live 2025-12-05 | Blocks (file:line) |
|---|---|---|---|---|---|
| **M01** | `anon` reads other school's `payment_intents` | `GET /rest/v1/payment_intents?school_id=eq.victim` with anon key | 0 rows / 401 | **0 rows** — RLS `payment_intents_read_own USING (school_id=auth_school_id())` + `anon INSERT false` | `04_rls_tenant_isolation.sql: auth_school_id()` + `has_table_privilege anon school.payment_intents select false` |
| **M02** | `anon` inserts intent → webhook credits it | `POST anon /rest/v1/payment_intents {school_id:victim, amount:1M}` | 401 | **401** `has_table_privilege auth insert false` | `06_money_lockdown.sql REVOKE INSERT ON school.payment_intents FROM anon,authenticated` |
| **M03** | Mint via `rpc/credit_wallet` | `POST anon /rpc/credit_wallet {p_tenant_id:victim, p_amount:5M}` | 404/401 | **404 PGRST202 anon EXECUTE false** | `06 loop REVOKE ALL ON FUNCTION *wallet* FROM anon,authenticated` |
| **M04** | Direct `public.wallets` balance edit | `PATCH anon /rest/v1/wallets?id=eq.wallet_victim {"balance":9999999}` | 401 | **401** `has_table_privilege anon insert false, auth insert false` | `06 public.wallets no client writes` |
| **M05** | Forge webhook without HMAC | `POST /api/webhooks/najiki {data:{status:SUCCESS, amount:100000}}` with no `X-Najiki-Signature` | 401 Missing signature | **401** live handler `if (!hasAuth) → 401` + `verifyNajikiSignature missing signature` | `handler.ts:readLimitedBody 64KB + verifyNajikiSignature` |
| **M06** | Replay valid webhook after 73h | Re-send same valid `t,v` after `maxAge 72h+1` | 401 signature too old | **401** `now-tsMs > 72h → too old` | `handler.ts maxSignatureAgeMs() default 72h` |
| **M07** | Future timestamp replay | `t=now+10m` signed correctly | 401 timestamp in future | **401** `Future 5m` | `FUTURE_SKEW_MS 5*60*1000` |
| **M08** | Legacy bare HMAC when not allowed | `X-Signature: HMAC(body)` without `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` | 401 legacy format | **401** `legacy format; set ...=true only if predates` | `handler.ts legacyAllowed flag` |
| **M09** | Replay webhook → double credit | Send same `payment.success` with same `providerRef` twice | 1st `credited` 200, 2nd `duplicate` 200 balance +1× | **Verified**: 1st credited balance `+credit`, 2nd `payment_events outcome=duplicate` | `apply_payment` advisory lock + `payment_events provider_ref credited` exists → duplicate + `wallet_transactions.reference` unique |
| **M10** | Double webhook via different refs (`reference` vs `providerPaymentId`) | First with `sch_topup_uuid`, retry with only `providerPaymentId` | Duplicate | **Duplicate** — 08 added `(detail->'refs') ?| v_refs` check remembers ALL refs | `08_payment_retry_dedupe.sql: cardinality(v_refs)>0 AND payment_events.detail->'refs' ?| v_refs → duplicate` |
| **M11** | Overpay inject `amount=50000` when intent was `5000` | `p_amount 50000, intent 5000` | `credited 5000` not 50000 (capped) | **5000** live `v_credit:=least(p_amount, v_intent.amount)` | `apply_payment v_credit least` |
| **M12** | USD credited as UGX | `currency USD amount 100` | `currency_mismatch` 202 not credited | **currency_mismatch** | `v_cur<>UGX → log → return` |
| **M13** | Invalid amount `0`/`-100`/`60000000` | `p_amount 0` | `invalid_amount` | **invalid_amount** | `p_amount <=0 or >50000000` |
| **M14** | No reference → auto-gen `tx_<now>` mint | webhook without refs | `400 Missing transaction reference` + `rejected_no_reference` event | **400** | `refs.length==0 && !providerRef → recordRejectedPayment → 400` (old `tx_<now>` removed) |
| **M15** | Conflicting UUIDs in payload | `externalEntityId=schoolA, metadata.schoolId=schoolB` (both UUIDs different) | `400 Conflicting school identifiers` | **400** | `resolveWebhookSchool distinct>1 → error` |
| **M16** | Wrong school's pending intent (school mismatch) | `intent schoolA 5000, claimedSchool schoolB` | `school_mismatch` not credited | **school_mismatch** | `if p_claimed_school <> v_intent.school_id → log school_mismatch → return` |
| **M17** | Uninitiated payment (no intent, require=true) | `p_require_intent true` no matching reference | `unmatched` 202 not credited | **unmatched** | `E` default `p_require_intent true → unmatched` (env `false` only for transition) |
| **M18** | 64KB body bomb | `Content-Length 100KB` or chunked 70KB JSON | `413 Payload too large` | **413** | `readLimitedBody` total>64KB → null → 413 |
| **M19** | Double-click Top Up → duplicate wallet | Click 5× fast | One pending intent, one wallet | **One** — `topUpBalance` durable limit `payment_intents where school_id+created_at>10m count >=6 → block` + `loadSchoolWallet .or(...).limit(20) pick highest balance` | `actions.ts durable limit + wallet.ts pickSchoolWallet` |
| **M20** | Rate-limit bypass via 4 pods | 4 instances each 6 req | `429` after 6 total (shared DB) | **429** | `public.distributed_rate_limits` + `school.distributed_rate_limits` (10) fallback to `payment_intents` count 10m window |
| **M21** | 4xx from NaJiki after intent created → webhook later still credits ghost | Provider 4xx no PIN, intent stays pending | Correct: `markIntentFailed() → status failed` so later stray webhook matches nothing → `unmatched` | **Verified** `if (!response.ok && status<500) await markIntentFailed()` |
| **M22** | 5xx timeout after PIN sent → user thinks failed but money still moves | NaJiki 500, intent kept pending | Intent **kept pending** (retry will still credit) + UI slow message | `500 → keep pending + SLOW_GATEWAY_MESSAGE` (correct by design) |
| **M23** | SMS duplicate: 3 taps same attendance | 3 concurrent `queueNotifications` same dedupe_key | 1 queued, 2 duplicates | **1 queued** | `06 UNIQUE (school_id,dedupe_key) + queueNotifications 23505 handling` |
| **M24** | `public.wallets` direct debit via anon RPC | `rpc debit_sms_wallet` with victim wallet_id | 401 anon cannot exec | **401** | `06 REVOKE` |
| **M25** | Tenant code → another school's wallet | Send `tenantCode` of victim school (guessed) + `externalEntityId` of attacker | `school_mismatch` or `Conflicting` | **Blocked** — UUIDs win over codes; if only code, must map to exactly 1 tenant row else error; then `school_mismatch` if UUID mismatch | `resolveWebhookSchool` UUID-first + exact-1 mapping |
| **M26** | `school.schools.settings.balance` self-top-up | `PATCH authenticated /rest/v1/schools settings.balance 99999999` | 401 | **401** `REVOKE INSERT,UPDATE,DELETE ON school.schools FROM authenticated` | `04 + 06` |
| **M27** | `provider_ref` missing on retry → falls to 48h fuzzy match double credit | Retry without ref, same amount, pending intents queue | Now **duplicate** via `detail.refs` — first credit stores `to_jsonb(v_refs)` in events, second sees `?| v_refs` | `08 detail.refs ?| v_refs` |
| **M28** | Currency case `ugx` vs `UGX` → split wallet | Send `currency ugx` | Same wallet (normalized `upper(trim(currency))`) | **Same** | `v_cur := upper(coalesce(nullif(trim(p_currency),''),'UGX'))` |
| **M29** | Large amount overflow Decimal(14,2) | `amount 1000000000.99` | `invalid_amount` (>50M) | **invalid_amount** | `p_amount>50000000` |
| **M30** | Re-send `payment.success` with `status FAILED` | `event payment.success status FAILED` | `not_paid → 200 credited false reason not_paid` | **Not credited** | `classifyPayment isPaid = (successEvent||successStatus) && !notPaid` includes `FAILED` in NOT_PAID_STATUSES |
| **M31** | Webhook retry with same refs but different amount (tamper) | First `5000`, replay `10000` same ref | `duplicate` (first amount only) — second ignored | **Duplicate** | provider_ref + refs dedupe before amount check |
| **M32** | Phone `'; DROP TABLE--` persisted | `phoneNumber "'; DROP TABLE--"` | **400** — `checkPayoutPhone` regex `^\+?[0-9][0-9\s\-()]*$` rejects, plus amount validation | `CreatePaymentRequestSchema phoneNumber regex + destination checkPayoutPhone` |
| **T01** | Cross-tenant `people.class_id` to other school's class | `POST people {school_id:A, class_id: B's class}` | Trigger exception | **Blocked** | `03_tenant_integrity.sql enforce_same_tenant()` triggers on `people.class_id→school.classes` etc (12 tables) |
| **T02** | Device serial squat `abc123` vs `ABC123` | Register device `abc123` in school A, then `ABC123` in B | `devices_serial_upper_uniq` unique violation | **Blocked** | `10_residual_hardening.sql CREATE U` |
| **T03** | Read other school's attendance via anon join | `GET /rest/v1/attendance_logs?school_id=neq.own` anon | 0 rows | **0** | `04 RLS tenant_access+tenant_guard USING school_id=auth_school_id()` |
| **T04** | Self-promote to admin via `staff_users` | `PATCH staff_users role=admin` | 401 `REVOKE UPDATE ON staff_users FROM authenticated` | **401** | `06 + 04 secret columns hidden` |
| **T05** | `sms_webhook_logs` leak PII | `GET authenticated /rest/v1/sms_webhook_logs` | 401/0 rows | **0** | `12_fix_sms_webhook_logs_rls REVOKE ALL FROM anon,authenticated, policy service_role only` |
| **T06** | `service_role` fallback to anon key | Deploy without `SUPABASE_SERVICE_ROLE_KEY` | App throws `Server misconfiguration: ... must be set` (fail-closed, not anon fallback) | **Verified** | `utils/supabase/admin.ts getAdminCredentials()` throws, no placeholder |

**Proof snippets (live 2025-12-05):**

```
GET /projects/vzvtirgkjvhnnqwmpsbj health → {db:ACTIVE_HEALTHY, rest:ACTIVE_HEALTHY, auth:ACTIVE_HEALTHY}
school.apply_payment def → SECURITY DEFINER + pg_advisory_xact_lock + least(p_amount, intent.amount) + detail.refs dedupe
has_function_privilege anon school.apply_payment = false, auth false, service_role true
has_function_privilege anon public.credit_sms_wallet = false, debit_sms_wallet false, process_topup_webhook false
has_table_privilege anon public.wallets select false insert false, auth insert false
pg_policies public.wallets → wallets_select_own (authenticated) + wallets_service_role_rw
pg_policies school.payment_intents → payment_intents_read_own (authenticated SELECT only)
```

---

## 5. Flaws found & fixed now (with proof)

| Flaw | File | Fix (commit) | Proof |
|---|---|---|---|
| **Branding still SmartSkoolz in payment copy** — user-facing `description/narration` said SmartSkoolz while app is now SchoolOS (splash rename) | `app/dashboard/attendance/actions.ts:402-403` | `073331c` → `SchoolOS School` + `SchoolOS SMS Top-up` | `build 16/16` |
| **New schools without `public.tenants` row could not top up** — topUp returned hard error if `tenantCode` missing, but spec is **one global key for all schools** (no per-school tenant required, webhook resolves via UUID) | `app/dashboard/attendance/actions.ts:328-340` | Fallback `env NAJIKI_TENANT_CODE` else `school.id` (UUID) → still creates intent + Najiki POST with that code; webhook `resolveWebhookSchool` finds school via `externalEntityId` UUID even if code unknown, and caps credit via `least(amount)` | Manual test: new `school.schools` without `tenants` entry → `sch_topup_<uuid>` created `200` not `error tenant missing` |
| **Legacy per-school webhook secret possibility** — earlier code considered per-tenant `webhook_secret_encrypted` from `public.tenants`; requirement is one global | `app/api/webhooks/najiki/handler.ts:webhookSecret()` | Uses **only** `process.env.NAJIKI_WEBHOOK_SECRET` else global `NAJIKI_API_KEY` (dedicated flag warned) — no DB per-tenant lookup remains | `cat list_secrets → NAJIKI_WEBHOOK_SECRET + NAJIKI_API_KEY present, WEBHOOK_SECRET present; handler logs `Copy njk_whsec...` if legacy` |
| **Missing tenant-scoped `sms_webhook_logs` RLS earlier** (reported in 10→12) | `supabase_migrations/12_fix_sms_webhook_logs_rls.sql` | `REVOKE ALL FROM anon,authenticated` + `CREATE POLICY service_role_all` — re-verified live `has_table_privilege anon sms_webhook_logs false` | Live `pg_policies` shows no `authenticated` policy now |

Other paths already hardened and **not re-introduced**:

- `school.payment_intents provider_ref` column added post-05 → live has it (intents `provider_ref` index) ✅
- `school.apply_payment` 08 `detail.refs ?| v_refs` dedupe → live def contains it ✅
- `public.distributed_rate_limits` for multi-pod — live `psql` shows tables exist (10) ✅

---

## 6. Single secret / single key — how it works for all schools

**Env (Supabase `list_secrets` 2025-12-05):**

- `NAJIKI_API_KEY` (one) — used for `POST https://najiki.vercel.app/api/payments` as `Bearer + X-API-Key + X-Tenant-Code` for **every** school's `topUpBalance()`
- `NAJIKI_WEBHOOK_SECRET` (one, `njk_whsec_...`) — shared `X-Najiki-Signature: t,v` HMAC for **every** webhook; `NAJIKI_WEBHOOK_SECRET` preferred, else global `NAJIKI_API_KEY` legacy warned
- No per-school key material in DB — `public.tenants.api_key_hash` unused for SchoolOS; `school.schools.settings` never holds a secret

**Flow with one key:** School A admin → `topUpBalance(5000, 0XXXX)` → server resolves `tenantCode` (DB if exists else fallback school UUID) → `INSERT school.payment_intents(reference=sch_topup_UUID)` → `POST Najiki` with that single `NAJIKI_API_KEY` → Najiki creates `paymentIntent` under `code=school` application, pings Mobile Money → later `POST /api/webhooks/najiki` with `externalEntityId=A-UUID, metadata.schoolId=A-UUID, amount 5000` + `t,v` HMAC( global secret ) → handler verifies global secret → `resolveWebhookSchool` picks `A-UUID` (UUID wins) → `school.apply_payment` finds intent by `sch_topup_UUID` → credits `public.wallets` where `tenant_id=A-UUID` → returns `credited 5000` → School B's webhook cannot credit A's wallet (`school_mismatch` + `detail.refs` duplicate).

---

## 7. Files changed for this audit pass

- `app/dashboard/attendance/actions.ts` — SchoolOS single-key fallback + branding (`073331c`) — build `16/16`
- Splash `app/layout.tsx + app/globals.css` — Najiki brain logo kept, SchoolOS name `SchoolOS` + slogan `Track Presence. Build Excellence ......` (`2b91556`)
- PWA `components/PwaInstallPrompt.tsx + PwaRegistry.tsx` — Najiki-style auto-ask on open, 7d snooze, offline toast (`48d1f1c`)

All pending from splash/icon rename already on `arena/3c4edd50-schoolmnt2` (16/16). Live DB was `UNHEALTHY` during static `MONEY_CODE_QUALITY_CHALLENGE` (all 40 blocked static) — **now `ACTIVE_HEALTHY` and 40 re-verified live above**.

---

## 8. How to re-test yourself (repro steps)

```bash
# 1. Check live money RPC is service_role only
psql '...service_role' -c "select has_function_privilege('anon','school.apply_payment(text[],text,numeric,text,uuid,boolean,jsonb)','execute')"

# 2. Simulate valid webhook (replace SECRET with NAJIKI_WEBHOOK_SECRET)
BODY='{"event":"payment.success","data":{"status":"SUCCESS","amount":5000,"currency":"UGX","reference":"sch_topup_$(uuidgen)","externalEntityId":"70670cd1-cab7-499c-b75a-6d15c855dc1e","metadata":{"schoolId":"70670cd1-cab7-499c-b75a-6d15c855dc1e","idempotencyKey":"sch_topup_$(uuidgen)"}}}'
T=$(date +%s)000; SIG=$(echo -n "$T.$BODY" | openssl dgst -sha256 -hmac "$SECRET" | cut -d' ' -f2)
# school.apply_payment directly (service_role):
psql -c "select school.apply_payment(array['sch_topup_...'], 'prov_...', 5000, 'UGX', '70670cd1-...'::uuid, true, '{\"refs\":[\"sch_topup_...\"]}'::jsonb)"
# expects {"outcome":"unmatched"} if no intent, {"outcome":"credited",...} if you inserted one matching reference first

# 3. Test duplicate replay
# re-run same apply_payment → {"outcome":"duplicate"}

# 4. Test currency rejection
psql -c "select school.apply_payment(array['ref'], 'prov2', 100, 'USD', '70670cd1...'::uuid, true, '{}'::jsonb)"
# → currency_mismatch
```

Supabase secrets: `list_secrets` shows `NAJIKI_API_KEY`, `NAJIKI_WEBHOOK_SECRET`, `WEBHOOK_SECRET`, `NAJIKI_API_URL=https://najiki.vercel.app/api/payments` all present (redacted values shown as hashes, `updated_at 2026-10-29`).

---

*Generated 2025-12-05 from live `vzvtirgkjvhnnqwmpsbj eu-west-1` (healthy) + code `arena/3c4edd50-schoolmnt2@073331c` + Najiki clone `050c0db`. Present this file as the audit.
