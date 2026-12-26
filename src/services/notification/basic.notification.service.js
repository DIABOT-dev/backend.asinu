const { activeLogTypeFilter } = require('../../config/logging-availability');
async function isV21MedicationUser(db,userId) { try { return !!(await db.query("SELECT v21_allowed($1,'medication') enabled",[userId])).rows[0]?.enabled; } catch(e) { if(e.code==='42883'||e.code==='42P01')return false;throw e; } }
/**
 * Basic Notification Service — rule-based notifications
 *
 * 3 time slots: morning / afternoon / evening
 * Personalized: name, symptoms, conditions
 * Routine reminders use shared Vietnam-time slots.
 */

const { reserveNotification, deliverNotification } = require('./notification-dispatch.service');
const {
  runCheckinFollowUps,
  runMorningCheckin,
  runAlertConfirmationFollowUps,
} = require('../checkin/checkin.service');
const { getHonorifics } = require('../../lib/honorifics');
const { generateMessage } = require('./notification-intelligence.service');
const { runReengagement } = require('./reengagement.service');
const logger = require('../../lib/logger');
const { t } = require('../../i18n');
const { isQuietHour } = require('./notification-quiet-hours.policy');
const { areHealthMetricRemindersEnabled } = require('./health-metric-reminders.policy');
const { reminderTemplatesEnabledSql } = require('./notification.policy');
const { ROUTINE_REMINDER_HOURS } = require('./routine-reminder-times');

const TZ = 'Asia/Ho_Chi_Minh';
const vietnameseTaskList = new Intl.ListFormat('vi', { type: 'conjunction' });

function formatTaskList(tasks, lang) {
  return lang === 'vi' ? vietnameseTaskList.format(tasks) : tasks.join(', ');
}

function formatLastMeasurement(value, lang) {
  return value == null || value === '' ? '' : t('notification.task.last_value', lang, { value });
}

// ─── Priority map ────────────────────────────────────────────────
const TYPE_PRIORITY = {
  emergency: 'critical',
  checkin_followup_urgent: 'high',
  health_alert: 'high',
  caregiver_alert: 'high',
  checkin_followup: 'high',
  reengagement: 'medium',
  morning_checkin: 'medium',
  care_circle_invitation: 'medium',
  care_circle_accepted: 'medium',
  care_circle_rejected: 'low',
  care_circle_removed: 'medium',
  care_circle_permission_changed: 'medium',
  // Subscription / Payment
  subscription_activated: 'high',
  subscription_expiring_soon: 'high',
  subscription_expired: 'high',
  payment_failed: 'high',
  wallet_topup_success: 'medium',
  wallet_low_balance: 'medium',
  // Engagement
  weekly_wellness_summary: 'low',
  profile_incomplete: 'low',
  reminder_glucose: 'medium',
  reminder_bp: 'medium',
  reminder_medication: 'medium',
  reminder_afternoon: 'low',
  reminder_morning: 'low',
  evening_checkin: 'low',
  caregiver_confirmed: 'low',
  milestone: 'low',
  streak_start: 'low',
  streak_milestone: 'low',
  weekly_recap: 'low',
  engagement: 'low',
  doctor_message: 'high',
};

// Streak notices keep their existing timing.
const safeTime = (field) =>
  `(CASE WHEN ${field} IS NOT NULL
          AND BTRIM(${field}::text) ~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'
         THEN ${field}::time END)`;

const morningMatch = (defH = 8) => `
  COALESCE(EXTRACT(HOUR   FROM ${safeTime('np.morning_time')})::int, np.morning_hour, np.inferred_morning_hour, ${defH}) = $1
  AND COALESCE(EXTRACT(MINUTE FROM ${safeTime('np.morning_time')})::int, 0) = $2`;
const remindersEnabled = () => `COALESCE(np.reminders_enabled, false) = true`;

function nowVN() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    hourCycle: 'h23',
  });
  const parts = {};
  for (const { type, value } of fmt.formatToParts(new Date())) parts[type] = value;
  // Build from numeric parts to avoid Invalid Date edge-cases (e.g. unexpected "24" hour output).
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const hh = Number(parts.hour);
  const mm = Number(parts.minute);
  const ss = Number(parts.second);

  if (
    !Number.isFinite(y) ||
    !Number.isFinite(m) ||
    !Number.isFinite(d) ||
    !Number.isFinite(hh) ||
    !Number.isFinite(mm) ||
    !Number.isFinite(ss)
  ) {
    return new Date();
  }

  // Some runtimes can emit hour=24; normalize to 00 of next day.
  const base = new Date(y, m - 1, d, 0, mm, ss, 0);
  if (hh === 24) {
    base.setDate(base.getDate() + 1);
    return base;
  }

  return new Date(y, m - 1, d, hh, mm, ss, 0);
}

