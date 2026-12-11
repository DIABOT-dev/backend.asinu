-- Untyped history and date range reads use the user and time without a log type.
CREATE INDEX IF NOT EXISTS idx_logs_common_user_occurred
  ON logs_common (user_id, occurred_at DESC, id DESC)
  WHERE log_type <> 'weight';
