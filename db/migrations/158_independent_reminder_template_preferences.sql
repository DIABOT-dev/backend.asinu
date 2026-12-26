-- Keep the existing opt-in for accounts that received these reminders.
-- The saved per-template choices take precedence over these defaults.
UPDATE user_notification_preferences
SET reminder_templates = '{
  "morning_checkin": true,
  "morning_symptom_worsening": true,
  "morning_symptom_stable": true,
  "morning_symptom_improving": true,
  "morning_has_condition": true,
  "morning_consecutive_tired": true,
  "morning_streak_good": true,
  "morning_high_severity": true,
  "morning_default": true,
  "afternoon_has_condition": true,
  "afternoon_has_symptom": true,
  "afternoon_default": true,
  "evening_has_condition": true,
  "evening_has_symptom": true,
  "evening_improving": true,
  "evening_default": true
}'::jsonb || reminder_templates
WHERE reminders_enabled = true;