// ─── Core dispatch ─────────────────────────────────────────────────

/**
 * Core dispatch: send push + save in-app notification.
 * Accepts either a user object (with .id and .push_token) or a plain userId (number).
 * Optional `overridePriority` lets callers (e.g. NotificationOrchestrator) set priority explicitly.
 * Set `options.push=false` only when a notification is intentionally limited
 * to the in-app inbox.
 * Set `options.waitForPush=false` to return once the inbox and push job are saved.
 */
async function sendAndSave(
  pool,
  userOrId,
  type,
  title,
  body,
  data = {},
  overridePriority = null,
  options = {}
) {
  const userId = typeof userOrId === 'object' && userOrId !== null ? userOrId.id : userOrId;
  try {
    const reserved = await reserveNotification(pool, {
      userId,
      type,
      title,
      body,
      data,
      priority: overridePriority || TYPE_PRIORITY[type] || 'low',
      push: options.push !== false,
      pushBody: typeof options.pushBody === 'string' ? options.pushBody : body,
    });
    if (!reserved) return false;
    if (options.push === false) return !reserved.existing;
    if (options.waitForPush === false) {
      // The durable outbox retries if delivery is interrupted after reservation.
      void deliverNotification(pool, reserved.notificationId).catch((error) => {
        logger.warn('notification.delivery_failed', { userId, type, error });
      });
      return true;
    }
    const result = await deliverNotification(pool, reserved.notificationId);
    return result.ok;
  } catch (error) {
    logger.warn('notification.dispatch_failed', { userId, type, error });
    return false;
  }
}

// ─── Personalization helpers ──────────────────────────────────────

function hasDailyMedication(value) {
  const normalized = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  return ['co', 'yes', 'true', '1'].includes(normalized);
}

// ─── User query with name + conditions + last checkin ─────────────

const userSelect = (optIn = remindersEnabled()) => `
  SELECT u.id, u.push_token,
         COALESCE(u.language_preference,'vi') AS lang,
         u.display_name, u.full_name,
         uop.medical_conditions, uop.daily_medication,
         uop.birth_year, uop.gender,
         (SELECT triage_summary FROM health_checkins hc
          WHERE hc.user_id = u.id AND hc.triage_summary IS NOT NULL
          ORDER BY hc.session_date DESC LIMIT 1) AS last_symptom
  FROM users u
  JOIN user_onboarding_profiles uop ON uop.user_id = u.id
  LEFT JOIN user_notification_preferences np ON np.user_id = u.id
  WHERE u.push_token IS NOT NULL
    AND u.deleted_at IS NULL
    AND uop.onboarding_completed_at IS NOT NULL
    AND ${optIn}`;

const NOT_SENT_TODAY = (type) => `
    AND NOT EXISTS (
      SELECT 1 FROM notifications n
      WHERE n.user_id = u.id AND n.type = '${type}'
        AND DATE(n.created_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
    )`;

const _NO_LOG_TODAY = (logType = null) =>
  logType
    ? `AND NOT EXISTS (
      SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc
      WHERE lc.user_id = u.id AND lc.log_type = '${logType}'
        AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
    )`
    : `AND NOT EXISTS (
      SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc
      WHERE lc.user_id = u.id
        AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
    )`;

// ─── 1. Morning summary (merged: log + glucose + bp + medication) ──

