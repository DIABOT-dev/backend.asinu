ALTER TABLE subscription_households
  ADD COLUMN IF NOT EXISTS current_consultation_grant TEXT,
  ADD COLUMN IF NOT EXISTS expired_plan_code TEXT,
  ADD COLUMN IF NOT EXISTS expired_at TIMESTAMPTZ;

-- Match the grant to the verified transaction for the current annual period.
UPDATE subscription_households h
   SET current_consultation_grant = (
     SELECT l.reference_id
       FROM iap_receipts r
       JOIN consultation_credit_ledger l
         ON l.household_id = h.id AND l.reason = 'annual_grant'
        AND l.reference_id = 'iap:' || r.platform || ':' || r.transaction_id
      WHERE r.user_id = h.owner_user_id AND r.platform = h.platform
        AND r.product_id = h.product_id AND r.expires_at = h.current_period_end
        AND (r.original_transaction_id = h.original_transaction_id
          OR r.transaction_id = h.original_transaction_id)
      ORDER BY l.created_at DESC, l.id DESC LIMIT 1
   )
 WHERE h.plan_code <> 'free' AND h.billing_period = 'yearly'
   AND h.status IN ('active', 'grace_period') AND h.current_consultation_grant IS NULL;

CREATE INDEX IF NOT EXISTS idx_doctor_credit_grant_capacity
  ON doctor_consultation_credit_reservations(household_id, grant_reference)
  WHERE state IN ('reserved', 'consumed');
