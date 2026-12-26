const { activeLogTypeFilter, foodAndWaterLoggingEnabled } = require('../../config/logging-availability');
/**
 * Smart Schedule Service
 *
 * Học từ hành vi thực tế của user (logs_common.occurred_at) để suy ra
 * khung giờ tối ưu cho từng loại thông báo.
 *
 * Routine health reminders use the shared system schedule.
 */

const { ROUTINE_REMINDER_HOURS, ROUTINE_REMINDER_TIMES } = require('./routine-reminder-times');
const {
  LINKED_CHECKIN_TEMPLATES,
  expandReminderTemplatePatch,
  resolveReminderTemplates,
} = require('./notification.policy');
const DEFAULTS = { water: ROUTINE_REMINDER_HOURS.afternoon };
const PREFERENCE_COLUMNS = `morning_hour, evening_hour, water_hour,
  inferred_morning_hour, inferred_evening_hour, inferred_water_hour,
  morning_time, afternoon_time, evening_time,
  inferred_morning_time, inferred_afternoon_time, inferred_evening_time,
  inferred_at, reminders_enabled, health_feed_enabled, reminder_templates`;

// Số log tối thiểu để infer (tránh kết luận từ quá ít data)
const MIN_LOGS_MORNING = 5;
const MIN_LOGS_EVENING = 5;
const MIN_LOGS_WATER = 3;
const MIN_LOGS_AFTERNOON = 3;

// Không re-infer nếu đã infer trong vòng 7 ngày
const INFER_STALE_DAYS = 7;

function hasFreshInference(inferredAt) {
  return Boolean(inferredAt) &&
    Date.now() - new Date(inferredAt).getTime() < INFER_STALE_DAYS * 86_400_000;
}

// ─── Core inference ────────────────────────────────────────────────

/**
 * Phân tích log history 60 ngày để tìm khung giờ đỉnh.
 * @returns {{ morning_hour, evening_hour, water_hour }} — null nếu không đủ data
 */
async function inferHours(pool, userId) {
  const { rows } = await pool.query(
    `SELECT
       EXTRACT(HOUR FROM occurred_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::smallint AS hour,
       log_type,
       COUNT(*)::int AS cnt
     FROM (SELECT * FROM logs_common WHERE ${activeLogTypeFilter}) logs_common
     WHERE user_id = $1
       AND occurred_at >= NOW() - INTERVAL '60 days'
     GROUP BY hour, log_type`,
    [userId]
  );

  // Tổng count theo giờ trong một khung (có thể lọc theo log_type)
  function sumByHour(minH, maxH, typeFilter = null) {
    const map = {};
    for (const r of rows) {
      if (r.hour < minH || r.hour > maxH) continue;
      if (typeFilter && r.log_type !== typeFilter) continue;
      map[r.hour] = (map[r.hour] || 0) + r.cnt;
    }
    return map;
  }

  function peakHour(byHour, minCount) {
    const total = Object.values(byHour).reduce((s, c) => s + c, 0);
    if (total < minCount) return null;
    const [hour] = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0];
    return parseInt(hour);
  }

  return {
    morning_hour: peakHour(sumByHour(5, 11), MIN_LOGS_MORNING),
    evening_hour: peakHour(sumByHour(17, 23), MIN_LOGS_EVENING),
    water_hour: foodAndWaterLoggingEnabled ? peakHour(sumByHour(10, 18, 'water'), MIN_LOGS_WATER) : null,
    afternoon_hour: peakHour(sumByHour(11, 16), MIN_LOGS_AFTERNOON),
  };
}

// ─── DB operations ─────────────────────────────────────────────────

/**
 * Refresh inferred hours nếu đã cũ hơn INFER_STALE_DAYS.
 * Truyền force=true để luôn re-infer.
 */
async function refreshInferredHours(pool, userId, { force = false } = {}) {
  if (!force) {
    const { rows } = await pool.query(
      `SELECT inferred_at FROM user_notification_preferences WHERE user_id = $1`,
      [userId]
    );
    if (hasFreshInference(rows[0]?.inferred_at)) return null;
  }

  const { inferred } = await inferAndSaveHours(pool, userId);
  return inferred;
}

