'use strict';

const { t } = require('../../i18n');
const logger = require('../../lib/logger');
const { broadcastIvrInvitationChange } = require('../integrations/doctor-chat-realtime');
const {
  withNotificationTransaction,
  insertNotificationRecord,
  deliverNotification,
} = require('../notification/notification-dispatch.service');
const { scope } = require('./ivr.service');
const batchSize = 5;
const batchCursors = new WeakMap();

async function notifyReply(pool, session, replyKind) {
  const { id, user_id: userId, task_id: taskId, tenant_id: tenantId } = session;
  const eventId = `doctor_ivr_reply:${id}:${replyKind}`;
  const notificationId = await withNotificationTransaction(pool, userId, async (client) => {
    let language;
    try {
      ({ language } = await scope(client, {
        tenant_id: tenantId,
        task_id: taskId,
        app_user_id: userId,
      }));
    } catch {
      return null;
    }
    const receipt = await client.query(
      `INSERT INTO doctor_ivr_reply_notices (session_id, reply_kind)
       VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING session_id`,
      [id, replyKind]
    );
    if (!receipt.rowCount) return null;

    // A worker on the previous version may have saved a notice after the backfill.
    const existing = await client.query(
      `SELECT 1 FROM notifications
       WHERE user_id = $1 AND type = 'doctor_ivr_reply' AND data->>'event_id' = $2`,
      [userId, eventId]
    );
    if (existing.rowCount) return null;
    return insertNotificationRecord(client, {
      userId,
      type: 'doctor_ivr_reply',
      title: t('notification.doctor_ivr_reply_title', language),
      body: t('notification.doctor_ivr_reply_body', language),
      data: { type: 'doctor_ivr_reply', sessionId: id, taskId, tenantId, event_id: eventId },
      priority: 'high',
    });
  });
  if (!notificationId) return;

  // The push queue can retry independently; the inbox deletion keeps the receipt.
  void deliverNotification(pool, notificationId).catch((error) => {
    logger.warn('notification.delivery_failed', { userId, type: 'doctor_ivr_reply', error });
  });
  if (replyKind === 'video') broadcastIvrInvitationChange(tenantId, taskId, id);
}

async function sendIvrReplyNotices(pool) {
  const cursors = batchCursors.get(pool) ?? { 0: null, video: null };
  batchCursors.set(pool, cursors);
  for (const replyKind of ['0', 'video']) {
    const { rows } = await pool.query(
      `SELECT s.id, s.tenant_id, s.task_id, s.user_id
       FROM doctor_ivr_sessions s
       WHERE ($2::uuid IS NULL OR s.id > $2)
         AND (
           ($1 = '0' AND s.status = 'replied')
           OR ($1 = 'video' AND EXISTS (
             SELECT 1 FROM doctor_ivr_events e
              WHERE e.session_id = s.id AND e.event_type = 'reply.video_added'
           ))
         )
         AND NOT EXISTS (
           SELECT 1 FROM doctor_ivr_reply_notices n
            WHERE n.session_id = s.id AND n.reply_kind = $1
         ) ORDER BY s.id LIMIT $3`,
      [replyKind, cursors[replyKind], batchSize]
    );
    // Authorize each reply at reservation time. Continue beyond a full batch
    // even if sharing has been withdrawn, then revisit it after wrapping.
    cursors[replyKind] = rows.length === batchSize ? rows.at(-1).id : null;
    for (const session of rows) await notifyReply(pool, session, replyKind);
  }
}

module.exports = { sendIvrReplyNotices };