async function runMorningSummary(pool, hour, minute) {
  if (!areHealthMetricRemindersEnabled())
    return { type: 'morning_summary', total: 0, sent: 0, paused: true };
  if (hour !== ROUTINE_REMINDER_HOURS.morning || minute !== 0)
    return { type: 'morning_summary', total: 0, sent: 0 };
  const { rows } = await pool.query(
    `
    SELECT u.id, u.push_token,
           COALESCE(u.language_preference,'vi') AS lang,
           u.display_name, u.full_name,
           uop.medical_conditions, uop.daily_medication,
           uop.birth_year, uop.gender,
           (SELECT triage_summary FROM health_checkins hc
            WHERE hc.user_id = u.id AND hc.triage_summary IS NOT NULL
            ORDER BY hc.session_date DESC LIMIT 1) AS last_symptom,
           (SELECT lg.value FROM glucose_logs lg
            JOIN logs_common lc ON lc.id = lg.log_id
            WHERE lc.user_id = u.id ORDER BY lc.occurred_at DESC LIMIT 1) AS last_glucose,
           (SELECT lb.systolic || '/' || lb.diastolic FROM blood_pressure_logs lb
            JOIN logs_common lc ON lc.id = lb.log_id
            WHERE lc.user_id = u.id ORDER BY lc.occurred_at DESC LIMIT 1) AS last_bp,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
           ) AS no_log_today,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id AND lc.log_type = 'glucose'
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
           ) AS no_glucose_today,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id AND lc.log_type = 'bp'
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
           ) AS no_bp_today,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id AND lc.log_type = 'medication'
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
           ) AS no_medication_today
    FROM users u
    JOIN user_onboarding_profiles uop ON uop.user_id = u.id
    LEFT JOIN user_notification_preferences np ON np.user_id = u.id
    WHERE u.push_token IS NOT NULL
      AND u.deleted_at IS NULL
      AND uop.onboarding_completed_at IS NOT NULL
      AND ${reminderTemplatesEnabledSql('reminder_morning_summary')}
      AND NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.user_id = u.id AND n.type = 'reminder_morning_summary'
          AND DATE(n.created_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
      )
  `
  );

  let sent = 0;
  for (const user of rows) {
    const { CallName, honorific } = getHonorifics(user);
    const conditions = parseConditions(user.medical_conditions);
    const lang = user.lang === 'en' ? 'en' : 'vi';

    // Build task list based on what user needs to do today
    const tasks = [];
    if (conditions.hasDiabetes && user.no_glucose_today) {
      const last = formatLastMeasurement(user.last_glucose, lang);
      tasks.push(t('notification.task.glucose', lang, { last }));
    }
    if (conditions.hasHypertension && user.no_bp_today) {
      const last = formatLastMeasurement(user.last_bp, lang);
      tasks.push(t('notification.task.blood_pressure', lang, { last }));
    }
    if (!await isV21MedicationUser(pool, user.id) && hasDailyMedication(user.daily_medication) && user.no_medication_today) {
      tasks.push(t('notification.task.medication', lang));
    }
    if (user.no_log_today && tasks.length === 0) {
      tasks.push(t('notification.task.health_log', lang));
    }

    // Skip if nothing to remind
    if (tasks.length === 0) continue;

    const taskList = formatTaskList(tasks, lang);
    let title = t('push.reminder_log_morning_title', lang);

    // Personalized body from Intelligence Layer
    let body;
    let contentMetadata = {};
    try {
      const msg = await generateMessage(pool, user.id, 'morning', user, {
        tasks: taskList,
      });
      contentMetadata = { templateId: msg.templateId, topic: msg.topic || null };
      body = msg.text;
      const includesTasks = [
        'morning_symptom_worsening',
        'morning_symptom_stable',
        'morning_symptom_improving',
        'morning_has_condition',
        'morning_consecutive_tired',
        'morning_streak_good',
        'morning_high_severity',
      ].includes(msg.templateId);
      if (includesTasks && lang === 'vi') {
        title = t('notification.morning.health_tracking_title', lang);
      }
      if (!includesTasks) {
        body += t('notification.morning.still_to_do', lang, { tasks: taskList });
      }
    } catch {
      // Fallback
      // Avoid quoting an unstructured or stale triage summary as a symptom.
      if (lang === 'vi') title = t('notification.morning.health_tracking_title', lang);
      body = t('notification.morning.fallback_no_data', lang, {
        CallName,
        honorific,
        tasks: taskList,
      });
    }

    // Build missing types for deep link
    const missingTypes = [];
    if (conditions.hasDiabetes && user.no_glucose_today) missingTypes.push('glucose');
    if (conditions.hasHypertension && user.no_bp_today) missingTypes.push('blood_pressure');
    if (!await isV21MedicationUser(pool, user.id) && hasDailyMedication(user.daily_medication) && user.no_medication_today)
      missingTypes.push('medication');

    if (
      await sendAndSave(pool, user, 'reminder_morning_summary', title, body, {
        type: 'reminder_morning_summary',
        ...contentMetadata,
        missingTypes,
        firstMissing: missingTypes[0] || 'checkin',
      })
    )
      sent++;
  }
  return { type: 'morning_summary', total: rows.length, sent };
}

