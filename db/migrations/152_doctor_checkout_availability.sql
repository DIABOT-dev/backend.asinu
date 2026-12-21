ALTER TABLE doctor_paid_checkout_drafts
  ADD COLUMN IF NOT EXISTS wait_for_available_doctor BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS dispatched_tenant_id TEXT;

CREATE OR REPLACE VIEW doctor_reusable_consultation_payments AS
SELECT p.id AS payment_id, p.user_id, p.completed_at, target.tenant_id
  FROM payments p
  JOIN doctor_consultation_payment_receipts r
    ON r.payment_id = p.id AND r.transaction_id = p.sepay_transaction_id AND r.state = 'matched'
  JOIN vnd_payment_journal j
    ON j.transaction_id = r.transaction_id AND j.payment_id = p.id
   AND j.kind = 'consultation_advance' AND j.amount_vnd = r.received_vnd
  LEFT JOIN doctor_paid_checkout_drafts draft ON draft.payment_id = p.id
  CROSS JOIN LATERAL (
    SELECT COALESCE(draft.dispatched_tenant_id, p.consultation_tenant_id) AS tenant_id
  ) target
 WHERE p.status = 'completed' AND p.user_id IS NOT NULL AND p.amount = r.received_vnd
   AND EXISTS (
     SELECT 1 FROM doctor_task_lifecycle_events e
      WHERE e.task_id = p.consultation_task_id AND e.tenant_id = target.tenant_id
        AND e.app_user_id = p.user_id AND e.status = 'expired' AND e.doctor_ref IS NULL
   )
   AND NOT EXISTS (
     SELECT 1 FROM doctor_task_lifecycle_events e
      WHERE e.task_id = p.consultation_task_id AND e.tenant_id = target.tenant_id
        AND e.app_user_id = p.user_id AND e.status IN ('accepted', 'started', 'completed')
   )
   AND NOT EXISTS (
     SELECT 1 FROM doctor_paid_consultation_reuses reuse
      WHERE reuse.payment_id = p.id AND reuse.state IN ('reserved', 'consumed')
   )
   AND NOT EXISTS (
     SELECT 1 FROM doctor_task_outbox o
      WHERE o.event_id = 'doctor.consultation.payment_verified:' || p.id
   );
