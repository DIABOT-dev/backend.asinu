'use strict';

const { isHealthMetricReminderSuppressed } = require('./health-metric-reminders.policy');

const DEFAULT_DAILY_CAP = 3;
const ROUTINE_SPACING_MINUTES = 5;
const DEFAULT_ENABLED_TEMPLATES = {
  checkin_inactivity_notice: true,
  reengage_care_circle: true,
};
const LINKED_CHECKIN_TEMPLATES = [
  [
    'checkin_followup_in_progress',
    'checkin_followup_in_progress_monitoring',
    'checkin_followup_urgent_in_progress',
  ],
  ['checkin_followup_completed', 'checkin_followup_urgent_completed'],
  ['checkin_followup_completed_monitoring', 'checkin_followup_urgent_completed_monitoring'],
];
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
  ['checkin_followup', [
    'checkin_followup_routine', 'checkin_followup_in_progress', 'checkin_followup_in_progress_monitoring',
    'checkin_followup_completed', 'checkin_followup_completed_monitoring',
  ]],
  ['checkin_followup_urgent', [
    'checkin_followup_urgent_in_progress', 'checkin_followup_urgent_completed',
    'checkin_followup_urgent_completed_monitoring',
  ]],
  ['checkin_inactivity_notice', ['checkin_inactivity_notice']],
  ['reengagement', [
    'reengage_condition', 'reengage_d2_gentle_symptom', 'reengage_d2_gentle',
    'reengage_d4_concerned_symptom', 'reengage_d4_concerned_severe', 'reengage_d4_concerned',
    'reengage_d7_worried_symptom', 'reengage_d7_worried', 'reengage_d8_urgent',
  ]],
  ['caregiver_alert', ['reengage_care_circle']],
  ['engagement', ['engagement']],
]);
const REMINDER_TEMPLATE_KEYS = new Set([...REMINDER_TEMPLATES.values()].flat());
const DEFAULT_REMINDER_TEMPLATES = new Map([
  ['morning_checkin', 'morning_checkin'],
  ['reminder_morning_summary', 'morning_default'],
  ['reminder_afternoon', 'afternoon_default'],
  ['reminder_evening_summary', 'evening_default'],
  ['checkin_inactivity_notice', 'checkin_inactivity_notice'],
  ['engagement', 'engagement'],
]);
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
    ) &&
    LINKED_CHECKIN_TEMPLATES.every((group) =>
      !(group.some((key) => value[key] === true) && group.some((key) => value[key] === false))
    );
}

function expandReminderTemplatePatch(patch) {
  const expanded = { ...patch };
  for (const group of LINKED_CHECKIN_TEMPLATES) {
    const changed = group.find((key) => Object.hasOwn(patch, key));
    if (changed) {
      for (const key of group) expanded[key] = patch[changed];
    }
  }
  return expanded;
}

function reminderTemplatesEnabledSql(type) {
  const conditions = REMINDER_TEMPLATES.get(type).map(
    (key) => `np.reminder_templates @> '{"${key}": true}'::jsonb`
  );
  return `(${conditions.join(' OR ')})`;
}

function linkedCheckinEnabled(saved, group) {
  // Keep an explicit opt-out when a previously independent group disagrees.
  return group.every((key) => saved?.[key] !== false) && group.some((key) => saved?.[key] === true);
}

function resolveReminderTemplates(saved) {
  const resolved = { ...DEFAULT_ENABLED_TEMPLATES, ...saved };
  for (const group of LINKED_CHECKIN_TEMPLATES) {
    const enabled = linkedCheckinEnabled(saved, group);
    for (const key of group) resolved[key] = enabled;
  }
  return resolved;
}

async function hasReminderOptIn(pool, userId, type, data) {
  const key = REMINDER_TEMPLATES.get(type)?.includes(data?.templateId)
    ? data.templateId
    : DEFAULT_REMINDER_TEMPLATES.get(type);
  if (!key && !isOptInType(type)) return true;

  const { rows } = await pool.query(
    `SELECT reminders_enabled, reminder_templates
       FROM user_notification_preferences
      WHERE user_id = $1`,
    [userId]
  );
  const preferences = rows[0];
  if (!key) return preferences?.reminders_enabled === true;
  const saved = preferences?.reminder_templates;
  const linked = LINKED_CHECKIN_TEMPLATES.find((group) => group.includes(key));
  if (linked) return linkedCheckinEnabled(saved, linked);
  return (saved?.[key] ?? DEFAULT_ENABLED_TEMPLATES[key]) === true;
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

module.exports = {
  DAILY_CAP_TYPES,
  DEFAULT_DAILY_CAP,
  LINKED_CHECKIN_TEMPLATES,
  OPT_IN_TYPES,
  ROUTINE_SPACING_MINUTES,
  expandReminderTemplatePatch,
  getDailyCap,
  hasReachedDailyCap,
  hasReminderOptIn,
  isReminderTemplatePatch,
  isOptInType,
  reminderTemplatesEnabledSql,
  resolveReminderTemplates,
};
