-- Carry forward prior permission for optional check-ins and engagement while
-- preserving any individual choices that already exist.
UPDATE user_notification_preferences
SET reminder_templates = '{
  "checkin_followup_routine": true,
  "checkin_followup_in_progress": true,
  "checkin_followup_in_progress_monitoring": true,
  "checkin_followup_completed": true,
  "checkin_followup_completed_monitoring": true,
  "reengage_condition": true,
  "reengage_d2_gentle_symptom": true,
  "reengage_d2_gentle": true,
  "reengage_d4_concerned_symptom": true,
  "reengage_d4_concerned_severe": true,
  "reengage_d4_concerned": true,
  "reengage_d7_worried_symptom": true,
  "reengage_d7_worried": true,
  "reengage_d8_urgent": true,
  "engagement": true
}'::jsonb || reminder_templates
WHERE reminders_enabled = true;
