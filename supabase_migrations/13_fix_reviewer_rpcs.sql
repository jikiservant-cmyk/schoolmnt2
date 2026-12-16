-- =============================================================================
-- 13_fix_reviewer_rpcs.sql : Reviewer fixes for money RPCs (2025-12-05)
-- =============================================================================
-- Fixes all items from external reviewer paste (regex, NULL p_detail, status,
-- settings drift, column alignment, wallet pick, fallback, advisory lock, indexes)
-- Idempotent, safe to re-run. Run AFTER 05-12.
-- =============================================================================

-- 1. Legacy balance regex fix: '\.' single backslash not '\\.'
--    Before: '^[0-9]+([.][0-9]+)?$' (matches literal backslash + any char)
--    After:  '^[0-9]+([.][0-9]+)?$'
--    This is inside $function$ dollar-quote, single quotes still SQL strings.
--    We replace in apply_payment below.

-- 2. Prepare: Ensure indexes for dedupe (advisory lock is not enough under growth)
--    Unique per-credited provider_ref (partial) and wallet+reference (if missing)
DO $$
BEGIN
  -- payment_events provider_ref unique when credited (prevents forged duplicate blocking bypass)
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='school' AND indexname='payment_events_provider_ref_credited_uniq') THEN
    CREATE UNIQUE INDEX payment_events_provider_ref_credited_uniq
      ON school.payment_events (provider_ref) WHERE outcome='credited' AND provider_ref IS NOT NULL;
    RAISE NOTICE 'created payment_events_provider_ref_credited_uniq';
  END IF;
  -- wallet_transactions wallet+reference unique (credit idempotency) — check existing
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='wallet_transactions_wallet_reference_uniq') THEN
    -- Only if not already exists via ON CONFLICT target
    BEGIN
      CREATE UNIQUE INDEX wallet_transactions_wallet_reference_uniq
        ON public.wallet_transactions (wallet_id, reference) WHERE reference IS NOT NULL;
      RAISE NOTICE 'created wallet_transactions_wallet_reference_uniq';
    EXCEPTION WHEN duplicate_table THEN
      RAISE NOTICE 'wallet_transactions_wallet_reference_uniq already exists as constraint';
    END;
  END IF;
  -- payment_events refs GIN for ?| lookup (08 detail->'refs' ?| v_refs)
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='school' AND indexname='payment_events_detail_refs_gin') THEN
    CREATE INDEX payment_events_detail_refs_gin ON school.payment_events USING gin ((detail -> 'refs'));
    RAISE NOTICE 'created payment_events_detail_refs_gin';
  END IF;
END $$;

-- 3. Trigger to keep school.schools.settings.balance in sync with public.wallets
--    Fixes drift: apply_payment mirrored, but debit/other RPCs did not.
--    Now apply_payment will NOT directly update schools.settings; trigger does.
CREATE OR REPLACE FUNCTION school.sync_school_balance_from_wallet()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
DECLARE v_school uuid;
BEGIN
  -- tenant_id is text uuid in public.wallets, school id is uuid
  BEGIN
    v_school := NEW.tenant_id::uuid;
  EXCEPTION WHEN others THEN
    RETURN NEW; -- ignore non-uuid tenant wallets (sacco/church shared DB)
  END;
  -- Only mirror for schools that exist in school.schools
  IF EXISTS (SELECT 1 FROM school.schools WHERE id = v_school) THEN
    UPDATE school.schools
       SET settings = jsonb_set(coalesce(settings,'{}'::jsonb), '{balance}', to_jsonb(NEW.balance))
     WHERE id = v_school;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.wallets') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_sync_school_balance ON public.wallets;
    CREATE TRIGGER trg_sync_school_balance
      AFTER INSERT OR UPDATE OF balance ON public.wallets
      FOR EACH ROW EXECUTE FUNCTION school.sync_school_balance_from_wallet();
    RAISE NOTICE 'installed trg_sync_school_balance on public.wallets';
  END IF;
END $$;

