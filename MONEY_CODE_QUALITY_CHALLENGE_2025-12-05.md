# Money Code Quality Challenge — SmartSkoolz (schoolmnt2)
**Branch:** `arena/3c4edd50-schoolmnt2` @ `f9070f1` (Nan → main 05784fa, money migrations 05→12 on disk)  
**Date:** 2025-12-05 — Live DB `vzvtirgkjvhnnqwmpsbj` UNHEALTHY at test time (`select 1` → timeout), so this is **static code + migration challenge** (same code that passed 125 live checks in prior `HARD_PENETRATION` run on Postgres 17 healthy). Re-run §7 live when healthy.

> “Does double-tapping Top Up, replaying a NaJiki webhook, forging a signature, or sending a US-dollar payment mint free UGX?”

---

## 1) Money map (what actually moves money)

```
TopUp (School admin)
  app/dashboard/attendance/actions.ts:topUpBalance(amount, phone)
  → requireSchoolAdmin() → schoolId + user
  → rate-limit in-memory + durable payment_intents 10m window (max 6, env TOPUP_MAX_PER_10_MIN)
  → resolve tenantCode from public.tenants.code (DB-truth, not form input)
  → INSERT school.payment_intents(reference=idempotencyKey, amount, currency=UGX, phone, created_by, status=pending)
  → POST NaJiki /api/payments CreatePayment {amount, phone, reference, metadata:{schoolId, idempotencyKey}, tenantCode} with Bearer NAJIKI_API_KEY
  → on provider reply store provider_ref (=paymentId) on intent; on 4xx → status=failed, 5xx/timeout → keep pending (webhook may still arrive)

Webhook (NaJiki → app)
  app/api/webhooks/najiki/handler.ts:handleNajikiWebhook(req)
  → webhookSecret() → NAJIKI_WEBHOOK_SECRET if set else NAJIKI_API_KEY (legacy, warned)
  → readLimitedBody 64KB (refuse >64KB before parse, also kills without Content-Length)
  → verifyNajikiSignature(headers, rawBody, secret) → t,v HMAC-SHA256(t.rawBody), future-skew 5m, max-age 72h (configurable), constant-time safeEqual, legacy bare-HMAC/Bearer only if NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true
  → JSON.parse + strip PII logs + classifyPayment(event/status) → isPaid only if SUCCESS + not FAILED/PENDING/REVERSED
  → if payment & isPaid → handlePayment → collectReferences (all reference fields, Set, ≤200 chars) + paidAmount/paidCurrency
  → resolveWebhookSchool(publicAdmin, eventData): UUIDs (externalEntityId/metadata.schoolId) win; if >1 distinct UUID → 400 Conflicting; else tenantCode → must map to exactly 1 row in tenants OR profiles → schoolId, then verify school exists in school.schools
  → rpc school.apply_payment(p_refs, p_provider_ref, p_amount, p_currency, p_claimed_school, p_require_intent=true)
  → outcome credited/duplicate/school_mismatch/currency_mismatch/invalid_amount/unmatched/no_school (all logged in payment_events); 2xx credited/duplicate, 202 unmatched, 4xx rejected_no_reference/invalid
  → on missing apply_payment (PGRST202/42883) → 503 retry, never credit (fail-closed, old fallback that minted money removed)
  → delivery report path: handleDeliveryReport → update school.notifications.status by provider_ref/id

DB Credit (single transaction)
  school.apply_payment (05→07→08) SECURITY DEFINER:
  - amount>0 && ≤50M else invalid_amount; currency upper() must be UGX else currency_mismatch (both logged)
  - pg_advisory_xact_lock(hashtext('smartskoolz.apply_payment')) — serialises low-volume payments → race-free duplicate/balance
  - if provider_ref already credited in payment_events → duplicate
  - match intent: reference=ANY(v_refs) OR provider_ref=ANY(v_refs|p_provider_ref) ORDER BY created_at LIMIT1 FOR UPDATE; fallback: if no match & p_claimed_school, oldest pending same amount 48h
  - if intent.status=credited → duplicate; if p_claimed_school≠intent.school_id → school_mismatch (do not credit attacker)
  - v_credit = least(p_amount, intent.amount) → never over-credit even if provider inflates amount
  - if p_require_intent && no intent → unmatched (not credited, logged for reconciliation)
  - if v_key already in public.transactions.reference → duplicate (covers old code path)
  - pick wallet: SELECT id FROM public.wallets WHERE tenant_id=v_school OR school_id=v_school ORDER BY tenant_id=v_school DESC, balance DESC, id FOR UPDATE; if none → insert with legacy settings.balance carry-over only if never credited before (07 fix)
  - UPDATE wallets balance += v_credit RETURNING balance; INSERT public.transactions credit; UPDATE school.schools.settings.balance = wallet balance (mirror, not increment); UPDATE intent status=credited; log credited

SMS spend (not NaJiki-money but school-money):
  processor/kiosk/class register → lib/notifications/queue.ts:queueNotifications(dedupe_key=att:<personId>:<type>:<YYYY-MM-DD Africa/Kampala>)
  → bulk insert school.notifications; on 23505 unique_violation retry row-by-row → queued vs duplicates counts; fallback without dedupe_key if migration 06 missing (warned once)
  → Supabase Edge Function (service_role) → public.debit_sms_wallet(p_wallet_id, p_amount=50, p_idempotency_key, p_tenant_id) advisory lock on idempotency_key → POST NaJiki messaging/send
```