// ─── 2. Afternoon reminder ───────────────────────────────────────

async function runAfternoon(pool, hour, minute) {
  if (!areHealthMetricRemindersEnabled())
    return { type: 'afternoon', total: 0, sent: 0, paused: true };
  if (hour !== ROUTINE_REMINDER_HOURS.afternoon || minute !== 0)
    return { type: 'afternoon', total: 0, sent: 0 };
  const { rows } = await pool.query(
    `
    ${userSelect(reminderTemplatesEnabledSql('reminder_afternoon'))}
    ${NOT_SENT_TODAY('reminder_afternoon')}
  `
  );

  let sent = 0;
  for (const user of rows) {
    const { CallName } = getHonorifics(user);
    const conditions = parseConditions(user.medical_conditions);
    const lang = user.lang === 'en' ? 'en' : 'vi';
    let title = t('notification.afternoon.title', lang);
    // Personalized body from Intelligence Layer
    let body;
    let contentMetadata = {};
    try {
      const msg = await generateMessage(pool, user.id, 'afternoon', user);
      contentMetadata = { templateId: msg.templateId, topic: msg.topic || null };
      if (lang === 'vi') {
        title = t('notification.afternoon.health_tracking_title', lang);
        body = msg.text;
      } else {
        body = msg.text + ' 😊';
      }
    } catch {
      // Fallback
      if (conditions.hasDiabetes) {
        if (lang === 'vi') title = t('notification.afternoon.health_tracking_title', lang);
        body = t('notification.afternoon.diabetes', lang, { CallName });
      } else if (conditions.hasHypertension) {
        body = t('notification.afternoon.hypertension', lang, { CallName });
      } else {
        if (lang === 'vi') title = t('notification.afternoon.health_tracking_title', lang);
        body = t('notification.afternoon.default', lang, { CallName });
      }
    }
    const target = conditions.hasDiabetes
      ? 'glucose'
      : conditions.hasHypertension
        ? 'blood_pressure'
        : 'home';
    if (
      await sendAndSave(pool, user, 'reminder_afternoon', title, body, {
        type: 'reminder_afternoon',
        ...contentMetadata,
        target,
      })
    )
      sent++;
  }
  return { type: 'afternoon', total: rows.length, sent };
}

// ─── 3. Evening summary (merged: log + medication) ────────────────