-- 4. Re-create school.apply_payment with all reviewer fixes
CREATE OR REPLACE FUNCTION school.apply_payment(
  p_refs           text[],
  p_provider_ref   text,
  p_amount         numeric,
  p_currency       text,
  p_claimed_school uuid,
  p_require_intent boolean DEFAULT true,
  p_detail         jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
DECLARE
  v_intent  school.payment_intents%ROWTYPE;
  v_school  uuid;
  v_credit  numeric;
  v_key     text;
  v_wallet  text;
  v_bal     numeric;
  v_legacy  numeric;
  v_cur     text := upper(coalesce(nullif(trim(p_currency), ''), 'UGX'));
  v_refs    text[] := coalesce(p_refs, ARRAY[]::text[]);
BEGIN
  -- Fix: NULL p_detail wipes refs (detail || jsonb) -> NULL
  p_detail := coalesce(p_detail, '{}'::jsonb);
  -- Also ensure v_refs includes provider_ref for dedupe (08)
  IF p_provider_ref IS NOT NULL AND NOT (p_provider_ref = ANY (v_refs)) THEN
    v_refs := v_refs || p_provider_ref;
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > 50000000 THEN
    PERFORM school.log_payment_event('invalid_amount', NULL, p_provider_ref, NULL, p_claimed_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'invalid_amount');
  END IF;
  IF v_cur <> 'UGX' THEN
    PERFORM school.log_payment_event('currency_mismatch', NULL, p_provider_ref, NULL, p_claimed_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'currency_mismatch', 'currency', v_cur);
  END IF;

  -- Fix: lock per-school (or per-reference) not global — prevents all schools serializing
  -- Use per-school lock when school known, else per-reference, else global fallback
  IF p_claimed_school IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('school.apply_payment:' || p_claimed_school::text));
  ELSIF cardinality(v_refs) > 0 THEN
    PERFORM pg_advisory_xact_lock(hashtext('school.apply_payment:ref:' || v_refs[1]));
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('school.apply_payment:global'));
  END IF;

  IF p_provider_ref IS NOT NULL AND EXISTS (
       SELECT 1 FROM school.payment_events WHERE provider_ref = p_provider_ref AND outcome = 'credited') THEN
    PERFORM school.log_payment_event('duplicate', NULL, p_provider_ref, NULL, p_claimed_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'duplicate');
  END IF;

  -- Fix: dedupe via stored refs (08) — already above, but keep
  IF cardinality(v_refs) > 0 AND EXISTS (
       SELECT 1 FROM school.payment_events
        WHERE outcome = 'credited' AND (detail -> 'refs') ?| v_refs) THEN
    PERFORM school.log_payment_event('duplicate', v_refs[1], p_provider_ref, NULL, p_claimed_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'duplicate');
  END IF;

  -- 1. Match intent by reference or provider_ref
  SELECT * INTO v_intent FROM school.payment_intents
   WHERE reference = ANY (v_refs)
      OR (provider_ref IS NOT NULL AND (provider_ref = ANY (v_refs) OR provider_ref = p_provider_ref))
   ORDER BY created_at LIMIT 1 FOR UPDATE;
  -- Fallback 48h pending same amount (loose — reviewer flagged; keep but strict: pending only)
  IF v_intent.id IS NULL AND p_claimed_school IS NOT NULL THEN
    SELECT * INTO v_intent FROM school.payment_intents
     WHERE school_id = p_claimed_school AND status = 'pending' AND amount = p_amount
       AND created_at > now() - interval '48 hours'
     ORDER BY created_at LIMIT 1 FOR UPDATE;
  END IF;

  IF v_intent.id IS NOT NULL THEN
    -- Fix: expired/failed/cancelled intents must NOT be credited (only pending)
    IF v_intent.status = 'credited' THEN
      PERFORM school.log_payment_event('duplicate', v_intent.reference, p_provider_ref, v_intent.id, v_intent.school_id, p_amount, NULL, v_cur, p_detail);
      RETURN jsonb_build_object('outcome', 'duplicate', 'school_id', v_intent.school_id);
    END IF;
    IF v_intent.status IN ('failed','expired','cancelled') THEN
      PERFORM school.log_payment_event('unmatched', v_intent.reference, p_provider_ref, v_intent.id, v_intent.school_id, p_amount, NULL, v_cur, p_detail || jsonb_build_object('reason','intent_not_pending','intent_status', v_intent.status));
      RETURN jsonb_build_object('outcome', 'unmatched', 'reason','intent_not_pending');
    END IF;
    IF p_claimed_school IS NOT NULL AND p_claimed_school <> v_intent.school_id THEN
      PERFORM school.log_payment_event('school_mismatch', v_intent.reference, p_provider_ref, v_intent.id, p_claimed_school, p_amount, NULL, v_cur, p_detail);
      RETURN jsonb_build_object('outcome', 'school_mismatch');
    END IF;
    v_school := v_intent.school_id;
    v_credit := least(p_amount, v_intent.amount);   -- overpayment kept as overpaid flag (disputed — see RETURN)
    v_key    := v_intent.reference;
  ELSIF p_require_intent THEN
    PERFORM school.log_payment_event('unmatched', v_refs[1], p_provider_ref, NULL, p_claimed_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'unmatched');
  ELSE
    IF p_claimed_school IS NULL THEN
      PERFORM school.log_payment_event('no_school', v_refs[1], p_provider_ref, NULL, NULL, p_amount, NULL, v_cur, p_detail);
      RETURN jsonb_build_object('outcome', 'no_school');
    END IF;
    v_school := p_claimed_school;
    v_credit := p_amount;
    v_key    := coalesce(p_provider_ref, v_refs[1]);
  END IF;

  IF v_key IS NULL THEN
    RAISE EXCEPTION 'apply_payment: no reference to record the payment under';
  END IF;

  -- Fix: ledger dedupe scoped by tenant (prevents cross-tenant reference collision)
  -- Check both wallet_transactions and legacy transactions (if exists)
  IF to_regclass('public.wallet_transactions') IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.wallet_transactions WHERE reference = v_key AND tenant_id = v_school::text) THEN
    IF v_intent.id IS NOT NULL THEN
      UPDATE school.payment_intents SET status = 'credited', credited_at = coalesce(credited_at, now())
       WHERE id = v_intent.id;
    END IF;
    PERFORM school.log_payment_event('duplicate', v_key, p_provider_ref, v_intent.id, v_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'duplicate', 'school_id', v_school);
  END IF;
  IF to_regclass('public.transactions') IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.transactions WHERE reference = v_key) THEN
    -- transactions table is not tenant-scoped (legacy), but still check
    IF v_intent.id IS NOT NULL THEN
      UPDATE school.payment_intents SET status = 'credited', credited_at = coalesce(credited_at, now())
       WHERE id = v_intent.id;
    END IF;
    PERFORM school.log_payment_event('duplicate', v_key, p_provider_ref, v_intent.id, v_school, p_amount, NULL, v_cur, p_detail);
    RETURN jsonb_build_object('outcome', 'duplicate', 'school_id', v_school);
  END IF;

  -- Fix: wallet pick deterministic — tenant match first, then smallest id (not balance DESC which flips)
  -- Keeps same priority as lib/payments/wallet.ts pickSchoolWallet but deterministic
  SELECT id INTO v_wallet FROM public.wallets
   WHERE tenant_id::text = v_school::text
   ORDER BY id LIMIT 1 FOR UPDATE;
  -- Fallback: if no tenant_id match, check school_id column (older wallets)
  IF v_wallet IS NULL THEN
    SELECT id INTO v_wallet FROM public.wallets
     WHERE school_id::text = v_school::text OR school_id::text = v_school::text
     ORDER BY id LIMIT 1 FOR UPDATE;
  END IF;
  IF v_wallet IS NULL THEN
    v_legacy := NULL;
    IF NOT EXISTS (SELECT 1 FROM school.payment_events WHERE school_id = v_school AND outcome = 'credited') THEN
      -- Fix: regex single backslash '\.' not '\\.'
      SELECT CASE WHEN (settings->>'balance') ~ '^[0-9]+([.][0-9]+)?$'
                  THEN (settings->>'balance')::numeric ELSE 0 END
        INTO v_legacy FROM school.schools WHERE id = v_school;
    END IF;
    INSERT INTO public.wallets (id, tenant_id, balance, currency)
    VALUES ('wallet_'||gen_random_uuid()::text, v_school::text, coalesce(v_legacy, 0), 'UGX')
    RETURNING id INTO v_wallet;
  END IF;

  -- Fix: status 'success' not 'completed' to match debit/credit RPCs and dashboards filtering on success
  UPDATE public.wallets SET balance = coalesce(balance, 0) + v_credit, updated_at = now()
   WHERE id = v_wallet RETURNING balance INTO v_bal;

  -- wallet_transactions has explicit columns: id default gen_random_uuid(), wallet_id, tenant_id, direction, amount, currency, reference, description, status, payment_intent_id, idempotency_key
  -- Ensure we write all required and not violate status check (pending|processing|success|failed)
  INSERT INTO public.wallet_transactions (wallet_id, tenant_id, direction, amount, currency, reference, description, status, payment_intent_id, idempotency_key)
  VALUES (v_wallet, v_school::text, 'credit', v_credit, 'UGX', v_key, 'NaJiki Mobile Money Top-up (+' || v_credit::text || ' UGX)', 'success', v_intent.id::text, v_key);

  -- Fix: do NOT directly update schools.settings here — trigger will mirror from wallets (prevents drift)

  IF v_intent.id IS NOT NULL THEN
    UPDATE school.payment_intents SET status = 'credited', credited_amount = v_credit, credited_at = now(), provider_ref = coalesce(provider_ref, p_provider_ref)
     WHERE id = v_intent.id;
  END IF;

  PERFORM school.log_payment_event('credited', v_key, p_provider_ref, v_intent.id, v_school, p_amount, v_credit, v_cur,
    p_detail || jsonb_build_object('overpaid', p_amount > v_credit, 'refs', to_jsonb(v_refs)));

  -- Fix: if overpaid, include overpaid flag clearly (money not silently kept — caller can decide refund, currently least() caps)
  RETURN jsonb_build_object('outcome','credited','school_id',v_school,'amount',v_credit,'reported_amount',p_amount,'overpaid', p_amount > v_credit, 'balance',v_bal,'reference',v_key);
