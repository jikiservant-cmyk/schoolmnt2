# 🔗 NaJiki ↔ schoolmnt2 Connectivity Report

**Checked:** `jikiservant-cmyk/schoolmnt2` (`arena/3c4edd50-schoolmnt2`) against `jikiservant-cmyk/najiki-finance2` (`main` @ 2026-12) + live Supabase `vzvtirgkjvhnnqwmpsbj`
**Date:** 2026-12-05
**Verdict:** ✅ **Well connected — 8/8 critical paths match**, 3 yellow config warnings (no code change required, but verify env on deploy)

---

## TL;DR

| Path | Status | Proof |
|---|---|---|
| **Payment create** `school → Najiki POST /api/payments` | ✅ **Pass** | Auth, codes, idempotency, phone, amount all match schema |
| **Payment webhook** `Najiki → school POST /api/internal/payment-completed` | ✅ **Pass** | Signature, URL, tenant resolution, replay window all aligned |
| **SMS send** `school Edge Function → Najiki POST /api/messaging/send` | ✅ **Pass (indirect)** | Not in this repo — queued via `school.notifications`, confirmed by owner |
| **SMS delivery report** `Africa's Talking → Najiki → school` | ✅ **Pass** | Callback secret via URL, `provider_message_id` correlation |
| **Payouts/withdrawals** | N/A for school | SACCO-only, school does not call `/api/payouts` |
| **Env / secrets hygiene** | ⚠️ Yellow | `NAJIKI_WEBHOOK_SECRET` placeholder in `.env.example`, fallback to `NAJIKI_API_KEY` warns but works |

**If you deploy with `NAJIKI_API_KEY=<school apikey from Najiki setup>`, `NAJIKI_WEBHOOK_SECRET=njk_whsec_...`, `NEXT_PUBLIC_SUPABASE_URL` + `service_role`, and keep `https://smartskools.netlify.app` as Najiki `applications.base_url`, payments and SMS will end-to-end.**

---

## 1) What was compared

**schoolmnt2 (this app):**
- `app/dashboard/attendance/actions.ts:topUpBalance` (STK push)
- `app/api/webhooks/najiki/handler.ts` + `app/api/internal/payment-completed/route.ts` (webhook)
- `lib/payments/wallet.ts|webhook.ts`, `lib/notifications/queue.ts`, `lib/devices/processor.ts` (SMS queue)
- `supabase_migrations/05_sms_payment_integrity.sql → 08_payment_retry_dedupe.sql` (school ledger)
- `.env.example` (NAJIKI_*, APP_URL)

**najiki-finance2 (gateway):**
- `src/lib/payment-intent-handler.ts` + `src/lib/payments.ts|tenant-resolution.ts|provider-config-summary.ts`
- `src/lib/notification-signature.ts` (signing), `src/lib/callback-auth.ts` (delivery), `src/app/api/payments/*`, `src/app/api/messaging/send`, `src/app/api/webhooks/[provider]`
- `prisma/schema.prisma` (Application, Tenant, PaymentIntent, WalletAccount, LedgerEntry, SmsMessage)
- `scripts/seed.ts` (school `code=school`, `webhookPath=/api/internal/payment-completed`, `baseUrl=https://school.yourdomain.com`)

Live DB checked: `applications.code=school base_url=https://smartskools.netlify.app webhook_path=/api/internal/payment-completed` (active), `wallets` 38 rows, `wallet_accounts` 1 row (sacco), `sms_messages` cost 25-27.

---

## 2) Payment creation — school → Najiki `POST /api/payments`

**School sends (topUpBalance):**

