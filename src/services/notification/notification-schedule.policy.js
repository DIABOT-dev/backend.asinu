'use strict';

const { ROUTINE_SPACING_MINUTES } = require('./notification.policy');
const { areHealthMetricRemindersEnabled } = require('./health-metric-reminders.policy');
const { ROUTINE_REMINDER_HOURS } = require('./routine-reminder-times');

const SCHEDULED_REMINDER_TYPES = new Set([
  'morning_checkin',
  'evening_checkin',
  'reminder_morning_summary',
  'reminder_afternoon',
  'reminder_evening_summary',
  'reminder_log_morning',
  'reminder_log_evening',
  'reminder_glucose',
  'reminder_bp',
  'reminder_medication',
  'reminder_medication_morning',
  'reminder_medication_evening',
  'reminder_morning',
  'reminder_water',
]);

function isScheduledReminder(type) {
  return (
    typeof type === 'string' && (SCHEDULED_REMINDER_TYPES.has(type) || type.startsWith('reminder_'))
  );
}

function scheduledHoldUntil(preferences, reference = new Date()) {
  if (preferences.reminders_enabled !== true) return null;
  const now = new Date(reference).getTime();
  if (!Number.isFinite(now)) return null;
  // Match the scheduler's Vietnam-time day boundaries.
  const vnOffset = 7 * 60 * 60 * 1000;
  const day = new Date(now + vnOffset);
  const midnight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - vnOffset;
  const hours = areHealthMetricRemindersEnabled() ? [7, ...Object.values(ROUTINE_REMINDER_HOURS)] : [7];
  let holdUntil = null;
  for (const hour of hours) {
    const scheduled = midnight + hour * 3600000;
    if (now >= scheduled - ROUTINE_SPACING_MINUTES * 60000 && now < scheduled + 60000) {
      // Leave a complete cron minute to create the fixed-time reminder.
      holdUntil = Math.max(holdUntil || 0, scheduled + ROUTINE_SPACING_MINUTES * 60000);
    }
  }
  return holdUntil ? new Date(holdUntil) : null;
}

async function getScheduledReminderHoldUntil(pool, userId) {
  const { rows } = await pool.query(
    `SELECT np.reminders_enabled, NOW() AS reference_time
       FROM user_notification_preferences np
       JOIN user_onboarding_profiles uop ON uop.user_id = np.user_id
      WHERE np.user_id = $1 AND uop.onboarding_completed_at IS NOT NULL`,
    [userId]
  );
  return rows[0] ? scheduledHoldUntil(rows[0], rows[0].reference_time) : null;
}

module.exports = {
  SCHEDULED_REMINDER_TYPES,
  getScheduledReminderHoldUntil,
  isScheduledReminder,
  scheduledHoldUntil,
};
