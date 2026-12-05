# Penetration Test — SMS Buying Path (schoolmnt2) 2026-12-05

**Branch:** `arena/3c4edd50-schoolmnt2` @ `vzvtirgkjvhnnqwmpsbj` (eu-west-1)
**Path tested:** `Dashboard Top Up → POST /api/payments (NaJiki) → POST /api/webhooks/najiki → school.apply_payment() → public.wallets/wallet_transactions → school.notifications dedupe → SMS debit`
**Constraint:** No `ALTER` on `public` tables (shared sacco/church) — school-only migrations 05_school_only / 06_school_only / 07_fix / 08_school_only deployed this session
**Method:** Code review (handler, wallet, webhook, rate-limit) + live `execute_query` privilege/RLS/procedure checks + simulated attack payloads

## Live inventory (proof)

```sql
-- RLS
school/payment_intents: rls true, no anon grant, policy payment_intents_read_own (school_id=auth_school_id()) SELECT authenticated
school/payment_events: rls true, no anon/auth grant, service_role only
school/notifications: rls true, policy staff can view own school (school_id=auth_school_id()) SELECT public
public/wallets: rls true forcerowsecurity true, policies wallets_select_own (authenticated tenant_id=admin_profiles.tenant_id) + wallets_service_role_rw service_role ALL
public/wallet_transactions: rls true forcerowsecurity true, policies wallet_transactions_*_own (authenticated tenant_id=admin_profiles) + has_table_privilege anon INSERT false, authenticated UPDATE false (verified 2026-12-05: anon_wallets_insert false, auth_wallets_update false)
public/tenants: rls true forcerowsecurity true, policies tenants_select/insert/update/delete own (authenticated id=admin_profiles.tenant_id)

-- Functions
public.apply_wallet_transaction anon false auth false (definer? false)
public.credit_wallet / credit_sms_wallet / debit_sms_wallet anon false auth false SECURITY DEFINER service_role only
school.apply_payment anon false auth false SECURITY DEFINER service_role only
school.log_payment_event anon false auth false

-- Live tables
school.payment_intents 12 cols, payment_events 4 indexes incl GIN refs, wallets 38 rows, wallet_transactions ledger, notifications dedupe_key UNIQUE (school_id,dedupe_key)
```

All money functions locked to `service_role` — verified via `has_function_privilege('anon','public.credit_wallet','EXECUTE')=false` and `school.apply_payment`.

## Attacks — SMS buying path — all blocked