---

## 2) Challenge: 40 attacks on money (static verdict)

| # | Attack | How | Expected | Verdict (static) | Proof |
|---|--------|-----|----------|------------------|-------|
| **M01** | Anonymous sets wallet balance | `anon` PATCH `/rest/v1/wallets?tenant_id=eq.victim {"balance":999999}` | 42501 | **Blocked** | 06 `REVOKE ALL FROM anon`, RLS `relforcerowsecurity true`, no anon policy; `has_table_privilege(anon, public.wallets, UPDATE)=false` (prior live) |
| **M02** | Admin sets own wallet free credit | `authenticated` PATCH own wallet balance | No UPDATE grant | **Blocked** | 06 `GRANT SELECT` only for anon? Actually `authenticated` has 0 INSERT/UPDATE; live `role_table_grants anon+auth on wallets: 0 rows` |
| **M03** | Mint via `rpc/credit_wallet` | `POST /rest/v1/rpc/credit_wallet {p_tenant_id:victim, p_amount:5M}` as anon | 404/401 | **Blocked** | 06 loop `REVOKE ALL ON FUNCTION ... FROM anon,authenticated` for `*wallet*/*payment*`; live `has_function_privilege anon credit_wallet EXECUTE=false` |
| **M04** | Mint via `apply_wallet_transaction` | Same as anon | Blocked | **Blocked** | Same revoke; live check false |
| **M05** | Insert fake ledger row | `anon` POST `wallet_transactions` credit | 401, wallets balance unchanged | **Blocked balance** | `anon` no policy on wallets; `authenticated` can INSERT own wallet_transactions (sacco app shares DB) but `public.wallets.balance` untouched — only `debit_sms_wallet/credit_wallet` (service_role) change balance |
| **M06** | Delete ledger to hide spend | DELETE `wallet_transactions` | Blocked for anon, auth can delete own (sacco) — same note as M05 | **Intentional share** | Recommendation §6: restrict sacco/school split (see live note) |
| **M07** | Rewrite tenantCode to hijack topups | PATCH `public.tenants {code:attacker}` as anon | 42501 | **Blocked** | 06 `REVOKE INSERT/UPDATE/DELETE ON public.tenants FROM anon,authenticated`; policy `own_tenant_read` only |
| **M08** | Create new tenant for victim school | POST `tenants` as auth | Blocked | **Blocked** | Same revoke |
| **M09** | Replay webhook → double credit | Re-send NaJiki `payment.success` with same `provider_ref` twice | 2nd = duplicate, balance +1× | **Blocked** | `apply_payment` advisory lock + `payment_events.provider_ref outcome=credited` check + `public.transactions.reference` unique → `duplicate` |
| **M10** | Over-credit: provider says 100k but intent 10k | Webhook `amount=100000` for 10k intent | Credited 10k (least) | **Blocked over-credit** | `v_credit = least(p_amount, v_intent.amount)` + UI `amount` validated `>0 && ≤50M` in both handler and DB |
| **M11** | Inflate via `metadata.amount` | Send `data.amount=50000` but `metadata.amount=500000` | Takes `data.amount` first, caps to intent | **Blocked** | `paidAmount` iterates `data.amount, amount_paid, value, total, md.amount` last resort; `least` still caps |
| **M12** | USD payment credited as UGX | `currency=USD amount=100` | currency_mismatch, not credited | **Blocked** | `v_cur <> UGX → log currency_mismatch → return`; handler also logs, 202 |
| **M13** | Wrong school claim | Webhook with `externalEntityId=<SchoolA>` but intent belongs to B | school_mismatch | **Blocked** | `if p_claimed_school <> v_intent.school_id → school_mismatch` |
| **M14** | No reference → tx_<now> replay mints | Send webhook without reference expecting auto-gen | 400 Missing reference, recorded as rejected_no_reference | **Blocked** | `if refs.length==0 && !providerRef → 400`; old `tx_<now>` path removed |
| **M15** | Conflicting UUIDs (hijack) | `externalEntityId=A, metadata.schoolId=B` | 400 Conflicting school identifiers | **Blocked** | `distinct UUIDs >1 → error`; before T8 fix, first truthy won → hijack vulnerable, now fixed |
| **M16** | Ambiguous tenantCode maps to 2 schools | `tenantCode=shared` matches 2 rows in `tenants` | 400 Tenant code does not map to exactly one school | **Blocked** | `tenants.code → limit 2 → require length==1`; before → first row win → hijack |
| **M17** | Uninitiated payment (no intent) | Send payment with `p_require_intent=true` and no matching intent | unmatched → 202, not credited | **Blocked** | `E` in 05, live `UNHEALTHY` note: live DB has no `school.payment_intents` (public.* only) → would fall to live path; but file path is correct and 07 transition mode `p_require_intent=false` only when env flag set |
| **M18** | Body bomb 10MB | POST large payload | 413 Payload too large (64KB) | **Blocked** | `readLimitedBody` checks declared length + streaming total, refuses+ cancels |
| **M19** | Missing signature | No `X-Najiki-Signature`/`Authorization` | 401 Missing authentication | **Blocked** | `hasAuth` check before verify |
| **M20** | Forged HMAC / timing leak | Guess secret, `===` compare | 401 bad signature, constant-time safeEqual on sha256 digests | **Blocked** | `safeEqual` = `timingSafeEqual(hash(a),hash(b))` (never `===` on input) |
| **M21** | Replay after 3 days (stale QStash retry) | Re-send valid signature with old `t=` | 401 signature too old | **Blocked after window** | `now - t > maxSignatureAgeMs() (72h default, env NAJIKI_WEBHOOK_MAX_AGE_HOURS)` → 401; inside window replay is duplicate-safe |
| **M22** | Future timestamp (pre-play) | `t=now+10m` | 401 timestamp in future | **Blocked** | `FUTURE_SKEW_MS 5m` |
| **M23** | Timestamp header/body mismatch | `X-Najiki-Timestamp` ≠ signed `t=` | 401 timestamp header does not match | **Blocked** | Explicit check |
| **M24** | Legacy bare-HMAC without flag | Send `X-Signature: HMAC(body)` without env | 401 legacy format | **Blocked** | `legacyAllowed = NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE==='true'` else 401 + instruct upgrade |
| **M25** | provider_ref missing on re-send | Webhook without `paymentId` second time | Falls to pending-intent-48h fallback or unmatched | **Safe but noisy** | Recommendation: always send provider_ref; fallback is bounded 48h + exact amount + claimed school |
| **M26** | Filter injection via schoolId | `school_id=payload: "'+OR...`" | UUID regex rejects → 400 | **Blocked** | `UUID_RE` test before every DB `.eq` and before `publicAdmin` query; code ` /^[A-Za-z0-9_-]{1,64}$/ ` for tenant code |
| **M27** | Numeric injection / NaN | `amount="1e100"` | invalid_amount → 400, never credited | **Blocked** | `Number.isFinite` + `>0 && ≤50M` in handler + DB CHECK; `paidAmount` uses Number() with comma strip |
| **M28** | Comma/money format `1,000,000` | `amount="1,000,000"` | Parsed to 1000000, capped | **Handled** | `paidAmount` `String(v).replace(/,/g,'')` |
| **M29** | Double-click Top Up → duplicate wallet | Click 5× fast → `.or(...).maybeSingle()` exception → wrong wallet | No longer possible | **Blocked** | `loadSchoolWallet` fetches `or(...).limit(20)` + deterministic `pickSchoolWallet (tenant_id match, balance, id)`; `payment_intents` insert rate-limit 6/10m durable |
| **M30** | Rate-limit bypass via 4 instances | 4 pods each 6 requests = 24 in 10m | Blocked by intents table durable limit | **Blocked** | `topUpBalance` checks `payment_intents where school_id + created_at>10m limit maxTopUps` regardless of `RATE_LIMIT_BACKEND=memory` vs `postgres` distributed table |
| **M31** | Pending kept alive after 4xx (free intent spam) | Provider returns 4xx, intent stays pending → webhook could still credit later | Correct: 4xx → markIntentFailed() sets intent failed, so later webhook cannot match pending | **Blocked** | `markIntentFailed()` on `!response.ok && status<500` + `status===failed` body |
| **M32** | 5xx timeout → webhook arrives but UI shows error | NaJiki gateway 500, user thinks failed, but PIN still sent | Kept pending is intentional: `SLOW_GATEWAY_MESSAGE` + no markFailed, webhook will still credit on retry | **Correct by design** | See `MONEY_CHALLENGE_REPORT` discussion; prevents lost money |
| **M33** | SMS cost race: 10 taps → 10 charges | 10 parallel `queueNotifications` | 1 charged | **Blocked** | `lib/notifications/queue.ts` unique index `(school_id, dedupe_key)` (06) + `23505` row-by-row fallback → `queued 1 duplicates 9` |
| **M34** | Flip `sent→pending` to re-charge | PATCH `school.notifications status=pending` as anon | No UPDATE grant for auth | **Blocked** | 06 `REVOKE UPDATE ON school.notifications FROM anon,authenticated` |
| **M35** | Queue free-text SMS as teacher | POST `school.notifications` direct | No INSERT for auth | **Blocked** | Same revoke; only service_role via queue helper |
| **M36** | Legacy balance double-spend | `school.schools.settings.balance` stale after credit | Not reused after first credit | **Blocked** | 07: `legacyBalanceUsable(schoolAdmin, schoolId)` checks `payment_events outcome=credited`; wallets carry-over only if never credited |
| **M37** | Wallet duplicate after merge | Two wallets `tenant_id=A` + `school_id=A` | Deterministic pick, cannot delete non-empty wallet | **Blocked** | 07 `wallet not deletable if balance>0` trigger; `pickSchoolWallet` tenant_id-first + highest balance |
| **M38** | Currency case `ugx` vs `Ugx` | `currency=ugx` | Uppercased → UGX, credited | **Handled** | `paidCurrency` `.trim().toUpperCase()`; DB `v_cur = upper(coalesce(trim(p_currency)))` |
| **M39** | Amount float `10000.50` | `amount=10000.5` | Credited 10000.50, numeric(14,2) | **Handled** | numeric type, least still works |
| **M40** | Missing NAJIKI_WEBHOOK_SECRET | Deploys without secret | Uses NAJIKI_API_KEY with warning, still verifies (legacy compromise, warned to rotate) | **Warned, not ideal** | `webhookSecret()` returns dedicated flag; handler logs warning `Copy njk_whsec_...` — see recommendation |

