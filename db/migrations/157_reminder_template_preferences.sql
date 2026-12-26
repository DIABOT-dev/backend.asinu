ALTER TABLE user_notification_preferences
  ADD COLUMN reminder_templates jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(reminder_templates) = 'object');