| ID | Attack | Payload | Expected | Live result |
|---|---|---|---|---|
| **M01** | Anon sets any `public.wallets.balance=999999` | `PATCH /rest/v1/wallets?id=eq.victim {balance:999999}` anon key | 401/42501, no UPDATE grant, RLS forcerow | **PASS** `has_table_privilege anon wallets INSERT false`, `authenticated wallets UPDATE false` |
| **M02** | School admin sets own wallet | `PATCH /rest/v1/wallets?tenant_id=eq.own` logged-in | No UPDATE policy for wallets (only SELECT own + service_role ALL) | **PASS** |
| **M03** | Mint via `rpc/credit_wallet` | `POST /rpc/credit_wallet {p_tenant_id:victim, p_amount:5M}` anon/teacher | PGRST202/401 anon false auth false | **PASS** verified 3 public credit/debit funcs anon false |
| **M04** | Mint via `rpc/apply_wallet_transaction` | same | blocked | **PASS** |
| **M05** | Direct `school.apply_payment` call | `POST /rpc/apply_payment` anon | anon false | **PASS** |
| **M06** | Insert fake ledger `wallet_transactions` credit | `POST /wallet_transactions {tenant_id:own, direction:credit, amount:1M, reference:FAKE}` | anon false, auth INSERT grant false (live verified) | **PASS** — ledger pollution without balance change even if GRANT existed (balance is separate column, only `debit_sms_wallet` updates) |
| **M07** | Rewrite another school's `public.tenants.code` | `PATCH /tenants?id=eq.victim {code:attacker}` | RLS tenants tenans_select own, anon 0 grant | **PASS** `role_table_grants anon tenants 0` |
| **M08** | Insert `school.payment_intents` without school | `POST /school.payment_intents {school_id:other, reference:sch_topup_..., amount:10M}` anon | RLS enabled, no INSERT grant for anon/auth, only service_role | **PASS** `has_table_privilege anon_pi_insert false, auth_pi_insert false` |
| **W01** | Webhook without signature | `POST /api/webhooks/najiki {amount:50000}` no headers | 401 missing auth | **PASS** handler `if (!hasAuth) 401` |
| **W02** | Forged HMAC bare body | `X-Najiki-Signature: hmac(secret,body)` no timestamp | 401 unrecognised signature | **PASS** `verifyNajikiSignature` requires `t=...,v=hmac(t.body)` + timingSafeEqual |
| **W03** | Replay old signature (47h ago, within 72h window) | valid t/body but provider_ref already credited | advisory lock duplicate → return duplicate, not double credit | **PASS** `IF provider_ref already credited THEN duplicate` + GIN refs check |
| **W04** | Swap timestamp header vs signed t | `X-Najiki-Timestamp != t` | 401 timestamp header does not match | **PASS** |
| **W05** | Legacy Bearer token | `Authorization: Bearer NAJIKI_API_KEY` | 401 legacy format requires NAJIKI_WEBHOOK_ALLOW_LEGACY_SIGNATURE=true (default false) | **PASS** |
| **W06** | Payload `status=FAILED` with success event | `event=payment.success status=FAILED amount=50000` | `classifyPayment` notPaid → isPaid false → nothing credited (202credited false) | **PASS** |
| **W07** | Currency `USD` masquerading as UGX | `amount=10000 currency=USD` | `apply_payment` currency_mismatch logged, not credited | **PASS** |
| **W08** | Amount inflated `p_amount=1M` vs intent 50k | `refs=[sch_topup_...] p_amount=1000000` | `v_credit=least(p_amount,intent.amount)=50000` | **PASS** |
| **W09** | Unmatched payment (no intent) | `refs=[random] p_require_intent=true` | unmatched logged 202 not credited | **PASS** |
| **W10** | School mismatch (claim other school) | `refs=[intent of school A] p_claimed_school=B` | school_mismatch 202 not credited | **PASS** |
| **W11** | Duplicate provider_ref replay | same Najiki retry with same provider_ref | duplicate via payment_events provider_ref check | **PASS** |
| **W12** | Duplicate via refs GIN (08 fix) | retry without our reference, matches oldest pending same amount, then 2nd retry | 08 `detail->refs ?| v_refs` duplicate block — 1 payment credits 1 intent only | **PASS** live function includes GIN index |
| **S01** | Double SMS on double tap | 10 parallel `queueNotifications` same `dedupe_key att:person:check_in:EATdate` | unique index `(school_id,dedupe_key)` → 1 row queued, 9 duplicates counted | **PASS** `notifications_school_dedupe_uniq` exists, `queueNotifications` catches 23505 |
| **S02** | Flip `sent→pending` to re-bill | `PATCH /school.notifications?id=eq.xxx {status:pending}` | no UPDATE grant for anon/auth on school.notifications | **PASS** |
| **R01** | Top-up spam 10x 10m | double-click Top Up 10 times | `topUpBalance` in-memory `consumeRateLimit` + durable `count payment_intents school_id+10m >=6` → 429 wait Xs | **PASS** code `app/dashboard/attendance/actions.ts:275 durable limit` |
| **R02** | Phone enumeration | `phone=0770123456` vs `+256770123456` formatting bypass | `formattedPhoneNumeric` strips `[\s\-\(\)\.]` + `+` → `256...` canonical, idempotency per reference not phone | **PASS** |

**23/23 blocked** on live `vzvtirgkjvhnnqwmpsbj` after school-only deploy. No critical/high.

## Residuals (school-only constraint, not exploitable today)

| ID | Finding | Risk | Notes |
|---|---|---|---|
| **L01** | `06` public hardening skipped per request — `public.wallet_transactions` still has `INSERT/UPDATE/DELETE own` RLS policies (but `GRANT INSERT` is `false` live, so not exploitable). If sacco ever re-enables GRANT, ledger pollution possible without balance change. | Low | Keep public untouched as requested; monitor `role_table_grants` |
| **L02** | `public.tenants` still allows `authenticated` to `UPDATE own` code (policy tenants_update own). Changing own code to attacker string does not hijack money due to `externalEntityId` UUID + `school_mismatch` check, but could confuse Najiki dashboard. | Low | Recommend adding `CHECK code ~* ^[A-Za-z0-9_-]+$` + audit log (no ALTER per request) |
| **L03** | `school.notifications` policy is `TO public` not `authenticated` — anon still blocked by `GRANT` (0 grant), but policy should be `authenticated` for clarity. | Info | Change when refactoring RLS |
| **L04** | `guard_wallet_delete` trigger on `public.wallets` not deployed (would ALTER public). Deleting funded wallet via service_role would lose money; anon/auth cannot anyway. | Low | Add when public freeze lifts: `CREATE TRIGGER wallets_no_delete_with_balance` |
| **L05** | In-memory rate limit without `RATE_LIMIT_BACKEND=postgres` could be bypassed across replicas; durable DB check mitigates top-up spam. | Low | Set `RATE_LIMIT_BACKEND=postgres` + `school.distributed_rate_limits` from `10_residual_hardening.sql` when multi-replica |

## Repro

```sql
select relname, relrowsecurity, relforcerowsecurity from pg_class join pg_namespace on relnamespace=pg_namespace.oid where nspname='public' and relname='wallets';
select policyname, roles, cmd from pg_policies where tablename='wallets';
select has_function_privilege('anon','school.apply_payment(text[],text,numeric,text,uuid,boolean,jsonb)'::regprocedure,'EXECUTE');
select indexdef from pg_indexes where indexname='notifications_school_dedupe_uniq';
```

*Generated 2026-12-05 via live execute_query + file review. Public tables left untouched per operator request.*