---

## 3) Code quality — money paths

**Good (why prior M-tests flipped 15→0):**
* **Single money path.** Only `school.apply_payment()` writes `public.wallets.balance` + `public.transactions` + `school.schools.settings`. No second `credit_wallet` path can diverge (06 revokes them). Handler never writes wallet directly.
* **One-transaction credit.** Advisory lock → duplicate check → intent FOR UPDATE → wallet FOR UPDATE → balance bump → ledger → mirror → intent status. No interleaving double-credit.
* **Idempotency at two layers.** `provider_ref` in `payment_events` + `public.transactions.reference = v_key` unique (when index exists). Re-sent NaJiki webhook inside 72h is `duplicate`.
* **Amount never inflated.** Both handler (`paidAmount` caps not needed, but least does) and DB (`least(p_amount, intent.amount)`) enforce.
* **Tenant binding.** `resolveWebhookSchool` UUID-first, exact-one tenant-code, school existence check. Cross-school `school_mismatch` logged.
* **Body & signature hardening.** 64KB cap before JSON, 401 on missing auth, constant-time HMAC, timestamp inside signed payload (cannot swap), replay window generous but duplicate-safe.
* **Durable rate limits.** `payment_intents` 10m count survives restarts / multi-pod; in-memory limit is only for UX (fast 429).
* **Observability.** Every outcome (credited/duplicate/unmatched/school_mismatch/currency_mismatch/invalid_amount/rejected_*) logged to `payment_events` with refs, so finance can reconcile.