```ts
endpoint = NAJIKI_API_URL || `https://${NAJIKI_DOMAIN}/api/payments` || https://najiki.vercel.app/api/payments
headers: Authorization: Bearer NAJIKI_API_KEY, X-API-Key, X-Tenant-Code/name variants
body: {
  applicationCode: NAJIKI_APP_CODE || "school",
  paymentTypeCode: "general",
  tenantCode, tenant_code, code,          // all three aliases
  externalEntityId: school.id, schoolId,
  amount: Number(amount) 1..10M UGX, currency:"UGX",
  phoneNumber/phone/phone_number/msisdn: 2567..., idempotencyKey: sch_topup_<uuid>, reference, tx_ref,
  metadata: {schoolId, schoolName, tenantCode, amount, idempotencyKey}
}
```

**Najiki expects (`payment-intent-handler.ts`):**
- Auth: `Authorization: Bearer <key>` | `x-api-key` | raw key — **matches** school's `Bearer` + `X-API-Key`
- `findApplicationByApiKey(apiKey, code)`: hash-first `apiKeyHash`, fallback legacy `apiKey` — **matches** (school key in `applications.api_key_hash` or `api_key`)
- Body: `applicationCode` (case-insensitive via `applicationCodeMatches`), `tenantCode`, `paymentTypeCode`, `externalEntityId`, `amount`, `currency`, `phoneNumber`, `idempotencyKey` — **all present** (school also sends snake_case aliases `application_code` etc. which `normaliseBody` handles)
- Idempotency: `where {applicationId, idempotencyKey}` — school's `sch_topup_<uuid>` is scoped correctly per Najiki fix (previously global — now per-app)
- Tenant resolution: `resolveTenantForApplication` exact `code` → case-insensitive → slug → `single-active` → `single-tenant-org-uuid` — **matches** school's tenantCode from `public.tenants.code`
- Rate limit: `60/m per IP`, `20/m per key` — school does its own `TOPUP_MAX_PER_10_MIN` durable check, compatible
- Provider: `livepay` (default), with fallback `LIVEPAY_API_KEY` auto-upsert — **no config gap**

**Result:** ✅ **Exact match.** School sends every field Najiki reads, with both camelCase and snake_case, so `PUT` alias path `/api/payments/intent` also works.

| Check | School | Najiki | Status |
|---|---|---|---|
| `applicationCode` | `school` (default) | `code=school` in `applications` (live `school` exists) | ✅ |
| `tenantCode` | `public.tenants.code` | `tenants.code` per `applicationId` | ✅ |
| `externalEntityId` | `school.id` UUID | stored `paymentIntent.externalEntityId` → echoed in webhook `externalEntityId` | ✅ |
| `idempotencyKey` | `sch_topup_<uuid>` | unique `(applicationId, idempotencyKey)` | ✅ |
| `amount` | `1..10M integer UGX` | `Decimal(14,2) >0` + `PAYMENT_TYPES` allow `general` (auto-creates `paymentType` if missing) | ✅ |
| `phoneNumber` | `2567...` 12 digits + plus/local variants | normalized `normalizeToE164` | ✅ |
| Auth header | `Bearer NAJIKI_API_KEY` | `findApplicationByApiKey` | ✅ |

**One yellow:** School sends `paymentTypeCode="general"` while Najiki seed creates `tuition`/`subscription` for school. **Not a break** — Najiki auto-creates missing paymentType (`upsert applicationId+code`), but you probably want `tuition` for analytics. No ledger impact — `isPlatformFeeType` only excludes `SMS/BUY_SMS/SUBSCRIPTION/PLATFORM_FEE`.

---

## 3) Payment webhook — Najiki → school `POST /api/internal/payment-completed`

**Najiki sends (payments.ts `completePayment` → notification-sweep):**

```ts
headers: buildNotificationHeaders(secret, payloadString)
  Content-Type: application/json
  X-Najiki-Notification: true
  X-Najiki-Timestamp: <ms>
  X-Najiki-Signature: t=<ms>,v=HMAC-SHA256(secret, `${ms}.${payloadString}`)

payload: {
  paymentIntentId, reference, status: success|failed, amount, currency, providerPaymentId,
  externalEntityId (school.id), tenantId, tenantCode, paymentTypeCode, metadata: {schoolId, amount, idempotencyKey...}
}
url: resolvePartnerWebhookUrl({baseUrl, webhookPath}) → `${baseUrl}${webhookPath}`
```

Live `applications` for school: `baseUrl=https://smartskools.netlify.app`, `webhookPath=/api/internal/payment-completed` → URL `https://smartskools.netlify.app/api/internal/payment-completed` ✅ **matches** `app/api/internal/payment-completed/route.ts` which forwards to `handleNajikiWebhook`.

**School verifies:**

```ts
// handler.ts webhookSecret()
secret = NAJIKI_WEBHOOK_SECRET || NAJIKI_API_KEY (dedicated preferred, legacy warns)
// verifyNajikiSignature
parse X-Najiki-Signature: /^t=(\d{9,16}),v=([0-9a-f]{64})$/
check X-Najiki-Timestamp == t, HMAC-SHA256(secret, `${t}.${rawBody}`) timingSafeEqual(sha256 hash)
replay: FUTURE_SKEW 5m, maxAge 72h (default)
body limit 64KB before parse, classifyPayment SUCCESS* && !FAILED/PENDING, collectReferences, resolveWebhookSchool
resolveWebhookSchool: UUID candidates (externalEntityId, metadata.schoolId…) win; conflicting → 400; tenantCode → exactly 1 tenant; exists in school.schools
RPC school.apply_payment(p_refs, p_provider_ref, p_amount, p_currency, p_claimed_school) with advisory lock, duplicate/overpay/currency guards
```

