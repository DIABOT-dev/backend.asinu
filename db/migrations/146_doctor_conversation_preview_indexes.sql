CREATE INDEX IF NOT EXISTS doctor_task_outbox_requested_task_idx
  ON doctor_task_outbox (tenant_id, (payload->'payload'->>'task_id'), created_at)
  WHERE payload->>'event_type' = 'doctor.task.requested';

CREATE INDEX IF NOT EXISTS doctor_task_messages_unread_preview_idx
  ON doctor_task_messages (tenant_id, task_id, user_id, id)
  WHERE sender_type = 'patient' AND read_at IS NULL AND deleted_at IS NULL;