async function runEveningSummary(pool, hour, minute) {
  if (!areHealthMetricRemindersEnabled())
    return { type: 'evening_summary', total: 0, sent: 0, paused: true };
  if (hour !== ROUTINE_REMINDER_HOURS.evening || minute !== 0)
    return { type: 'evening_summary', total: 0, sent: 0 };
  const { rows } = await pool.query(
    `
    SELECT u.id, u.push_token,
           COALESCE(u.language_preference,'vi') AS lang,
           u.display_name, u.full_name,
           uop.medical_conditions, uop.daily_medication,
           uop.birth_year, uop.gender,
           (SELECT triage_summary FROM health_checkins hc
            WHERE hc.user_id = u.id AND hc.triage_summary IS NOT NULL
            ORDER BY hc.session_date DESC LIMIT 1) AS last_symptom,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
               AND EXTRACT(HOUR FROM lc.occurred_at AT TIME ZONE '${TZ}') >= 17
           ) AS no_evening_log,
           NOT EXISTS (
             SELECT 1 FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) lc WHERE lc.user_id = u.id AND lc.log_type = 'medication'
               AND DATE(lc.occurred_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
           ) AS no_medication_today
    FROM users u
    JOIN user_onboarding_profiles uop ON uop.user_id = u.id
    LEFT JOIN user_notification_preferences np ON np.user_id = u.id
    WHERE u.push_token IS NOT NULL
      AND u.deleted_at IS NULL
      AND uop.onboarding_completed_at IS NOT NULL
      AND ${reminderTemplatesEnabledSql('reminder_evening_summary')}
      AND NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.user_id = u.id AND n.type = 'reminder_evening_summary'
          AND DATE(n.created_at AT TIME ZONE '${TZ}') = DATE(NOW() AT TIME ZONE '${TZ}')
      )
  `
  );

  let sent = 0;
  for (const user of rows) {
    const { CallName } = getHonorifics(user);
    const lang = user.lang === 'en' ? 'en' : 'vi';

    const tasks = [];
    if (!await isV21MedicationUser(pool, user.id) && hasDailyMedication(user.daily_medication) && user.no_medication_today) {
      tasks.push(t('notification.task.evening_medication', lang));
    }
    if (user.no_evening_log) {
      tasks.push(t('notification.task.evening_health_log', lang));
    }

    if (tasks.length === 0) continue;

    const taskList = formatTaskList(tasks, lang);
    const title = t(
      lang === 'vi' ? 'notification.evening.health_tracking_title' : 'push.reminder_log_evening_title',
      lang
    );

    // Personalized body from Intelligence Layer
    let body;
    let contentMetadata = {};
    try {
      const msg = await generateMessage(pool, user.id, 'evening', user, {
        tasks: taskList,
      });
      contentMetadata = { templateId: msg.templateId, topic: msg.topic || null };
      body = lang === 'vi' ? msg.text : msg.text + ' 🌙';
    } catch {
      // Fallback
      // Avoid quoting an unstructured or stale triage summary as a symptom.
      body = t('notification.evening.fallback_no_data', lang, {
        CallName,
        tasks: taskList,
      });
    }

    const missingTypes = [];
    if (!await isV21MedicationUser(pool, user.id) && hasDailyMedication(user.daily_medication) && user.no_medication_today)
      missingTypes.push('medication');
    if (user.no_evening_log) missingTypes.push('log');

    if (
      await sendAndSave(pool, user, 'reminder_evening_summary', title, body, {
        type: 'reminder_evening_summary',
        ...contentMetadata,
        missingTypes,
        firstMissing: missingTypes[0] || 'home',
      })
    )
      sent++;
  }
  return { type: 'evening_summary', total: rows.length, sent };
}

// ─── (Glucose, BP, Medication morning/evening — merged into morning/evening summary above) ──

// ─── 7. Streak milestones ─────────────────────────────────────────

const STREAK_MILESTONES = [7, 14, 30];

async function getUserStreak(pool, userId) {
  const { rows } = await pool.query(
    `
    SELECT DISTINCT DATE(occurred_at AT TIME ZONE '${TZ}') AS log_date
    FROM logs_common
    WHERE user_id = $1 AND ${activeLogTypeFilter}
      AND occurred_at BETWEEN NOW() - INTERVAL '35 days' AND NOW()
    ORDER BY log_date DESC
  `,
    [userId]
  );
  if (!rows.length) return 0;
  const today = nowVN();
  today.setHours(0, 0, 0, 0);
  let streak = 0;
  const expected = new Date(today);
  for (const r of rows) {
    const d = new Date(r.log_date);
    d.setHours(0, 0, 0, 0);
    if (d.getTime() === expected.getTime()) {
      streak++;
      expected.setDate(expected.getDate() - 1);
    } else if (d < expected) break;
  }
  return streak;
}

async function runStreakMilestones(pool, hour, minute) {
  const { rows: activeUsers } = await pool.query(
    `
    ${userSelect()}
    AND ${morningMatch(8)}
  `,
    [hour, minute]
  );

  let sent = 0;
  for (const user of activeUsers) {
    const streak = await getUserStreak(pool, user.id);
    if (!STREAK_MILESTONES.includes(streak)) continue;
    const type = `streak_${streak}`;
    const { rows: already } = await pool.query(
      `SELECT 1 FROM notifications WHERE user_id=$1 AND type=$2 AND created_at >= NOW() - INTERVAL '25 days'`,
      [user.id, type]
    );
    if (already.length) continue;
    const lang = user.lang === 'en' ? 'en' : 'vi';
    const title = t(`push.streak_${streak}_title`, lang);
    const body = t(`push.streak_${streak}_body`, lang, getHonorifics(user));
    if (await sendAndSave(pool, user, type, title, body, { streak })) sent++;
  }
  return { type: 'streak', total: activeUsers.length, sent };
}

// ─── 8. Weekly recap — Sunday 20:00 ──────────────────────────────

