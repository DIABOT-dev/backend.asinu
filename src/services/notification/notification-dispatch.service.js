'use strict';

const { createHash } = require('node:crypto');
const { capitalizeFirstLetter } = require('../../lib/text-format');
const {
  INACTIVITY_NOTICE_TYPE,
  suppressInactivityNotification,
  isRoutineMonitoringCheckin,
} = require('../checkin/checkin-inactivity.policy');
const {
  hasReachedDailyCap,
  hasReminderOptIn,
  isOptInType,
  OPT_IN_TYPES,
  ROUTINE_SPACING_MINUTES,
} = require('./notification.policy');
const { sendPushNotification } = require('./push.notification.service');
const logger = require('../../lib/logger');
const { isStaleCheckinReminder } = require('./checkin-reminder.policy');
const { buildNotificationTopics } = require('./notification-topic.service');
const {
  SCHEDULED_REMINDER_TYPES,
  getScheduledReminderHoldUntil,
  isScheduledReminder,
} = require('./notification-schedule.policy');
const {
  getQuietHoursHoldUntil,
  resolveNotificationTimezone,
} = require('./notification-quiet-hours.policy');
const {
  getHiddenNotificationTypes,
  isHealthMetricReminderSuppressed,
} = require('./health-metric-reminders.policy');

