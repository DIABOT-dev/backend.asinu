const { activeLogTypeFilter } = require('../../config/logging-availability');
/**
 * Lifecycle Notifications — daily cron
 *
 * Bao gồm:
 *  - subscription_expiring_soon (3 ngày trước hết hạn, dedup theo expires_at)
 *  - weekly_wellness_summary (Chủ nhật)
 *  - profile_incomplete (3 ngày sau signup, chỉ 1 lần)
 */

const { sendAndSave } = require('./basic.notification.service');
const { t } = require('../../i18n');
const { getHonorifics } = require('../../lib/honorifics');
const { enqueueCrmEvent } = require('../integrations/crm-event.service');

const EXPIRING_DAYS_BEFORE = 3;
const PROFILE_INCOMPLETE_DAYS_AFTER_SIGNUP = 3;

/**
 * Notify An Tam plan owners whose subscription expires soon.
 * One reminder per paid period.
 */
async function runSubscriptionExpiringSoon(pool) {
  const { rows } = await pool.query(
    `SELECT u.id, u.push_token, h.current_period_end AS subscription_expires_at,
            COALESCE(u.language_preference, 'vi') AS lang
     FROM subscription_households h
     JOIN users u ON u.id = h.owner_user_id
     WHERE h.plan_code <> 'free' AND h.status IN ('active', 'grace_period')
       AND h.current_period_end IS NOT NULL
       AND h.current_period_end > NOW()
       AND h.current_period_end <= NOW() + INTERVAL '${EXPIRING_DAYS_BEFORE} days'
       AND u.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.user_id = u.id
           AND n.type = 'subscription_expiring_soon'
           AND n.data->>'expiresAt' = to_char(h.current_period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       )`
  );

  let sent = 0;
  for (const u of rows) {
    const lang = u.lang;
    const days = Math.max(
      1,
      Math.ceil((new Date(u.subscription_expires_at) - new Date()) / (24 * 60 * 60 * 1000))
    );
    const expiresAt = new Date(u.subscription_expires_at).toISOString();

    // The notification scheduler is also the source of truth for the CRM
    // lifecycle event. A stable event id prevents duplicate CRM rows while
    // this 3-day window is scanned on every scheduler run.
    await enqueueCrmEvent(
      pool,
      'subscription.expiring',
      {
        user_id: String(u.id),
        state: 'paid',
        status: 'expiring',
        expires_at: expiresAt,
      },
      { event_id: `subscription.expiring:${u.id}:${expiresAt}` }
    );

    const ok = await sendAndSave(
      pool,
      { id: u.id, push_token: u.push_token },
      'subscription_expiring_soon',
      t('push.subscription_expiring_title', lang),
      t('push.subscription_expiring_body', lang, { days }),
      { expiresAt, days: String(days), eventId: `subscription.expiring:${u.id}:${expiresAt}` },
      null,
      { waitForPush: false }
    );
    if (ok) sent++;
  }
  return { checked: rows.length, sent };
}

/**
 * Weekly wellness summary — Sunday 07:00 VN.
 * Counts logs from last 7 days. Skip users with 0 logs to avoid noise.
 */
async function runWeeklyWellnessSummary(pool) {
  const { rows } = await pool.query(
    `SELECT u.id, u.push_token,
            u.full_name, u.display_name, uop.birth_year, uop.gender,
            COALESCE(u.language_preference, 'vi') AS lang,
            COALESCE((
              SELECT COUNT(*) FROM logs_common l
              WHERE l.user_id = u.id
                AND (${activeLogTypeFilter})
                AND l.occurred_at BETWEEN NOW() - INTERVAL '7 days' AND NOW()
            ), 0) AS log_count
     FROM users u
     LEFT JOIN user_onboarding_profiles uop ON uop.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND u.push_token IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.user_id = u.id
           AND n.type = 'weekly_wellness_summary'
           AND n.created_at >= NOW() - INTERVAL '6 days'
       )`
  );

  let sent = 0;
  for (const u of rows) {
    if (Number(u.log_count) === 0) continue; // Skip users with no activity
    const lang = u.lang;
    const ok = await sendAndSave(
      pool,
      { id: u.id, push_token: u.push_token },
      'weekly_wellness_summary',
      t('push.weekly_wellness_title', lang),
      t('push.weekly_wellness_body', lang, { ...getHonorifics(u), count: u.log_count }),
      { weekLogs: String(u.log_count) }
    );
    if (ok) sent++;
  }
  return { checked: rows.length, sent };
}

/**
 * Profile incomplete reminder — 3 days after signup, once.
 * Definition of incomplete: missing display_name OR no onboarding profile row.
 */
async function runProfileIncomplete(pool) {
  const { rows } = await pool.query(
    `SELECT u.id, u.push_token, COALESCE(u.language_preference, 'vi') AS lang
     FROM users u
     LEFT JOIN user_onboarding_profiles uop ON uop.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND u.created_at <= NOW() - INTERVAL '${PROFILE_INCOMPLETE_DAYS_AFTER_SIGNUP} days'
       AND u.created_at >= NOW() - INTERVAL '${PROFILE_INCOMPLETE_DAYS_AFTER_SIGNUP + 1} days'
       AND (u.display_name IS NULL OR uop.user_id IS NULL OR uop.gender IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.user_id = u.id AND n.type = 'profile_incomplete'
       )`
  );

  let sent = 0;
  for (const u of rows) {
    const lang = u.lang;
    const ok = await sendAndSave(
      pool,
      { id: u.id, push_token: u.push_token },
      'profile_incomplete',
      t('push.profile_incomplete_title', lang),
      t('push.profile_incomplete_body', lang),
      {}
    );
    if (ok) sent++;
  }
  return { checked: rows.length, sent };
}

/**
 * Run all daily lifecycle notifications. Call once per day.
 */
async function runDailyLifecycleNotifications(pool, { dayOfWeek = null } = {}) {
  const results = {
    profileIncomplete: await runProfileIncomplete(pool).catch((e) => ({ error: e.message })),
  };
  // Weekly summary only on Sunday (dayOfWeek=0)
  if (dayOfWeek === 0) {
    results.weeklyWellness = await runWeeklyWellnessSummary(pool).catch((e) => ({
      error: e.message,
    }));
  }
  return results;
}

module.exports = {
  runSubscriptionExpiringSoon,
  runWeeklyWellnessSummary,
  runProfileIncomplete,
  runDailyLifecycleNotifications,
};
