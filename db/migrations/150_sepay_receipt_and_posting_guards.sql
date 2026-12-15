ALTER TABLE processed_webhooks
  ADD COLUMN sepay_gateway TEXT,
  ADD COLUMN sepay_account TEXT,
  ADD CONSTRAINT sepay_recipient_fields_pair CHECK ((sepay_gateway IS NULL) = (sepay_account IS NULL)),
  ADD CONSTRAINT sepay_verified_evidence_shape CHECK (sepay_gateway IS NULL OR (
    provider = 'sepay' AND webhook_id ~ '^[1-9][0-9]{0,23}$'
    AND sepay_gateway ~ '^[A-Z0-9]{1,64}$' AND sepay_account ~ '^[A-Z0-9]{1,64}$'
    AND transfer_fingerprint IS NOT NULL AND transfer_fingerprint ~ '^[a-f0-9]{64}$'
  ));

ALTER TABLE subscriptions
  ADD COLUMN original_user_id INTEGER,
  ADD COLUMN sepay_transaction_id VARCHAR(128) UNIQUE REFERENCES processed_webhooks(webhook_id);
UPDATE subscriptions SET original_user_id = user_id;
ALTER TABLE subscriptions
  ALTER COLUMN original_user_id SET NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  DROP CONSTRAINT subscriptions_user_id_fkey,
  ADD CONSTRAINT subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT subscriptions_owner_check CHECK (user_id IS NULL OR user_id = original_user_id);

CREATE FUNCTION set_legacy_subscription_owner() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN NEW.original_user_id := NEW.user_id;
  ELSIF NEW.original_user_id IS DISTINCT FROM OLD.original_user_id THEN
    RAISE EXCEPTION 'The original subscription owner cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscription_original_owner BEFORE INSERT OR UPDATE OF original_user_id ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_legacy_subscription_owner();

ALTER TABLE payments ADD COLUMN sepay_transaction_id VARCHAR(128) UNIQUE REFERENCES processed_webhooks(webhook_id);
ALTER TABLE doctor_consultation_payment_receipts
  DROP CONSTRAINT doctor_consultation_payment_receipts_state_check,
  ADD CONSTRAINT doctor_consultation_payment_receipts_state_check CHECK (state IN (
    'matched','amount_mismatch','extra_transfer','unavailable_checkout','outside_payment_window','recipient_mismatch'
  ));

ALTER TABLE sepay_wallet_receipts RENAME TO sepay_transfer_receipts;
ALTER TABLE sepay_transfer_receipts
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'wallet' CHECK (scope IN ('wallet','consultation','legacy_subscription','unknown')),
  ADD COLUMN legacy_subscription_id INTEGER REFERENCES subscriptions(id),
  DROP CONSTRAINT sepay_wallet_receipts_state_check,
  DROP CONSTRAINT sepay_wallet_receipts_check,
  ADD CONSTRAINT sepay_transfer_receipts_state_check CHECK (state IN (
    'matched','amount_mismatch','extra_transfer','outside_payment_window','payment_not_found',
    'account_closed','payment_closed','ambiguous_reference','invalid_reference','recipient_mismatch'
  )),
  ADD CONSTRAINT sepay_transfer_receipts_scope_links_check CHECK (
    (payment_id IS NULL OR scope = 'wallet') AND
    (legacy_subscription_id IS NULL OR scope = 'legacy_subscription') AND
    (state <> 'matched' OR payment_id IS NOT NULL OR legacy_subscription_id IS NOT NULL)
  );
CREATE UNIQUE INDEX sepay_legacy_matched_idx ON sepay_transfer_receipts (legacy_subscription_id) WHERE state = 'matched';

ALTER TABLE vnd_payment_journal
  ADD COLUMN legacy_subscription_id INTEGER REFERENCES subscriptions(id),
  DROP CONSTRAINT vnd_payment_journal_kind_check,
  ADD CONSTRAINT vnd_payment_journal_kind_check CHECK (kind IN (
    'bank_receipt','wallet_credit','consultation_advance','wallet_opening','subscription_advance'
  )),
  ADD CONSTRAINT vnd_payment_journal_accounts_check CHECK (
    (legacy_subscription_id IS NULL OR (payment_id IS NULL AND kind IN ('bank_receipt','subscription_advance'))) AND
    CASE kind
      WHEN 'bank_receipt' THEN debit_account = 'sepay_bank' AND credit_account = 'sepay_clearing'
      WHEN 'wallet_credit' THEN debit_account = 'sepay_clearing' AND credit_account = 'wallet:' || wallet_adjustment_user_id
      WHEN 'consultation_advance' THEN debit_account = 'sepay_clearing' AND credit_account = 'consultation_advances'
      WHEN 'subscription_advance' THEN debit_account = 'sepay_clearing' AND credit_account = 'subscription_advances' AND legacy_subscription_id IS NOT NULL
      WHEN 'wallet_opening' THEN payment_id IS NULL AND (
        (debit_account = 'opening_balance' AND credit_account = 'wallet:' || wallet_adjustment_user_id) OR
        (credit_account = 'opening_balance' AND debit_account = 'wallet:' || wallet_adjustment_user_id)
      )
    END
  );