async function runWeeklyRecap(pool) {
  const { rows } = await pool.query(`
    ${userSelect()}
    AND NOT EXISTS (
      SELECT 1 FROM notifications n
      WHERE n.user_id = u.id AND n.type = 'weekly_recap' AND n.created_at >= NOW() - INTERVAL '6 days'
    )
  `);

  // Get days logged per user
  let sent = 0;
  for (const user of rows) {
    const { rows: logDays } = await pool.query(
      `SELECT COUNT(DISTINCT DATE(occurred_at AT TIME ZONE '${TZ}'))::int AS days
       FROM logs_common
       WHERE user_id = $1 AND ${activeLogTypeFilter}
         AND occurred_at >= ((DATE(NOW() AT TIME ZONE '${TZ}') - 6)::timestamp AT TIME ZONE '${TZ}')
         AND occurred_at <= NOW()`,
      [user.id]
    );
    const days = logDays[0]?.days || 0;
    const lang = user.lang === 'en' ? 'en' : 'vi';
    const title = t(
      days === 0 ? 'push.weekly_recap_title_empty' : 'push.weekly_recap_title',
      lang
    );
    let bodyKey;
    if (days === 7) {
      bodyKey = 'push.weekly_recap_body_7';
    } else if (days >= 5) {
      bodyKey = 'push.weekly_recap_body_good';
    } else if (days >= 3) {
      bodyKey = 'push.weekly_recap_body_ok';
    } else if (days === 0) {
      bodyKey = 'push.weekly_recap_body_empty';
    } else {
      bodyKey = 'push.weekly_recap_body_low';
    }
    const body = t(bodyKey, lang, { ...getHonorifics(user), days });
    if (await sendAndSave(pool, user, 'weekly_recap', title, body, { days_logged: days })) sent++;
  }
  return { type: 'weekly_recap', total: rows.length, sent };
}

// ─── Condition parser ─────────────────────────────────────────────

function parseConditions(medicalConditions) {
  const text = (
    Array.isArray(medicalConditions) ? medicalConditions.join(' ') : String(medicalConditions || '')
  ).toLowerCase();
  return {
    hasDiabetes: text.includes('tiểu đường') || text.includes('diabetes'),
    hasHypertension:
      text.includes('huyết áp') || text.includes('hypertension') || text.includes('blood pressure'),
    hasAny: text.length > 2 && text !== '[]',
  };
}

// ─── Preferred hour helper (personalized timing) ─────────────────

async function getPreferredHour(pool, userId, defaultHour) {
  try {
    const res = await pool.query(
      `SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE '${TZ}') as hour, COUNT(*) as cnt
       FROM health_checkins
       WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '14 days'
         AND no_response_count = 0
       GROUP BY hour ORDER BY cnt DESC LIMIT 1`,
      [userId]
    );
    const hour = Number(res.rows[0]?.hour);
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : defaultHour;
  } catch {
    return defaultHour;
  }
}

// ─── Main orchestrator ────────────────────────────────────────────