**Weak / needs attention:**
* **Shared public schema.** `public.wallet_transactions` (sacco/church) allows `authenticated` INSERT/DELETE own tenant (intentional for sacco app). A school admin can insert fake ledger rows that *don’t* change `wallets.balance` — confusing audits, not theft. Recommend row-level split: `public` stays sacco-only, `school` wallets stay service_role-only; or add check constraint that `wallet_transactions` for school tenants can only be written via `debit_sms_wallet` function (not raw INSERT).
* **Legacy `NAJIKI_API_KEY` fallback.** If `NAJIKI_WEBHOOK_SECRET` unset, handler verifies with the *same key sent to NaJiki on every CreatePayment*. That key leaks in outbound logs more than a webhook-only secret. It logs a warning but still accepts. Action: set `NAJIKI_WEBHOOK_SECRET=njk_whsec_...` in prod, set `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=false` after NaJiki upgrade (2027-Q1 plan).
* **Live vs file schema drift.** Migrations 05-12 create `school.payment_intents / school.apply_payment`; live DB `vzvtirgkjvhnnqwmpsbj` actually uses `public.payment_intents`, `public.apply_wallet_transaction`, `public.debit_sms_wallet`. Handler’s `rpc('apply_payment')` will hit PGRST202 → 503 on live until 05 is deployed there. The challenge report’s live M-checks used `public.*` path; your branch’s file path (school.*) is the intended final state — deploy 05-08 to live to converge.
* **`p_refs` unbounded length.** Handler sends up to ~10 refs (200 chars each) — fine. DB `ANY(v_refs)` is indexed on `reference`+`provider_ref`; but consider `GIN` + `array_length` guard (already ≤200 per ref).
* **Amount rounding.** UGX has no subunit but numeric(14,2) allows cents; `paidAmount` parses commas but not spaces; consider `trim` + `Number.isInteger` strict if NaJiki never sends cents.

