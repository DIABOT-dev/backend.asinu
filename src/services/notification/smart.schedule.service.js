/**
 * Smart Schedule Service
 *
 * Học từ hành vi thực tế của user (logs_common.occurred_at) để suy ra
 * khung giờ tối ưu cho từng loại thông báo.
 *
 * Effective hour = user-set → inferred → system default
 */

const DEFAULTS = { morning: 8, evening: 21, water: 14 };
const DEFAULT_TIMES = { morning: '08:00', afternoon: '14:00', evening: '21:00' };
const PREFERENCE_COLUMNS = `morning_hour, evening_hour, water_hour,
  inferred_morning_hour, inferred_evening_hour, inferred_water_hour,
  morning_time, afternoon_time, evening_time,
  inferred_morning_time, inferred_afternoon_time, inferred_evening_time,
  inferred_at, reminders_enabled, health_feed_enabled`;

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
     FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') logs_common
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
    water_hour: peakHour(sumByHour(10, 18, 'water'), MIN_LOGS_WATER),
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
       inferred_water_hour     = $4,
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
    morning_hour: p.morning_hour ?? null,
    evening_hour: p.evening_hour ?? null,
    water_hour: p.water_hour ?? null,

    inferred_morning_hour: p.inferred_morning_hour ?? null,
    inferred_evening_hour: p.inferred_evening_hour ?? null,
    inferred_water_hour: p.inferred_water_hour ?? null,
    inferred_at: p.inferred_at ?? null,

    // Giờ thực tế sẽ dùng: user-set → inferred → default
    effective_morning_hour: p.morning_hour ?? p.inferred_morning_hour ?? DEFAULTS.morning,
    effective_evening_hour: p.evening_hour ?? p.inferred_evening_hour ?? DEFAULTS.evening,
    effective_water_hour: p.water_hour ?? p.inferred_water_hour ?? DEFAULTS.water,

    // HH:MM time strings (new)
    morning_time: p.morning_time ?? null,
    afternoon_time: p.afternoon_time ?? null,
    evening_time: p.evening_time ?? null,
    inferred_morning_time: p.inferred_morning_time ?? null,
    inferred_afternoon_time: p.inferred_afternoon_time ?? null,
    inferred_evening_time: p.inferred_evening_time ?? null,
    effective_morning_time: p.morning_time ?? p.inferred_morning_time ?? DEFAULT_TIMES.morning,
    effective_afternoon_time:
      p.afternoon_time ?? p.inferred_afternoon_time ?? DEFAULT_TIMES.afternoon,
    effective_evening_time: p.evening_time ?? p.inferred_evening_time ?? DEFAULT_TIMES.evening,

    reminders_enabled: p.reminders_enabled === true,
    health_feed_enabled: p.health_feed_enabled !== false,
  };
}

/**
 * Lưu preferences do user chọn. Truyền null để reset về auto.
 */
async function updatePreferences(
  pool,
  userId,
  {
    morning_hour,
    evening_hour,
    water_hour,
    reminders_enabled,
    health_feed_enabled,
    morning_time,
    afternoon_time,
    evening_time,
  }
) {
  const hasReminders = reminders_enabled !== undefined;
  const hasHealthFeed = health_feed_enabled !== undefined;

  // Also sync hour from time string for backward compat with cron. Reject
  // malformed text here as a second line of defence behind the controller.
  const normalizeTime = (time, name) => {
    if (time === null || time === undefined) return time;
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new Error(`Invalid ${name}`);
    }
    return time;
  };
  const normalizedMorningTime = normalizeTime(morning_time, 'morning_time');
  const normalizedAfternoonTime = normalizeTime(afternoon_time, 'afternoon_time');
  const normalizedEveningTime = normalizeTime(evening_time, 'evening_time');
  const extractHour = (time) => (time ? Number(time.slice(0, 2)) : undefined);
  const mh = morning_time !== undefined ? extractHour(morning_time) : morning_hour;
  const eh = evening_time !== undefined ? extractHour(evening_time) : evening_hour;

  await pool.query(
    `INSERT INTO user_notification_preferences
       (user_id, morning_hour, evening_hour, water_hour,
        morning_time, afternoon_time, evening_time,
        reminders_enabled, health_feed_enabled, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       morning_hour      = COALESCE($2, user_notification_preferences.morning_hour),
       evening_hour      = COALESCE($3, user_notification_preferences.evening_hour),
       water_hour        = COALESCE($4, user_notification_preferences.water_hour),
       morning_time      = CASE WHEN $10 THEN $5 ELSE user_notification_preferences.morning_time END,
       afternoon_time    = CASE WHEN $11 THEN $6 ELSE user_notification_preferences.afternoon_time END,
       evening_time      = CASE WHEN $12 THEN $7 ELSE user_notification_preferences.evening_time END,
       reminders_enabled = CASE WHEN $13 THEN $8 ELSE user_notification_preferences.reminders_enabled END,
       health_feed_enabled = CASE WHEN $14 THEN $9 ELSE user_notification_preferences.health_feed_enabled END,
       updated_at        = NOW()`,
    [
      userId,
      mh ?? null,
      eh ?? null,
      water_hour ?? null,
      normalizedMorningTime ?? null,
      normalizedAfternoonTime ?? null,
      normalizedEveningTime ?? null,
      hasReminders ? reminders_enabled === true : false,
      hasHealthFeed ? health_feed_enabled === true : true,
      normalizedMorningTime !== undefined,
      normalizedAfternoonTime !== undefined,
      normalizedEveningTime !== undefined,
      hasReminders,
      hasHealthFeed,
    ]
  );
}

module.exports = { getPreferences, updatePreferences, refreshInferredHours, DEFAULTS };
