ALTER TABLE health_checkin_occurrences
  ADD COLUMN IF NOT EXISTS triage_state JSONB;