CREATE UNIQUE INDEX vnd_journal_subscription_allocation_idx ON vnd_payment_journal (legacy_subscription_id)
  WHERE kind = 'subscription_advance';

CREATE FUNCTION assert_sepay_receipt_postings(transaction_key TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  total_receipts INTEGER;
  receipt RECORD;
  allocation_kind TEXT;
  allocation_owner INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM processed_webhooks WHERE webhook_id = transaction_key AND sepay_gateway IS NOT NULL) THEN
    RAISE EXCEPTION 'A SePay receipt requires verified bank evidence' USING ERRCODE = '23514';
  END IF;
  SELECT COUNT(*) INTO total_receipts FROM (
    SELECT transaction_id FROM sepay_transfer_receipts WHERE transaction_id = transaction_key
    UNION ALL
    SELECT transaction_id FROM doctor_consultation_payment_receipts WHERE transaction_id = transaction_key
  ) receipts;
  IF total_receipts <> 1 THEN
    RAISE EXCEPTION 'A SePay transaction requires one receipt' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO receipt FROM (
    SELECT scope, payment_id, legacy_subscription_id, received_vnd, banked_at, state
      FROM sepay_transfer_receipts WHERE transaction_id = transaction_key
    UNION ALL
    SELECT 'consultation', payment_id, NULL, received_vnd, banked_at, state
      FROM doctor_consultation_payment_receipts WHERE transaction_id = transaction_key
  ) receipts;
  IF NOT EXISTS (SELECT 1 FROM vnd_payment_journal j WHERE j.transaction_id = transaction_key
      AND j.kind = 'bank_receipt' AND j.amount_vnd = receipt.received_vnd
      AND j.payment_id IS NOT DISTINCT FROM receipt.payment_id
      AND j.legacy_subscription_id IS NOT DISTINCT FROM receipt.legacy_subscription_id) THEN
    RAISE EXCEPTION 'SePay bank receipt and journal disagree' USING ERRCODE = '23514';
  END IF;
  IF receipt.state <> 'matched' THEN
    IF EXISTS (SELECT 1 FROM vnd_payment_journal WHERE transaction_id = transaction_key AND kind <> 'bank_receipt') THEN
      RAISE EXCEPTION 'An unmatched SePay receipt cannot be allocated' USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;
  IF receipt.banked_at > clock_timestamp() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'A future bank timestamp cannot be allocated' USING ERRCODE = '23514';
  END IF;

  IF receipt.scope = 'legacy_subscription' THEN
    allocation_kind := 'subscription_advance';
    PERFORM 1 FROM subscriptions WHERE id = receipt.legacy_subscription_id AND status = 'completed'
      AND sepay_transaction_id = transaction_key AND amount = receipt.received_vnd AND completed_at = receipt.banked_at
      AND receipt.banked_at >= DATE_TRUNC('second', created_at) AND receipt.banked_at < qr_expires_at;
  ELSE
    allocation_kind := CASE receipt.scope WHEN 'wallet' THEN 'wallet_credit' ELSE 'consultation_advance' END;
    SELECT CASE receipt.scope WHEN 'wallet' THEN payer_id END INTO allocation_owner
      FROM payments WHERE id = receipt.payment_id AND status = 'completed'
      AND sepay_transaction_id = transaction_key AND amount = receipt.received_vnd AND completed_at = receipt.banked_at
      AND (consultation_task_id IS NULL) = (receipt.scope = 'wallet')
      AND receipt.banked_at >= DATE_TRUNC('second', created_at)
      AND (receipt.scope = 'consultation' OR receipt.banked_at < expires_at);
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SePay receipt must reference the completed order, amount and bank timestamp' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vnd_payment_journal j WHERE j.transaction_id = transaction_key
      AND j.kind = allocation_kind AND j.amount_vnd = receipt.received_vnd
      AND j.payment_id IS NOT DISTINCT FROM receipt.payment_id
      AND j.legacy_subscription_id IS NOT DISTINCT FROM receipt.legacy_subscription_id
      AND j.wallet_adjustment_user_id IS NOT DISTINCT FROM allocation_owner)
      OR (SELECT COUNT(*) FROM vnd_payment_journal WHERE transaction_id = transaction_key) <> 2 THEN
    RAISE EXCEPTION 'SePay allocation does not match the receipt' USING ERRCODE = '23514';
  END IF;
END;
$$;