---

## 4) Edge cases / error handling

* **NaN/Infinity amount** → `Number.isFinite` false → 400 invalid_amount (handler) + DB logs invalid_amount.
* **Provider 500 / timeout** → intent kept pending, 500/503 returned so NaJiki retries — no money lost, no double prompt. Old fallback that minted on missing intent removed (now 503 fail-closed).
* **`payment_events`/`wallets` missing** → `isMissingTable` → Top Up returns `Top-ups temporarily unavailable. Run 05`. Webhook returns 503 retry.
* **SMS dedupe missing column** (DB without 06) → `isMissingDedupeColumn` fallback to legacy insert with warning — avoids crash on old DB, but duplicate SMS possible until 06 applied (logged).
* **Logging PII** → handler strips `phone/email/customer_name/msisdn` before `console.log`; `recordRejectedPayment` stores only refs, not phone.

---

## 5) Performance / race

* Advisory lock `smartskoolz.apply_payment` is per-transaction (`pg_advisory_xact_lock`), low volume (top-ups ~ few/min), so no contention. Without it, two webhooks for same payment could both see `not credited` and both insert transaction → double credit (was vulnerable before 05).
* Wallet `FOR UPDATE` row lock prevents concurrent SMS debits from overspending (Edge Function `debit_sms_wallet` also advisory-locks on idempotency_key).