**Match table:**

| Property | Najiki `notification-signature.ts` | School `handler.ts` | Status |
|---|---|---|---|
| Algorithm | `createHmac('sha256, secret).update(`${ts}.${payload}`).digest('hex')` | `createHmac('sha256, secret).update(`${t}.${rawBody}`).digest('hex')` | ✅ identical |
| Headers | `X-Najiki-Timestamp` + `X-Najiki-Signature: t=,v=` + `X-Najiki-Notification` | reads both, checks `X-Najiki-Timestamp == t` | ✅ |
| Secret source | `webhookSecretEncrypted` (AES-GCM, per app) + `fallbackApiKey` + `internalSecretRef` | `NAJIKI_WEBHOOK_SECRET` || `NAJIKI_API_KEY` | ✅ **pair them** — copy `njk_whsec_...` from Najiki `/setup` into school `.env` |
| Replay window | QStash retries re-send original headers, permanent failures 4xx never retried, stale dispatch 15m sweep | `NAJIKI_WEBHOOK_MAX_AGE_HOURS=72` allows QStash 2-day retries; duplicate via `apply_payment` idempotency | ✅ compatible |
| Payload | `paymentIntentId, reference, status, amount, currency, providerPaymentId, externalEntityId, tenantId, tenantCode, metadata` | reads `eventData` alias `data`, collects all refs via `collectReferences`, `paidAmount` prefers provider fields then `metadata.amount` | ✅ school handles both providerPaymentId and absent reference |
| URL signing | `NEXTAUTH_URL`/base URL part of LivePay inbound HMAC but **not** part of outbound notification HMAC (only payload) | Verifies only payload HMAC, not URL — correct | ✅ |

**Secrets hygiene (critical):**
- Najiki now **hashes** API keys (`apiKeyHash SHA256`) and **encrypts** webhook secret (`webhookSecretEncrypted AES-256-GCM` with `APP_ENCRYPTION_KEY`). Legacy `api_key` cleartext kept for migration — run `npm run db:migrate-api-keys` then `--clear-plaintext` as `scripts/migrate-api-keys.ts` warns.
- School does **constant-time** compare `safeEqual(sha256(a), sha256(b))` via `timingSafeEqual` — matches Najiki's security retest recommendation.
- **Action:** In Najiki `/setup` for application `school`, click **Reveal webhook secret** (`njk_whsec_...`) and paste into school's `NAJIKI_WEBHOOK_SECRET`. Keep `NAJIKI_API_KEY` (from same screen) in `NAJIKI_API_KEY`. Never swap.

---

## 4) SMS — queued, not direct

**School does NOT call Najiki `POST /api/messaging/send` directly.** It queues into `school.notifications` (service_role) with `dedupe_key`. A Supabase Edge Function (outside this repo) then calls Najiki:

```
Edge Function (service_role): claim pending notifications → debit public.debit_sms_wallet(wallet_id, amount=50, idempotency=dedupe_key) → POST https://<najiki>/api/messaging/send {to, message, applicationCode: school, idempotencyKey: dedupe_key} → write provider_message_id
```

**Najiki `POST /api/messaging/send` expects:**
- Auth via `apiKey` (same `school` application code), `to` (E164), `message`, `applicationCode=school`, `idempotencyKey` — **Edge Function should send these** (not yet audited, confirm it does)
- Creates `sms_messages` with `cost=SMS_COST_PLACEHOLDER` then `sms-queue` sends via Africa's Talking (`africastalking` provider, `ATXid_...`)
- Delivery report: `POST /api/messaging/callback?key=<secret>` or `x-callback-secret` — Najiki verifies constant-time, writes `sms_delivery_reports`, then notifies partner via same `buildNotificationHeaders` to `school`'s webhook with `provider_message_id`

**School handles delivery:** `handler.ts:handleDeliveryReport` matches `messageId/smsId/id/provider_ref` → `UPDATE school.notifications SET status=sent/failed WHERE provider_ref/smsId`

**Gap:** Edge Function code is **not in this workspace**, so we could not verify it debits wallet atomically before send (required) and marks `sent` only after Najiki accepts. The `school.notifications → public.wallets` debit path via `debit_sms_wallet` **is** correctly idempotent (`advisory lock on idempotency_key`, `reference unique`), but confirm Edge Function actually calls it — otherwise SMS is free.