async function inferAndSaveHours(pool, userId) {
  const inferred = await inferHours(pool, userId);
  const { morning_hour, evening_hour, water_hour, afternoon_hour } = inferred;
  const toTime = (h) => (h != null ? `${String(h).padStart(2, '0')}:00` : null);

  const { rows } = await pool.query(
    `INSERT INTO user_notification_preferences
       (user_id, inferred_morning_hour, inferred_evening_hour, inferred_water_hour,
        inferred_morning_time, inferred_afternoon_time, inferred_evening_time, inferred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       inferred_morning_hour   = $2,
       inferred_evening_hour   = $3,
       inferred_water_hour     = CASE WHEN ${foodAndWaterLoggingEnabled} THEN $4 ELSE user_notification_preferences.inferred_water_hour END,
       inferred_morning_time   = COALESCE($5, user_notification_preferences.inferred_morning_time),
       inferred_afternoon_time = COALESCE($6, user_notification_preferences.inferred_afternoon_time),
       inferred_evening_time   = COALESCE($7, user_notification_preferences.inferred_evening_time),
       inferred_at             = NOW()
     RETURNING ${PREFERENCE_COLUMNS}`,
    [
      userId,
      morning_hour,
      evening_hour,
      water_hour,
      toTime(morning_hour),
      toTime(afternoon_hour),
      toTime(evening_hour),
    ]
  );

  return { inferred, preferences: rows[0] };
}

/**
 * Lấy preferences của user + effective hours để trả về frontend.
 */
async function getPreferences(pool, userId, { refreshInferred = true } = {}) {
  const { rows } = await pool.query(
    `SELECT ${PREFERENCE_COLUMNS}
     FROM user_notification_preferences
     WHERE user_id = $1`,
    [userId]
  );

  let p = rows[0] ?? {};
  if (refreshInferred && !hasFreshInference(p.inferred_at)) {
    ({ preferences: p } = await inferAndSaveHours(pool, userId));
  }
  return {
    morning_hour: null,
    evening_hour: null,
    water_hour: foodAndWaterLoggingEnabled ? p.water_hour ?? null : null,

    inferred_morning_hour: null,
    inferred_evening_hour: null,
    inferred_water_hour: foodAndWaterLoggingEnabled ? p.inferred_water_hour ?? null : null,
    inferred_at: p.inferred_at ?? null,

    effective_morning_hour: ROUTINE_REMINDER_HOURS.morning,
    effective_evening_hour: ROUTINE_REMINDER_HOURS.evening,
    effective_water_hour: foodAndWaterLoggingEnabled ? p.water_hour ?? p.inferred_water_hour ?? DEFAULTS.water : null,

    morning_time: null,
    afternoon_time: null,
    evening_time: null,
    inferred_morning_time: null,
    inferred_afternoon_time: null,
    inferred_evening_time: null,
    effective_morning_time: ROUTINE_REMINDER_TIMES.morning,
    effective_afternoon_time: ROUTINE_REMINDER_TIMES.afternoon,
    effective_evening_time: ROUTINE_REMINDER_TIMES.evening,

    reminders_enabled: p.reminders_enabled === true,
    health_feed_enabled: p.health_feed_enabled !== false,
    reminder_templates: resolveReminderTemplates(p.reminder_templates),
    reminder_template_groups: LINKED_CHECKIN_TEMPLATES,
  };
}

/**
 * Store account preferences. Legacy schedule edits have no effect on the shared schedule.
 */
async function updatePreferences(
  pool,
  userId,
  {
    water_hour,
    reminders_enabled,
    health_feed_enabled,
    reminder_templates = {},
  }
) {
  const hasReminders = reminders_enabled !== undefined;
  const hasHealthFeed = health_feed_enabled !== undefined;

  const waterHour = foodAndWaterLoggingEnabled ? water_hour ?? null : null;

  if (!hasReminders && !hasHealthFeed && waterHour == null && !Object.keys(reminder_templates).length) return;

  await pool.query(
    `INSERT INTO user_notification_preferences
       (user_id, water_hour, reminders_enabled, health_feed_enabled, reminder_templates, updated_at)
     VALUES ($1, $2, $3, $4, $7::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       water_hour = COALESCE($2, user_notification_preferences.water_hour),
       reminders_enabled = CASE WHEN $5 THEN $3 ELSE user_notification_preferences.reminders_enabled END,
       health_feed_enabled = CASE WHEN $6 THEN $4 ELSE user_notification_preferences.health_feed_enabled END,
       reminder_templates = user_notification_preferences.reminder_templates || EXCLUDED.reminder_templates,
       updated_at        = NOW()`,
    [
      userId,
      waterHour,
      hasReminders ? reminders_enabled === true : false,
      hasHealthFeed ? health_feed_enabled === true : true,
      hasReminders,
      hasHealthFeed,
      JSON.stringify(expandReminderTemplatePatch(reminder_templates)),
    ]
  );
}

module.exports = { getPreferences, updatePreferences, refreshInferredHours, DEFAULTS };