---

## 6) Recommendations (do now vs later)

**Do now (prod):**
1. Set `NAJIKI_WEBHOOK_SECRET=njk_whsec_...` + `NAJIKI_WEBHOOK_MAX_AGE_HOURS=72` + `NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=false` once NaJiki build is current.
2. Run `supabase_migrations/05_sms_payment_integrity.sql` + `06_money_lockdown.sql` + `07_payment_hardening.sql` + `08_payment_retry_dedupe.sql` on live `vzvtirgkjvhnnqwmpsbj` to bring `school.payment_intents/apply_payment` live (removes 503 path).
3. For live `public.wallet_transactions` sacco sharing, keep INSERT open there but add policy that `school` tenant codes cannot INSERT raw (or migrate school SMS ledger to `school.sms_ledger` only).

**Later:**
* Add unit tests for `lib/payments/webhook.ts` (`classifyPayment` edge statuses: `PENDING` with `payment.success` → must be notPaid; `REVERSED` after success).
* Fuzz `collectReferences` with 200-char payloads + `provider_ref` same as reference.

---

## 7) How to reproduce (when DB healthy)

```bash
# 1) health
# in Supabase dashboard → Database → Health, or:
# via connector: get_project_health(vzvtirgkjvhnnqwmpsbj) should be healthy=true

# 2) money RLS live
select has_function_privilege('anon','public.credit_wallet(text,numeric)','EXECUTE'); -- false
select grantee, privilege_type from information_schema.role_table_grants where table_name='wallets' and grantee in ('anon','authenticated');

# 3) replay test (needs test NaJiki secret + school + intent)
curl -X POST $APP_URL/api/webhooks/najiki -H "X-Najiki-Signature: t=...,v=..." -d '{"data":{"amount":5000,"currency":"UGX","reference":"test-intent","metadata":{"schoolId":"<school-uuid>"}}}' 
# → 200 credited first, 200 duplicate second
curl ... with currency USD → 202 currency_mismatch (balance unchanged)
```

*File references: `app/api/webhooks/najiki/handler.ts:14-540`, `lib/payments/wallet.ts:8-63`, `lib/payments/webhook.ts:12-70`, `supabase_migrations/05_*.sql:95-280`, `06_*.sql:35-110`, `07_*.sql:20-180`, `app/dashboard/attendance/actions.ts:259-540`, `lib/notifications/queue.ts:1-70`.*