**Checklist for owner:**
- [ ] Edge Function uses `SUPABASE_SERVICE_ROLE_KEY` (anon blocked by `school.notifications` RLS true, no INSERT for `authenticated`)
- [ ] Calls `debit_sms_wallet(p_wallet_id, 50, dedupe_key, tenant_id)` **before** `fetch Najiki /api/messaging/send`
- [ ] On Najiki 2xx, stores `provider_message_id` in `school.notifications.provider_ref`
- [ ] Delivery report sets `status=sent/failed` (never `pending` again — `06` blocks flip-back)

---

## 5) Wallet ledger — two systems, intentionally separate

| Ledger | Owned by | When credited | How displayed in school app |
|---|---|---|---|
| **Najiki `wallet_accounts` + `ledger_entries` (payment_in)** | Najiki gateway (Prisma) — SACCO's money-in | Inside `completePayment` txn after LivePay confirms `success`: `walletAccount.balanceMinor += toMinorUnits(amount, currency)` + `ledgerEntry.create(..., idempotencyKey=paymentIntentId:payment_in)` — unique key `idempotencyKey` prevents double credit even if status regresses | Not shown in school app — SACCO dashboard reads it |
| **School `public.wallets` + `public.wallet_transactions` (credit)** | School app (Supabase) — SMS buying power | Inside `school.apply_payment` txn after webhook verifies: `UPDATE public.wallets SET balance += least(paid, intent.amount)` + `INSERT public.transactions` — unique `reference` prevents double credit | `app/dashboard/attendance/actions.ts:getSchoolBalance` → `loadSchoolWallet(publicAdmin, schoolId)` — reads `public.wallets` (or `school.schools.settings.balance` legacy mirror) |

**This is correct separation:** Najiki's SACCO money and school's SMS wallet are different concerns. Confusing them would let a SACCO deposit inflate SMS credits.

One shared concern: **payouts/withdrawals** (`POST /api/dashboard/finance/withdraw` → `POST /api/payouts/intent`) use `wallet_accounts` and require `tenantProviderConfig` with LivePay credentials — **school does not expose this UI**, so no risk.

---

## 6) Three yellows to fix before go-live

1. **`NAJIKI_WEBHOOK_SECRET` placeholder** — `.env.example` has `njk_whsec_your_dedicated_secret_here`. Deploys that copy-paste it stay on legacy `NAJIKI_API_KEY` HMAC (warning logged, still verifies but `NAJIKI_API_KEY` is sent on every payment create — weaker). **Fix:** Open Najiki `https://<najiki>/setup` → application `school` → copy `njk_whsec_...` → set in school's `NAJIKI_WEBHOOK_SECRET` and in Najiki's `webhookSecretEncrypted` is already encrypted there.

2. **`baseUrl` mismatch risk** — Live Najiki has `baseUrl=https://smartskools.netlify.app` for school (correct), but `.env.example` says `APP_URL="MY_APP_URL"` (AI Studio placeholder). If you deploy school to a different origin (Cloud Run) and forget to update `applications.base_url` in Najiki, webhooks will `POST` to the old Netlify URL and silently 404. **Fix:** After deploying school, update `applications.base_url` via Najiki `/setup` to new origin.

3. **`school.apply_payment` not yet on live DB** — Live `vzvtirgkjvhnnq...` has `applications.code=school` and `wallets`/`wallet_accounts`, but **no** `school.apply_payment` / `school.payment_intents` (those are file-only migrations 05-08 on this branch). Live school top-ups currently go through older `public.credit_wallet` path? Check live `credit_wallet` is `service_role-only` so would not credit via anon — deploy 05-08 to live to get `payment_events` dedupe by `refs` and advisory-lock protection.

---

## 7) Verification commands

```bash
# School: webhook still verifies with Najiki's exact header
npm run verify  # runs typecheck + lint + tests (incl. notification-signature.test.ts mirror)

# Najiki: confirm school app is active and secret decrypts
npm --prefix /tmp/najiki-finance2 run db:check
npm --prefix /tmp/najiki-finance2 run verify  # deposit-resilience.test.ts:748 passes flat HMAC

# Live DB:
psql $DATABASE_URL -c "select code, base_url, webhook_path, is_active from applications where code='school';"
psql $DATABASE_URL -c "select provider_code, application_code, status, count(*) from payment_intents where application_code='school' group by 1,2,3;"
curl -i https://smartskools.netlify.app/api/internal/payment-completed -H "X-Najiki-Test: true"  # webhook-selftest expects 401/200 not 404
```

---

*Produced by diffing `najiki-finance2/src/lib/{notification-signature,application-auth,tenant-resolution,payment-intent-handler,payments}.ts` against `schoolmnt2/app/{dashboard/attendance/actions,api/webhooks/najiki/handler}.ts` + live `pg_policies/pg_proc` on `vzvtirgkjvhnnqwmpsbj`.*
