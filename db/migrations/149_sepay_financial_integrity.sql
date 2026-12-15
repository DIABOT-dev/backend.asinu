ALTER TABLE payments
  ADD COLUMN payer_id INTEGER,
  ADD COLUMN idempotency_key VARCHAR(128);
UPDATE payments SET payer_id = user_id;

ALTER TABLE payments
  ALTER COLUMN payer_id SET NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  DROP CONSTRAINT payments_user_id_fkey,
  ADD CONSTRAINT payments_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT payments_payer_matches_owner CHECK (user_id IS NULL OR payer_id = user_id);

CREATE FUNCTION set_payment_payer() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.payer_id := NEW.user_id;
  ELSIF NEW.payer_id <> OLD.payer_id THEN
    RAISE EXCEPTION 'The original payment account cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_original_payer BEFORE INSERT OR UPDATE OF payer_id ON payments
  FOR EACH ROW EXECUTE FUNCTION set_payment_payer();

CREATE UNIQUE INDEX payment_idempotency_key_idx ON payments (payer_id, idempotency_key);

ALTER TABLE processed_webhooks ADD COLUMN transfer_fingerprint TEXT;

ALTER TABLE doctor_consultation_payment_receipts DROP CONSTRAINT doctor_consultation_payment_receipts_payment_id_fkey,
  ADD CONSTRAINT doctor_consultation_payment_receipts_payment_id_fkey
    FOREIGN KEY (payment_id) REFERENCES payments(id),
  DROP CONSTRAINT doctor_consultation_payment_receipts_state_check,
  ADD CONSTRAINT doctor_consultation_payment_receipts_state_check CHECK (state IN (
    'matched', 'amount_mismatch', 'extra_transfer', 'unavailable_checkout', 'outside_payment_window'
  )),
  ADD COLUMN bank_reference TEXT;

CREATE TABLE sepay_wallet_receipts (
  transaction_id VARCHAR(128) PRIMARY KEY REFERENCES processed_webhooks(webhook_id),
  payment_id INTEGER REFERENCES payments(id),
  received_vnd BIGINT NOT NULL CHECK (received_vnd > 0),
  banked_at TIMESTAMPTZ NOT NULL,
  bank_reference TEXT,
  state TEXT NOT NULL CHECK (state IN (
    'matched', 'amount_mismatch', 'extra_transfer', 'outside_payment_window',
    'payment_not_found', 'account_closed', 'payment_closed'
  )),
  CHECK (payment_id IS NOT NULL OR state = 'payment_not_found'),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX sepay_wallet_matched_idx ON sepay_wallet_receipts (payment_id) WHERE state = 'matched';
CREATE INDEX sepay_wallet_review_idx ON sepay_wallet_receipts (state, banked_at) WHERE state <> 'matched';

-- Each journal row models a balanced pair with one shared amount in VND.
CREATE TABLE vnd_payment_journal (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id VARCHAR(128) REFERENCES processed_webhooks(webhook_id),
  payment_id INTEGER REFERENCES payments(id),
  kind TEXT NOT NULL CHECK (kind IN ('bank_receipt', 'wallet_credit', 'consultation_advance', 'wallet_opening')),
  debit_account TEXT NOT NULL,
  credit_account TEXT NOT NULL,
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd > 0),
  wallet_adjustment_user_id INTEGER,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (transaction_id, kind),
  CHECK (debit_account <> credit_account),
  CHECK ((kind = 'wallet_opening') = (transaction_id IS NULL)),
  CHECK ((kind IN ('wallet_opening', 'wallet_credit')) = (wallet_adjustment_user_id IS NOT NULL)),
  CHECK (kind NOT IN ('wallet_credit', 'consultation_advance') OR payment_id IS NOT NULL)
);
CREATE UNIQUE INDEX vnd_journal_payment_allocation_idx ON vnd_payment_journal (payment_id)
  WHERE kind IN ('wallet_credit', 'consultation_advance');
CREATE INDEX vnd_journal_wallet_idx ON vnd_payment_journal (wallet_adjustment_user_id)
  WHERE wallet_adjustment_user_id IS NOT NULL;

-- A cutover entry represents the existing liability. Never infer a bank
-- receipt ID for an older wallet credit that has no recorded provider link.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE wallet_balance <> trunc(wallet_balance)) THEN
    RAISE EXCEPTION 'Reconcile fractional VND wallet balances before migrating the journal';
  END IF;
END $$;
INSERT INTO vnd_payment_journal (kind, debit_account, credit_account, amount_vnd, wallet_adjustment_user_id)
SELECT 'wallet_opening',
  CASE WHEN wallet_balance > 0 THEN 'opening_balance' ELSE 'wallet:' || id END,
  CASE WHEN wallet_balance > 0 THEN 'wallet:' || id ELSE 'opening_balance' END,
  ABS(wallet_balance)::bigint, id
FROM users WHERE wallet_balance <> 0;

CREATE FUNCTION protect_vnd_payment_journal() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The VND payment journal is append-only';
END;
$$;
CREATE TRIGGER vnd_payment_journal_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON vnd_payment_journal
  FOR EACH STATEMENT EXECUTE FUNCTION protect_vnd_payment_journal();

CREATE FUNCTION assert_wallet_matches_vnd_journal() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  owner INTEGER;
  snapshot NUMERIC;
  journal_balance NUMERIC;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN owner := NEW.id;
  ELSE owner := NEW.wallet_adjustment_user_id;
  END IF;
  SELECT wallet_balance INTO snapshot FROM users WHERE id = owner;
  SELECT COALESCE(SUM(CASE WHEN credit_account = 'wallet:' || owner THEN amount_vnd ELSE -amount_vnd END),0)
    INTO journal_balance FROM vnd_payment_journal WHERE wallet_adjustment_user_id = owner;
  IF COALESCE(snapshot, 0) <> journal_balance THEN
    RAISE EXCEPTION 'Wallet balance does not match its VND journal' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER users_wallet_matches_journal AFTER INSERT OR UPDATE OF wallet_balance ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_wallet_matches_vnd_journal();
CREATE CONSTRAINT TRIGGER journal_matches_wallet AFTER INSERT ON vnd_payment_journal
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.wallet_adjustment_user_id IS NOT NULL)
  EXECUTE FUNCTION assert_wallet_matches_vnd_journal();

CREATE TABLE doctor_paid_checkout_drafts (
  payment_id INTEGER PRIMARY KEY REFERENCES payments(id),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sealed_request TEXT,
  request_fingerprint TEXT NOT NULL,
  dispatched_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX doctor_paid_checkout_dispatch_idx ON doctor_paid_checkout_drafts (next_attempt_at, payment_id)
  WHERE sealed_request IS NOT NULL;