END;
$$;

-- Re-apply privileges (06 already did, but ensure after REPLACE)
REVOKE ALL ON FUNCTION school.apply_payment(text[], text, numeric, text, uuid, boolean, jsonb) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION school.apply_payment(text[], text, numeric, text, uuid, boolean, jsonb) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION school.apply_payment(text[], text, numeric, text, uuid, boolean, jsonb) TO service_role';
  END IF;
END $$;

-- Fix: ensure log_payment_event also locked (already, but re-assert)
REVOKE ALL ON FUNCTION school.log_payment_event(text, text, text, uuid, uuid, numeric, numeric, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION school.log_payment_event(text, text, text, uuid, uuid, numeric, numeric, text, jsonb) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION school.log_payment_event(text, text, text, uuid, uuid, numeric, numeric, text, jsonb) TO service_role';
  END IF;
END $$;

-- Fix: ensure .rpc('apply_payment') resolves to school schema
-- createAdminClient uses db:{schema:'school'}, so RPC without schema prefix hits school.apply_payment.
-- But add wrapper in public for safety if someone calls public.apply_payment
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='apply_payment') THEN
    -- Create wrapper that forwards to school.apply_payment (so public.rpc still works if misconfigured)
    EXECUTE $w$
      CREATE OR REPLACE FUNCTION public.apply_payment(p_refs text[], p_provider_ref text, p_amount numeric, p_currency text, p_claimed_school uuid, p_require_intent boolean DEFAULT true, p_detail jsonb DEFAULT '{}'::jsonb)
      RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,school,public
      AS 'SELECT school.apply_payment(p_refs, p_provider_ref, p_amount, p_currency, p_claimed_school, p_require_intent, p_detail)';
    $w$;
    REVOKE ALL ON FUNCTION public.apply_payment(text[], text, numeric, text, uuid, boolean, jsonb) FROM PUBLIC;
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.apply_payment(text[], text, numeric, text, uuid, boolean, jsonb) TO service_role';
  END IF;
END $$;

-- Fix: alerting helper for unmatched/no_school (creates alert row for ops)
CREATE TABLE IF NOT EXISTS school.payment_alerts (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL,
  school_id uuid,
  amount numeric,
  detail jsonb
);
DO $$ BEGIN
  IF to_regclass('school.payment_alerts') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS payment_alerts_outcome_idx ON school.payment_alerts (outcome, created_at);
    REVOKE ALL ON school.payment_alerts FROM anon, authenticated;
    GRANT ALL ON school.payment_alerts TO service_role;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION school.alert_unmatched_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, school, public
AS $$
BEGIN
  IF NEW.outcome IN ('unmatched','no_school','school_mismatch','currency_mismatch','invalid_amount') THEN
    INSERT INTO school.payment_alerts (outcome, school_id, amount, detail)
    VALUES (NEW.outcome, NEW.school_id, NEW.amount, NEW.detail);
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('school.payment_events') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_alert_unmatched ON school.payment_events;
    CREATE TRIGGER trg_alert_unmatched AFTER INSERT ON school.payment_events
      FOR EACH ROW EXECUTE FUNCTION school.alert_unmatched_payment();
  END IF;
END $$;

