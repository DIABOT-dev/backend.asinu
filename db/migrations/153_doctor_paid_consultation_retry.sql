ALTER TABLE doctor_paid_consultation_reuses
  ADD COLUMN IF NOT EXISTS retry_source_task_id TEXT,
  ADD COLUMN IF NOT EXISTS retry_source_tenant_id TEXT,
  ADD COLUMN IF NOT EXISTS retry_next_attempt_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS doctor_consultation_retry_source_idx
  ON doctor_paid_consultation_reuses (retry_source_task_id, retry_source_tenant_id)
  WHERE retry_source_task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS doctor_consultation_retry_wait_idx
  ON doctor_paid_consultation_reuses (retry_next_attempt_at, task_id)
  WHERE state = 'reserved' AND retry_next_attempt_at IS NOT NULL;