async function runBasicNotifications(pool, forceHour = null, forceMinute = null) {
  const vn = nowVN();
  const currentHour = vn.getHours();
  const currentMinute = vn.getMinutes();
  const validateTimePart = (value, name, max) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string' && value.trim() === '') {
      throw new Error(`Invalid ${name}`);
    }
    const number = Number(value);
    if (!Number.isInteger(number) || number < 0 || number > max) {
      throw new Error(`Invalid ${name}`);
    }
    return number;
  };
  const requestedHour = validateTimePart(forceHour, 'hour', 23);
  const requestedMinute = validateTimePart(forceMinute, 'minute', 59);
  const hour = requestedHour ?? (Number.isFinite(currentHour) ? currentHour : 0);
  const minute = requestedMinute ?? (Number.isFinite(currentMinute) ? currentMinute : 0);
  const dow = vn.getDay(); // 0 = Sunday

  const runTask = async (name, handler) => {
    try {
      return await handler();
    } catch (err) {
      // A malformed preference or one broken notification family must not
      // abort the remaining families in this minute's batch.
      logger.error('basic_notifications.task_failed', { task: name, err });
      return { type: name, total: 0, sent: 0, failed: true };
    }
  };

  const isQuietHours = isQuietHour(hour);
  const results = [];
  results.push(
    await runTask('morning_summary', () => runMorningSummary(pool, hour, minute))
  );
  results.push(await runTask('afternoon', () => runAfternoon(pool, hour, minute)));
  results.push(
    await runTask('evening_summary', () => runEveningSummary(pool, hour, minute))
  );
  if (isQuietHours) {
    results.push(
      ...(await Promise.all([
        runTask('checkin_followups', () => runCheckinFollowUps(pool)),
        runTask('alert_confirmation_followups', () => runAlertConfirmationFollowUps(pool)),
      ]))
    );
    const totalSent = results.reduce((s, r) => s + (r?.sent || 0), 0);
    const totalEligible = results.reduce((s, r) => s + (r?.total || 0), 0);
    return { ok: true, hour, minute, quietHours: true, results, totalSent, totalEligible };
  }

  // Fixed-time reminders are created before optional/system engagement jobs.
  // Delivery owns the shared spacing; valid reminders stay queued, not dropped.
  results.push(await runTask('morning_checkin', () => runMorningCheckin(pool, hour)));
  results.push(await runTask('streak_milestones', () => runStreakMilestones(pool, hour, minute)));
  if (hour === 20 && minute < 5 && dow === 0)
    results.push(await runTask('weekly_recap', () => runWeeklyRecap(pool)));
  // Re-engagement: chạy 1 lần/ngày vào 9:00 sáng VN
  if (hour === 9 && minute < 5)
    results.push(await runTask('reengagement', () => runReengagement(pool, sendAndSave)));
  // Context-based alerts (severity high, trend worsening)
  results.push(await runTask('context_alerts', () => runContextAlerts(pool)));
  // Process follow-ups independently; delivery still enforces quiet hours for
  // patient reminders while genuine family/emergency alerts remain immediate.
  const [followUps, alertFollowUps] = await Promise.all([
    runTask('checkin_followups', () => runCheckinFollowUps(pool)),
    runTask('alert_confirmation_followups', () => runAlertConfirmationFollowUps(pool)),
  ]);
  results.push(followUps, alertFollowUps);

  const totalSent = results.reduce((s, r) => s + (r?.sent || 0), 0);
  const totalEligible = results.reduce((s, r) => s + (r?.total || 0), 0);

  return { ok: true, hour, minute, results, totalSent, totalEligible };
}

// ─── 9. Context-based alerts (event-triggered, not time-based) ───

const {
  checkAlertTriggers,
  generateMessage: genAlertMsg,
} = require('./notification-intelligence.service');

async function runContextAlerts(pool) {
  // Query active users with recent check-in activity
  const { rows: users } = await pool.query(`
    SELECT u.id, u.push_token,
           COALESCE(u.language_preference,'vi') AS lang,
           u.display_name, u.full_name,
           uop.birth_year, uop.gender
    FROM users u
    JOIN user_onboarding_profiles uop ON uop.user_id = u.id
    JOIN user_lifecycle ul ON ul.user_id = u.id
    LEFT JOIN user_notification_preferences np ON np.user_id = u.id
    WHERE u.push_token IS NOT NULL
      AND u.deleted_at IS NULL
      AND uop.onboarding_completed_at IS NOT NULL
      AND COALESCE(np.reminders_enabled, false) = true
      AND ul.segment IN ('active', 'semi_active')
  `);

  let sent = 0;
  for (const user of users) {
    try {
      const result = await checkAlertTriggers(pool, user.id);
      if (!result) continue;

      const notifType = 'health_alert';

      // Dedup: skip if same alert sent in last 12 hours
      const { rows: recent } = await pool.query(
        `SELECT 1 FROM notifications WHERE user_id = $1 AND type = $2
         AND created_at >= NOW() - INTERVAL '12 hours' LIMIT 1`,
        [user.id, notifType]
      );
      if (recent.length > 0) continue;

      const msg = await genAlertMsg(pool, user.id, result.trigger, user);
      const title = t('notification.health_alert_title', user.lang);

      if (
        await sendAndSave(pool, user, notifType, title, msg.text, {
          type: notifType,
          templateId: msg.templateId,
          trigger: result.trigger,
        })
      )
        sent++;
    } catch (err) {
      console.warn(`[ContextAlert] Failed for user ${user.id}:`, err.message);
    }
  }
  return { type: 'context_alerts', total: users.length, sent };
}

module.exports = {
  runBasicNotifications,
  sendAndSave,
  getPreferredHour,
  runContextAlerts,
  runReengagement,
};