CREATE FUNCTION verify_sepay_receipt_postings() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM assert_sepay_receipt_postings(NEW.transaction_id);
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER validate_sepay_receipt AFTER INSERT ON sepay_transfer_receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_sepay_receipt_postings();
CREATE CONSTRAINT TRIGGER validate_consultation_receipt AFTER INSERT ON doctor_consultation_payment_receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_sepay_receipt_postings();
CREATE CONSTRAINT TRIGGER validate_sepay_journal AFTER INSERT ON vnd_payment_journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.transaction_id IS NOT NULL)
  EXECUTE FUNCTION verify_sepay_receipt_postings();

CREATE FUNCTION protect_sepay_completed_order() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'completed' THEN
    IF ROW(NEW.status, NEW.amount, NEW.completed_at, NEW.order_code, NEW.qr_url, NEW.sepay_transaction_id)
      IS DISTINCT FROM ROW(OLD.status, OLD.amount, OLD.completed_at, OLD.order_code, OLD.qr_url, OLD.sepay_transaction_id) THEN
      RAISE EXCEPTION 'Completed SePay order data is immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.status = 'completed' THEN
    IF NEW.sepay_transaction_id IS NULL THEN
      RAISE EXCEPTION 'Payment completion requires a SePay receipt' USING ERRCODE = '23514';
    END IF;
    IF TG_TABLE_NAME = 'subscriptions' THEN
      PERFORM 1 FROM sepay_transfer_receipts WHERE transaction_id = NEW.sepay_transaction_id
        AND legacy_subscription_id = NEW.id AND state = 'matched';
    ELSE
      PERFORM 1 FROM sepay_transfer_receipts WHERE transaction_id = NEW.sepay_transaction_id
        AND payment_id = NEW.id AND state = 'matched'
      UNION ALL
      SELECT 1 FROM doctor_consultation_payment_receipts WHERE transaction_id = NEW.sepay_transaction_id
        AND payment_id = NEW.id AND state = 'matched';
    END IF;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The matched SePay receipt belongs to a different order' USING ERRCODE = '23514';
    END IF;
    PERFORM assert_sepay_receipt_postings(NEW.sepay_transaction_id);
  ELSIF NEW.sepay_transaction_id IS NOT NULL THEN
    RAISE EXCEPTION 'A matched SePay receipt requires a completed order' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER validate_completed_payment AFTER INSERT OR UPDATE ON payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION protect_sepay_completed_order();
CREATE CONSTRAINT TRIGGER validate_completed_legacy_subscription AFTER INSERT OR UPDATE ON subscriptions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION protect_sepay_completed_order();

CREATE FUNCTION protect_sepay_issued_order() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.order_code, NEW.amount, NEW.qr_url, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.order_code, OLD.amount, OLD.qr_url, OLD.created_at)
    OR (NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    RAISE EXCEPTION 'The terms and owner of an issued SePay order cannot change' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'payments' THEN
    IF ROW(NEW.expires_at, NEW.idempotency_key, NEW.consultation_task_id, NEW.consultation_tenant_id)
      IS DISTINCT FROM ROW(OLD.expires_at, OLD.idempotency_key, OLD.consultation_task_id, OLD.consultation_tenant_id) THEN
      RAISE EXCEPTION 'The checkout scope and expiry of an issued payment cannot change' USING ERRCODE = '23514';
    END IF;
  ELSIF ROW(NEW.qr_expires_at, NEW.plan_months)
    IS DISTINCT FROM ROW(OLD.qr_expires_at, OLD.plan_months) THEN
    RAISE EXCEPTION 'The issued subscription term and expiry cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issued_payment_terms_immutable BEFORE UPDATE OF order_code, amount, qr_url, created_at,
  user_id, expires_at, idempotency_key, consultation_task_id, consultation_tenant_id ON payments
  FOR EACH ROW EXECUTE FUNCTION protect_sepay_issued_order();
CREATE TRIGGER issued_legacy_terms_immutable BEFORE UPDATE OF order_code, amount, qr_url, created_at,
  user_id, qr_expires_at, plan_months ON subscriptions FOR EACH ROW EXECUTE FUNCTION protect_sepay_issued_order();

CREATE TRIGGER sepay_transfer_receipts_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON sepay_transfer_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION protect_vnd_payment_journal();
CREATE TRIGGER consultation_receipts_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON doctor_consultation_payment_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION protect_vnd_payment_journal();
CREATE TRIGGER sepay_verified_evidence_append_only BEFORE UPDATE OR DELETE ON processed_webhooks
  FOR EACH ROW WHEN (OLD.sepay_gateway IS NOT NULL) EXECUTE FUNCTION protect_vnd_payment_journal();

CREATE FUNCTION prevent_deleting_unsettled_wallet() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Outstanding wallet balances must be settled before account closure' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER users_wallet_closure_guard BEFORE DELETE ON users
  FOR EACH ROW WHEN (OLD.wallet_balance <> 0) EXECUTE FUNCTION prevent_deleting_unsettled_wallet();
