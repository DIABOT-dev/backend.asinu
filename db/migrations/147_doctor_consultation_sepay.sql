ALTER TABLE payments
  ADD COLUMN consultation_task_id TEXT UNIQUE,
  ADD COLUMN consultation_tenant_id TEXT,
  ADD CONSTRAINT payments_consultation_scope_check
    CHECK ((consultation_task_id IS NULL) = (consultation_tenant_id IS NULL));

CREATE TABLE doctor_consultation_payment_receipts (
  transaction_id TEXT PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  received_vnd BIGINT NOT NULL CHECK (received_vnd > 0),
  banked_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('matched', 'amount_mismatch', 'extra_transfer')),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX doctor_consultation_payment_matched_idx
  ON doctor_consultation_payment_receipts (payment_id) WHERE state = 'matched';