// Every writer sharing the daily budget must use the same per-user transaction lock.
async function withNotificationTransaction(pool, userId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `notification-user:${userId}`,
    ]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function notificationEventKey(data) {
  const identity = {};
  for (const key of [
    'eventId',
    'event_id',
    'invitationId',
    'invitation_id',
    'messageId',
    'message_id',
    'paymentId',
    'payment_id',
    'orderCode',
    'order_code',
    'transactionId',
    'transaction_id',
    'assessmentId',
    'episodeId',
    'alertId',
    'checkinId',
    'attemptId',
    'logId',
    'log_id',
    'measurementId',
    'task_id',
    'patientId',
    'patient_id',
    'reengage_patient_id',
    'userId',
    'guardianId',
    'connectionId',
    'connection_id',
    'subscriptionId',
    'subscription_id',
    'feedItemId',
    'sourceUserId',
    'senderId',
    'accepterId',
    'expiresAt',
    'kind',
    'action',
    'trigger',
    'inactive_days',
  ]) {
    if (data[key] !== undefined && data[key] !== null) identity[key] = String(data[key]);
  }
  if (!Object.keys(identity).length) return null;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function explicitEventIdentity(data) {
  for (const aliases of [
    ['eventId', 'event_id'],
    ['messageId', 'message_id'],
    ['transactionId', 'transaction_id'],
    ['paymentId', 'payment_id'],
    ['orderCode', 'order_code'],
    ['invitationId', 'invitation_id'],
  ]) {
    const field = aliases.find((key) => data[key] !== undefined && data[key] !== null);
    if (field) return { aliases, value: String(data[field]) };
  }
  return { aliases: [], value: null };
}

async function insertNotificationRecord(client, {
  userId, type, title, body, data = {}, priority = 'low',
  eventKey = notificationEventKey(data), push = true, pushBody = body,
}) {
  const { rows: [notification] } = await client.query(
    `INSERT INTO notifications (user_id, type, title, message, data, priority, event_key)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING id`,
    [userId, type, capitalizeFirstLetter(title), capitalizeFirstLetter(body), JSON.stringify(data), priority, eventKey]
  );
  if (push) {
    await client.query(
      `INSERT INTO notification_push_outbox (notification_id, push_body) VALUES ($1,$2)`,
      [notification.id, capitalizeFirstLetter(pushBody)]
    );
  }
  return notification.id;
}

async function reserveNotification(
  pool,
  {
    userId,
    type,
    title,
    body,
    data = {},
    priority = 'low',
    cooldownMinutes = 5,
    spacingTypes = [],
    push = true,
    pushBody = body,
  }
) {
  if (isHealthMetricReminderSuppressed(type)) return null;
  return withNotificationTransaction(pool, userId, async (client) => {
    if (await suppressInactivityNotification(client, userId, type, data)) return null;
    if (await isStaleCheckinReminder(client, { user_id: userId, type, data })) return null;
    if (!(await hasReminderOptIn(client, userId, type, data))) return null;
    // Check family alert policy before creating the private inbox entry.
    if (
      ['med_result', 'weekly_v21', 'early_signal'].includes(type) &&
      !(await hasCurrentRecipientPermission(client, { user_id: userId, type, data }))
    ) return null;
    if (type === INACTIVITY_NOTICE_TYPE) {
      if (!(await hasCurrentRecipientPermission(client, { user_id: userId, type, data }))) return null;
      const receipt = await client.query(
        `INSERT INTO checkin_inactivity_notices (subject_user_id, recipient_user_id, inactive_since_date)
         VALUES ($1,$2,$3::date) ON CONFLICT DO NOTHING RETURNING subject_user_id`,
        [data.patient_id, userId, data.inactive_since_date]
      );
      if (!receipt.rowCount) {
        const existing = await client.query(
          `SELECT notification_id FROM checkin_inactivity_notices
           WHERE subject_user_id = $1 AND recipient_user_id = $2 AND inactive_since_date = $3::date`,
          [data.patient_id, userId, data.inactive_since_date]
        );
        // NULL means the user deleted this notice. Do not recreate it.
        return existing.rows[0]?.notification_id
          ? { notificationId: existing.rows[0].notification_id, existing: true }
          : null;
      }
    }
    let eventKey = notificationEventKey(data);
    const eventIdentity = explicitEventIdentity(data);
    const oncePerEvent = eventIdentity.value !== null &&
      ['doctor_ivr_session', 'doctor_ivr_reply', 'doctor_consultation_accepted', 'doctor_consultation_completed', 'subscription_expiring_soon'].includes(type);
    if (type === 'doctor_message' && !data.messageId && !data.message_id) {
      // Older writers may only supply a task ID. Keep distinct message text
      // in that conversation, but coalesce retries of identical content.
      eventKey = createHash('sha256')
        .update(JSON.stringify([eventKey, title, body]))
        .digest('hex');
    }
    // Different patients/events must not suppress each other's alerts. Retrying
    // a failed push reuses the same inbox row rather than consuming the cap again.
    if ((cooldownMinutes > 0 || oncePerEvent) && type !== INACTIVITY_NOTICE_TYPE) {
      const recent = await client.query(
        `SELECT id FROM notifications WHERE user_id = $1 AND type = $2
           AND (event_key IS NOT DISTINCT FROM $3 OR EXISTS (
             SELECT 1 FROM unnest($5::text[]) AS field
              WHERE data->>field = $6
           ))
           AND ($7::boolean OR created_at >= NOW() - make_interval(mins => $4) OR EXISTS (
             SELECT 1 FROM notification_push_outbox o
              WHERE o.notification_id = notifications.id
                AND o.state IN ('PENDING','RETRY','INFLIGHT') AND o.expires_at > NOW()
           ))
         ORDER BY created_at DESC LIMIT 1`,
        [
          userId,
          type,
          eventKey,
          cooldownMinutes,
          eventIdentity.aliases,
          eventIdentity.value,
          oncePerEvent,
        ]
      );
      if (recent.rows[0]) {
        const notificationId = recent.rows[0].id;
        if (push) {
          // An event may have been saved inbox-only by another writer. Attach
          // delivery without ever resetting a SENT or already pending job.
          await client.query(
            `INSERT INTO notification_push_outbox (notification_id, push_body)
             VALUES ($1,$2) ON CONFLICT DO NOTHING`,
            [notificationId, capitalizeFirstLetter(pushBody)]
          );
        }
        return { notificationId, existing: true };
      }
    }
    if (
      isOptInType(type) &&
      !isScheduledReminder(type) &&
      (await getScheduledReminderHoldUntil(client, userId))
    )
      return null;
    if (isOptInType(type) && (await hasReachedDailyCap(client, userId))) return null;
    if (spacingTypes.length) {
      const recent = await client.query(
        `SELECT 1 FROM notifications WHERE user_id = $1 AND type = ANY($2::text[])
           AND created_at >= NOW() - INTERVAL '5 minutes' LIMIT 1`,
        [userId, spacingTypes]
      );
      if (recent.rows.length) return null;
    }
    const notificationId = await insertNotificationRecord(client, {
      userId, type, title, body, data, priority, eventKey, push, pushBody,
    });
    if (type === INACTIVITY_NOTICE_TYPE) {
      await client.query(
        `UPDATE checkin_inactivity_notices SET notification_id = $4
         WHERE subject_user_id = $1 AND recipient_user_id = $2 AND inactive_since_date = $3::date`,
        [data.patient_id, userId, data.inactive_since_date, notificationId]
      );
    }
    return { notificationId, existing: false };
  });
}

async function hasCurrentRecipientPermission(client, notification) {
  const data = notification.data || {};
  if (notification.type === 'coin_card')
    return require('../v21/greeting-cards.service').canDeliver(client, notification);
  if (notification.type === 'med_result' && data.state === 'TAKEN') return false;
  if (notification.type === 'med_reminder') {
    return (await client.query(`SELECT 1 FROM med_dose_events e JOIN med_schedules s ON s.id=e.schedule_id
      JOIN user_notification_preferences n ON n.user_id=e.patient_user_id AND n.reminders_enabled
      WHERE e.id=$1 AND e.patient_user_id=$2 AND e.state='CALLING' AND s.active
        AND v21_allowed(e.patient_user_id,'medication') AND e.scheduled_at>NOW()-INTERVAL '2 hours'`,
      [data.medDoseId, notification.user_id])).rows.length > 0;
  }
  if (['coin_card','med_schedule_changed','med_consent_pending','weekly_v21'].includes(notification.type)
      && data.patientId && String(data.patientId) !== String(notification.user_id)) {
    if (notification.type === 'weekly_v21') {
      // Continue through the normal alert permission check below.
    } else {
      return require('../v21/common').hasConnection(client, data.patientId, notification.user_id);
    }
  }
  if (data.topic?.kind === 'medical_condition') {
    const profile = await client.query(
      'SELECT medical_conditions FROM user_onboarding_profiles WHERE user_id = $1',
      [notification.user_id]
    );
    // A profile edit must invalidate a queued reminder about a removed disease.
    const conditions = profile.rows[0]?.medical_conditions || [];
    const current = Array.isArray(conditions) ? conditions : [];
    const matches = current.some(
      (condition) =>
        buildNotificationTopics({ medicalConditions: [condition] }).topCondition?.code ===
        data.topic.code
    );
    if (!matches) return false;
  }
  if (data.topic?.kind === 'symptom' && data.topic.recordedAt) {
    const age = Date.now() - new Date(data.topic.recordedAt).getTime();
    if (!Number.isFinite(age) || age < 0 || age > 7 * 86400000) return false;
  }
  if (notification.type === 'health_feed') {
    const preferences = await client.query(
      'SELECT health_feed_enabled FROM user_notification_preferences WHERE user_id = $1',
      [notification.user_id]
    );
    if (preferences.rows[0]?.health_feed_enabled === false) return false;
  }
  if (notification.type === 'early_signal') {
    const assessmentId = String(data.assessmentId || '');
    if (!/^[0-9]{1,19}$/.test(assessmentId) || BigInt(assessmentId) > 9223372036854775807n)
      return false;
    const result = await client.query(
      `SELECT 1 FROM early_signal_assessments a
       JOIN user_connections c ON c.status = 'accepted'
         AND LEAST(c.requester_id, c.addressee_id) = LEAST(a.user_id, $1::integer)
         AND GREATEST(c.requester_id, c.addressee_id) = GREATEST(a.user_id, $1::integer)
         AND c.permissions->'can_receive_alerts' = 'true'::jsonb
       JOIN users subject ON subject.id = a.user_id AND subject.deleted_at IS NULL
       WHERE a.id = $2 AND (
         a.is_red_flag OR EXISTS (
           SELECT 1 FROM subscription_household_members m
           JOIN subscription_households h ON h.id = m.household_id
           WHERE m.user_id = a.user_id AND m.status = 'active' AND h.plan_code <> 'free'
             AND h.status IN ('active', 'grace_period') AND h.current_period_end > NOW()
         )
       ) LIMIT 1`,
      [notification.user_id, assessmentId]
    );
    return result.rowCount > 0;
  }
  const subjectId =
    data.patientId ||
    data.patient_id ||
    data.reengage_patient_id ||
    data.sourceUserId;
  if (!subjectId || String(subjectId) === String(notification.user_id)) return true;
  if (data.alertId && ['caregiver_alert', 'emergency'].includes(notification.type)) {
    const alert = await client.query(
      `SELECT hc.current_status, hc.flow_state, hc.triage_severity, hc.emergency_triggered
         FROM caregiver_alert_confirmations cac
         LEFT JOIN health_checkins hc ON hc.id = cac.checkin_id
        WHERE cac.id = $1 AND cac.caregiver_id = $2 AND cac.confirmed_at IS NULL`,
      [data.alertId, notification.user_id]
    );
    if (!alert.rows.length) return false;
    if (notification.type === 'caregiver_alert' && isRoutineMonitoringCheckin(alert.rows[0]))
      return false;
  }
  const result = await client.query(
    `SELECT 1 FROM user_connections c
      JOIN users subject ON subject.id = $2 AND subject.deleted_at IS NULL
     WHERE c.status = 'accepted'
       AND ((c.requester_id = $1 AND c.addressee_id = $2)
         OR (c.requester_id = $2 AND c.addressee_id = $1))
       AND COALESCE((c.permissions->>'can_receive_alerts')::boolean, false) = true
     LIMIT 1`,
    [notification.user_id, subjectId]
  );
  return result.rows.length > 0;
}

async function deliverNotification(pool, notificationId) {
  const client = await pool.connect();
  let claimed;
  try {
    await client.query('BEGIN');
    // Acquire the same user lock as reservation BEFORE locking an outbox row.
    // Separate workers/jobs must not claim two routine pushes for one user,
    // and consistent lock ordering avoids deadlocks with feed reservations.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('notification-user:' || user_id::text)) FROM notifications WHERE id = $1",
      [notificationId]
    );
    const selected = await client.query(
      `SELECT n.id, n.user_id, n.type, n.title, n.data, n.priority, n.created_at, o.push_body, o.attempts,
              u.push_token, u.deleted_at, ub.timezone, o.expires_at <= NOW() AS expired,
              NOW() AS reference_time, np.reminders_enabled, np.morning_time, np.afternoon_time,
              np.evening_time, np.morning_hour, np.evening_hour
         FROM notification_push_outbox o JOIN notifications n ON n.id = o.notification_id
         JOIN users u ON u.id = n.user_id
         LEFT JOIN user_baselines ub ON ub.user_id = n.user_id
         LEFT JOIN user_notification_preferences np ON np.user_id = n.user_id
        WHERE o.notification_id = $1
          AND ((o.state IN ('PENDING','RETRY') AND o.next_attempt_at <= NOW())
            OR (o.state = 'INFLIGHT' AND o.lease_until < NOW()))
        FOR UPDATE OF o SKIP LOCKED`,
      [notificationId]
    );
    claimed = selected.rows[0];
    if (!claimed) {
      await client.query('COMMIT');
      return { ok: false, skipped: true };
    }
    if (await isStaleCheckinReminder(client, claimed)) {
      await client.query(
        `UPDATE notification_push_outbox SET state='CANCELLED',lease_until=NULL,
          updated_at=NOW() WHERE notification_id=$1`,
        [notificationId]
      );
      await client.query(
        `UPDATE notifications SET is_read=true,read_at=COALESCE(read_at,NOW()) WHERE id=$1`,
        [notificationId]
      );
      await client.query('COMMIT');
      return { ok: false, skipped: true, reason: 'checkin_already_updated' };
    }
    if (await suppressInactivityNotification(client, claimed.user_id, claimed.type, claimed.data)) {
      await client.query(
        `UPDATE notification_push_outbox SET state = 'CANCELLED', lease_until = NULL,
          updated_at = NOW() WHERE notification_id = $1`,
        [notificationId]
      );
      await client.query('COMMIT');
      return { ok: false, skipped: true, reason: 'checkin_inactivity_paused' };
    }
    if (isHealthMetricReminderSuppressed(claimed.type)) {
      // Cancel existing jobs as well: hiding only newly-created notifications
      // would let older provider retries wake the user after the pause.
      await client.query(
        `UPDATE notification_push_outbox SET state = 'CANCELLED', lease_until = NULL,
          updated_at = NOW() WHERE notification_id = $1`,
        [notificationId]
      );
      await client.query('COMMIT');
      return { ok: false, skipped: true, reason: 'health_metric_reminders_paused' };
    }
    const optedIn = await hasReminderOptIn(client, claimed.user_id, claimed.type, claimed.data);
    const permitted = await hasCurrentRecipientPermission(client, claimed);
    if (
      claimed.expired ||
      claimed.attempts >= 5 ||
      claimed.deleted_at ||
      !optedIn ||
      !permitted ||
      !claimed.push_token
    ) {
      await client.query(
        `UPDATE notification_push_outbox SET state = 'CANCELLED', updated_at = NOW()
         WHERE notification_id = $1`,
        [notificationId]
      );
      await client.query('COMMIT');
      return {
        ok: !claimed.push_token && !claimed.deleted_at && optedIn && permitted && !claimed.expired,
        skipped: true,
      };
    }
    const quietHoldUntil = getQuietHoursHoldUntil(
      claimed,
      claimed,
      claimed.timezone,
      claimed.reference_time
    );
    if (quietHoldUntil) {
      // Preserve the inbox and durable job. Quiet hours are not a provider
      // failure: release the lease without consuming a delivery attempt.
      await client.query(
        `UPDATE notification_push_outbox SET state = 'RETRY', lease_until = NULL,
          next_attempt_at = $2, updated_at = NOW() WHERE notification_id = $1`,
        [notificationId, quietHoldUntil]
      );
      await client.query('COMMIT');
      return { ok: false, skipped: true, deferred: true, reason: 'quiet_hours' };
    }
    if (claimed.type === 'health_feed') {
      const { isWithinPushWindow } = require('../health_feed/config');
      if (
        !isWithinPushWindow(resolveNotificationTimezone(claimed.timezone), claimed.reference_time)
      ) {
        await client.query(
          `UPDATE notification_push_outbox SET state = 'RETRY', lease_until = NULL,
          next_attempt_at = NOW() + INTERVAL '30 minutes', updated_at = NOW() WHERE notification_id = $1`,
          [notificationId]
        );
        await client.query('COMMIT');
        return { ok: false, skipped: true };
      }
    }
    if (isOptInType(claimed.type)) {
      if (!isScheduledReminder(claimed.type)) {
        const scheduled = await client.query(
          `SELECT MAX(GREATEST(NOW() + make_interval(mins => $3), o.lease_until)) AS hold_until
             FROM notifications n JOIN notification_push_outbox o ON o.notification_id = n.id
            WHERE n.user_id = $1 AND n.id <> $2
              AND (n.type = ANY($4::text[]) OR LEFT(n.type, 9) = 'reminder_')
              AND NOT (n.type = ANY($5::text[]))
              AND o.expires_at > NOW() AND o.attempts < 5
              AND ((o.state IN ('PENDING','RETRY') AND o.next_attempt_at <= NOW())
                OR (o.state = 'INFLIGHT' AND o.lease_until > NOW()))`,
          [
            claimed.user_id,
            notificationId,
            ROUTINE_SPACING_MINUTES,
            [...SCHEDULED_REMINDER_TYPES],
            getHiddenNotificationTypes(),
          ]
        );
        const holdUntil =
          scheduled.rows[0]?.hold_until ||
          (await getScheduledReminderHoldUntil(client, claimed.user_id));
        if (holdUntil) {
          await client.query(
            `UPDATE notification_push_outbox SET state = 'RETRY', lease_until = NULL,
              next_attempt_at = $2, updated_at = NOW() WHERE notification_id = $1`,
            [notificationId, holdUntil]
          );
          await client.query('COMMIT');
          return { ok: false, skipped: true, deferred: true };
        }
      }
      const recent = await client.query(
        `SELECT MAX(GREATEST(o.updated_at + make_interval(mins => $4), o.lease_until)) AS next_allowed_at
           FROM notifications n JOIN notification_push_outbox o ON o.notification_id = n.id
          WHERE n.user_id = $1 AND n.id <> $2
            AND (n.type = ANY($3::text[]) OR LEFT(n.type, 9) = 'reminder_')
            AND ((o.state = 'SENT' AND o.updated_at > NOW() - make_interval(mins => $4))
              OR (o.state = 'INFLIGHT' AND o.lease_until > NOW()))`,
        [claimed.user_id, notificationId, [...OPT_IN_TYPES], ROUTINE_SPACING_MINUTES]
      );
      const nextAllowedAt = recent.rows[0]?.next_allowed_at;
      if (nextAllowedAt) {
        // Keep the inbox and durable job. Deferring is not a failed send and
        // must not consume an attempt or immediately retry on another worker.
        await client.query(
          `UPDATE notification_push_outbox SET state = 'RETRY', lease_until = NULL,
            next_attempt_at = $2, updated_at = NOW() WHERE notification_id = $1`,
          [notificationId, nextAllowedAt]
        );
        await client.query('COMMIT');
        return { ok: false, skipped: true, deferred: true };
      }
    }
    await client.query(
      `UPDATE notification_push_outbox SET state = 'INFLIGHT', attempts = attempts + 1,
        lease_until = NOW() + INTERVAL '2 minutes', updated_at = NOW() WHERE notification_id = $1`,
      [notificationId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    logger.warn('notification.claim_failed', { notificationId, error });
    return { ok: false };
  } finally {
    client.release();
  }
  let result;
  try {
    result = await sendPushNotification([claimed.push_token], claimed.title, claimed.push_body, {
      ...claimed.data,
      type: claimed.type,
    });
  } catch (error) {
    result = { ok: false, error: error.message };
  }
  const invalid = result?.invalidTokens?.includes(claimed.push_token);
  if (invalid) {
    await pool.query('UPDATE users SET push_token = NULL WHERE id = $1 AND push_token = $2', [
      claimed.user_id,
      claimed.push_token,
    ]);
  }
  const state = result?.ok ? 'SENT' : invalid || claimed.attempts + 1 >= 5 ? 'FAILED' : 'RETRY';
  await pool.query(
    `UPDATE notification_push_outbox SET state = $2, lease_until = NULL,
      next_attempt_at = NOW() + make_interval(secs => $3), updated_at = NOW()
     WHERE notification_id = $1 AND state = 'INFLIGHT' AND attempts = $4`,
    [notificationId, state, 60 * 2 ** claimed.attempts, claimed.attempts + 1]
  );
  return { ok: Boolean(result?.ok) };
}

async function retryPendingNotifications(pool, limit = 50) {
  const { rows } = await pool.query(
    `SELECT o.notification_id FROM notification_push_outbox o
      JOIN notifications n ON n.id = o.notification_id
      WHERE (o.state IN ('PENDING','RETRY') AND o.next_attempt_at <= NOW())
         OR (o.state = 'INFLIGHT' AND o.lease_until < NOW())
      ORDER BY CASE
        WHEN NOT (n.type = ANY($2::text[]) OR LEFT(n.type, 9) = 'reminder_') THEN 0
        WHEN n.type = ANY($3::text[]) OR LEFT(n.type, 9) = 'reminder_' THEN 1
        ELSE 2 END, o.next_attempt_at, o.notification_id LIMIT $1`,
    [limit, [...OPT_IN_TYPES], [...SCHEDULED_REMINDER_TYPES]]
  );
  let sent = 0;
  for (const row of rows) {
    const result = await deliverNotification(pool, row.notification_id);
    if (result.ok && !result.skipped) sent++;
  }
  return { scanned: rows.length, sent };
}

module.exports = {
  withNotificationTransaction,
  notificationEventKey,
  hasCurrentRecipientPermission,
  insertNotificationRecord,
  reserveNotification,
  deliverNotification,
  retryPendingNotifications,
};
