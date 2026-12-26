'use strict';

const logger = require('../../lib/logger');
const { isHealthMetricReminderSuppressed } = require('./health-metric-reminders.policy');

const DEFAULT_DAILY_CAP = 3;
const ROUTINE_SPACING_MINUTES = 5;
const REMINDER_TEMPLATES = new Map([
  ['morning_checkin', ['morning_checkin']],
  ['reminder_morning_summary', [
    'morning_symptom_worsening', 'morning_symptom_stable', 'morning_symptom_improving',
    'morning_has_condition', 'morning_consecutive_tired', 'morning_streak_good',
    'morning_high_severity', 'morning_default',
  ]],
  ['reminder_afternoon', ['afternoon_has_condition', 'afternoon_has_symptom', 'afternoon_default']],
  ['reminder_evening_summary', [
    'evening_has_condition', 'evening_has_symptom', 'evening_improving', 'evening_default',
  ]],
]);
const REMINDER_TEMPLATE_KEYS = new Set([...REMINDER_TEMPLATES.values()].flat());
const DAILY_CAP_TYPES = new Set([
  'health_feed',
  'morning_checkin',
  'evening_checkin',
  'checkin_followup',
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
  'streak_7',
  'streak_14',
  'streak_30',
  'streak_start',
  'streak_milestone',
  'milestone',
  'weekly_recap',
  'reengagement',
  'engagement',
]);

const OPT_IN_TYPES = new Set([...DAILY_CAP_TYPES, 'profile_incomplete', 'weekly_wellness_summary']);

function isOptInType(type) {
  return typeof type === 'string' && (OPT_IN_TYPES.has(type) || type.startsWith('reminder_'));
}

function getDailyCap() {
  const raw = process.env.NOTIFICATION_DAILY_CAP;
  if (raw === undefined || raw === '') return DEFAULT_DAILY_CAP;
  const cap = Number(raw);
  return Number.isInteger(cap) && cap >= 0 && cap <= 100 ? cap : DEFAULT_DAILY_CAP;
}

function isReminderTemplatePatch(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, enabled]) =>
      REMINDER_TEMPLATE_KEYS.has(key) && typeof enabled === 'boolean'
    );
}

async function hasReminderOptIn(pool, userId, type, data) {
  const { rows } = await pool.query(
    `SELECT reminders_enabled, reminder_templates
       FROM user_notification_preferences
      WHERE user_id = $1`,
    [userId]
  );
  const preferences = rows[0];
  if (preferences?.reminders_enabled !== true) return false;
  const key = type === 'morning_checkin' ? type : data?.templateId;
  return !REMINDER_TEMPLATES.get(type)?.includes(key) ||
    preferences.reminder_templates?.[key] !== false;
}

async function hasReachedDailyCap(pool, userId, excludeNotificationId = null) {
  const cap = getDailyCap();
  if (cap <= 0) return true;

  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count
       FROM notifications
      WHERE user_id = $1
        AND counts_toward_cap = true
        AND ($3::int IS NULL OR id <> $3)
        AND type = ANY($2::text[])
        AND DATE(created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') =
            DATE(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
    [
      userId,
      [...DAILY_CAP_TYPES].filter((type) => !isHealthMetricReminderSuppressed(type)),
      excludeNotificationId,
    ]
  );
  return Number(rows[0]?.count || 0) >= cap;
}

/**
 * Fail closed when preference/cap checks cannot be evaluated. A broken
 * preference query must never turn into an unexpected push to a user.
 */
async function canSendNonUrgent(pool, userId, type, data) {
  if (!isOptInType(type)) return true;

  try {
    if (!(await hasReminderOptIn(pool, userId, type, data))) return false;
    return !(await hasReachedDailyCap(pool, userId));
  } catch (err) {
    logger.error('notification.policy_check_failed', {
      userId,
      type,
      err,
    });
    return false;
  }
}

module.exports = {
  DAILY_CAP_TYPES,
  DEFAULT_DAILY_CAP,
  OPT_IN_TYPES,
  ROUTINE_SPACING_MINUTES,
  canSendNonUrgent,
  getDailyCap,
  hasReachedDailyCap,
  hasReminderOptIn,
  isReminderTemplatePatch,
  isOptInType,
};
