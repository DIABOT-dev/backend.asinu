-- Match draft recovery without scanning active or unfinished medication scans.
CREATE INDEX IF NOT EXISTS med_scan_jobs_recoverable_draft_idx
  ON med_scan_jobs (uploader_id, patient_user_id, created_at DESC)
  WHERE status IN ('DONE', 'UNREADABLE') AND result_json IS NOT NULL AND media_id IS NOT NULL;
