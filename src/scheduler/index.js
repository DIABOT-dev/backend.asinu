/**
 * In-process scheduler powered by node-cron.
 *
 * Cron expressions all run in Asia/Ho_Chi_Minh timezone so config matches the
 * product spec ("7AM Vietnam time" etc.) instead of UTC.
 *
 * Limitation: still in-process — jobs missed during downtime are not replayed.
 * Tracked in audit (#16). When traffic justifies the cost, swap for BullMQ
 * (Redis-backed, durable, distributed).
 */

const cron = require('node-cron');
const logger = require('../lib/logger');
const { captureException } = require('../lib/sentry');
const { runBasicNotifications } = require('../services/notification/basic.notification.service');
const { runNightlyCycle } = require('../services/checkin/rnd-cycle.service');
const { updateAllSegments } = require('../services/profile/lifecycle.service');
const {
  runDailyLifecycleNotifications,
  runSubscriptionExpiringSoon,
} = require('../services/notification/lifecycle.notification.service');
const {
  dispatchPendingNotifications,
  runHealthFeedCycle,
} = require('../services/health_feed/service');
const { flushCrmEventOutbox } = require('../services/integrations/crm-event.service');
const { flushDoctorTaskOutbox } = require('../services/integrations/doctor-task.service');
const { enqueueVerifiedConsultationReceipts } = require('../services/integrations/doctor-earnings-projection.service');
const checkinCall = require('../services/checkin-call/checkin-call.service');
const { notifyInactiveCareCircles } = require('../services/checkin/checkin-inactivity.service');
const earlySignal = require('../services/early-signal/early-signal.service');
const {
  retryPendingNotifications,
} = require('../services/notification/notification-dispatch.service');

const TZ = 'Asia/Ho_Chi_Minh';
const { cleanupOrphanHealthKeys } = require('../security/health-field-encryption');

/**
 * Schedule a cron job with a single-flight guard (prevents overlap if a
 * previous tick is still running) and central error capture.
 *
 * Successful runs are NOT logged by default — for jobs that tick every
 * minute that would be ~1.4k log lines/day with no signal. The handler
 * itself is expected to log when it did meaningful work. Failures are
 * always logged + sent to Sentry.
 */
function safeCron(expression, name, handler) {
  let running = false;
  cron.schedule(
    expression,
    async () => {
      if (running) {
        logger.debug('cron.skipped', { job: name, reason: 'still_running' });
        return;
      }
      running = true;
      const started = Date.now();
      try {
        await handler();
        logger.debug('cron.completed', { job: name, elapsed_ms: Date.now() - started });
      } catch (err) {
        logger.error('cron.failed', { job: name, err, elapsed_ms: Date.now() - started });
        captureException(err, { job: name });
      } finally {
        running = false;
      }
    },
    { timezone: TZ }
  );
}

function startScheduler(pool) {
  safeCron('* * * * *', 'subscription_expiry', () =>
    require('../services/payment/entitlement.service').expireDueSubscriptions(pool)
  );
  safeCron('*/15 * * * *', 'subscription_renewal_reminders', () => runSubscriptionExpiringSoon(pool));
  safeCron('*/15 * * * * *', 'v21_medication_and_coins', async () => {
    const maintenance = require('../services/v21/maintenance.service');
    await maintenance.endPausedCalls(pool);
    await require('../services/v21/medication-calls.service').tick(pool);
    await maintenance.consents(pool);
    await require('../services/v21/coins.service').processEvents(pool);
    await require('../services/v21/messages.service').processMessages(pool);
  });
  safeCron('5 0 * * *', 'v21_daily', () => require('../services/v21/maintenance.service').daily(pool));
  safeCron('0 8 * * 1', 'v21_weekly_report', () => require('../services/v21/messages.service').weekly(pool));
  // Retry key retirement after a committed account deletion if a filesystem
  // failure interrupted the initial cleanup. Database ownership is authoritative.
  safeCron('17 * * * *', 'health_key_retirement', () => cleanupOrphanHealthKeys(pool));
  safeCron('* * * * *', 'notification_push_retry', () => retryPendingNotifications(pool));
  safeCron('* * * * *', 'checkin_inactivity_notice', () => notifyInactiveCareCircles(pool));
  safeCron('* * * * *', 'checkin_gift_delivery', async () => {
    await pool.query('UPDATE gift_draw_periods SET locked_at=NOW() WHERE active AND locked_at IS NULL AND closes_at <= NOW()');
    await require('../services/checkin-gifts/gift.service').deliverFamilyEvents(pool);
    await require('../services/checkin-gifts/draw.service').deliverResults(pool);
  });
  safeCron('*/15 * * * * *', 'checkin_call', async () => {
    await checkinCall.tick(pool);
    await checkinCall.dispatchDeliveries(pool);
  });
  // Reliable Asinu -> CRM webhook delivery and retry.
  // Drain at the CRM contract limit (50 every 5 seconds = 600/minute).
  // This keeps the durable source outbox from becoming the hidden throughput cap.
  safeCron('*/5 * * * * *', 'crm_event_webhooks', async () => {
    const stats = await flushCrmEventOutbox(pool, 50);
    if (stats.sent > 0 || stats.failed > 0) {
      logger.info('cron.crm_event_webhooks.stats', stats);
    }
  });

  safeCron('*/5 * * * * *', 'doctor_task_webhooks', async () => {
    await require('../services/integrations/doctor-task-request.service').flushPaidConsultationDrafts(pool);
    const stats = await flushDoctorTaskOutbox(pool, 20);
    if (stats.sent > 0 || stats.failed > 0) {
      logger.info('cron.doctor_task_webhooks.stats', stats);
    }
  });

  safeCron('*/5 * * * *', 'doctor_earnings_projection', () => enqueueVerifiedConsultationReceipts(pool));

  // Per-minute notification tick — sends notifications for users whose configured HH:MM == now.
  safeCron('* * * * *', 'basic_notifications', async () => {
    const result = await runBasicNotifications(pool);
    if (result?.totalSent > 0) {
      logger.info('cron.basic_notifications.sent', {
        sent: result.totalSent,
        time: `${result.hour}:${String(result.minute).padStart(2, '0')}`,
      });
    }
  });

  safeCron('* * * * *', 'health_feed_notifications', async () => {
    const result = await dispatchPendingNotifications(pool);
    if (result?.sent > 0) {
      logger.info('cron.health_feed_notifications.sent', {
        sent: result.sent,
        scanned: result.scanned,
        skipped: result.skipped,
      });
    }
  });

  // Daily chat history cleanup at 03:00 VN time.
  safeCron('0 3 * * *', 'chat_history_cleanup', async () => {
    await pool.query('SELECT cleanup_chat_histories()');
  });

  // Lifecycle segment update at 01:00 VN time (before R&D cycle).
  safeCron('0 1 * * *', 'lifecycle_update', async () => {
    const stats = await updateAllSegments(pool);
    logger.info('cron.lifecycle_update.stats', { stats });
  });

  // R&D nightly cycle at 02:00 VN time.
  safeCron('0 2 * * *', 'rnd_cycle', async () => {
    const stats = await runNightlyCycle(pool);
    logger.info('cron.rnd_cycle.stats', { stats });
  });

  // Daily lifecycle notifications at 07:00 VN time.
  safeCron('0 7 * * *', 'lifecycle_notifications', async () => {
    const dayOfWeek = new Date(new Date().toLocaleString('en-US', { timeZone: TZ })).getDay();
    const stats = await runDailyLifecycleNotifications(pool, { dayOfWeek });
    logger.info('cron.lifecycle_notifications.stats', { stats });
  });

  safeCron('0 */6 * * *', 'health_feed_cycle', async () => {
    const stats = await runHealthFeedCycle(pool);
    logger.info('cron.health_feed_cycle.stats', { stats });
  });

  safeCron('0 8 * * 1', 'early_signal_weekly', async () => {
    const stats = await earlySignal.runWeekly(pool);
    logger.info('cron.early_signal_weekly.stats', stats);
  });

  // Daily database log cleanup at 03:30 VN time.
  safeCron('30 3 * * *', 'database_log_cleanup', async () => {
    // Giữ ai_logs trong 90 ngày
    await pool.query("DELETE FROM ai_logs WHERE created_at < NOW() - INTERVAL '90 days'");
    // Giữ fallback_logs trong 30 ngày
    await pool.query("DELETE FROM fallback_logs WHERE created_at < NOW() - INTERVAL '30 days'");
    // Giữ user_activity_logs trong 90 ngày
    await pool.query(
      "DELETE FROM user_activity_logs WHERE created_at < NOW() - INTERVAL '90 days'"
    );
    logger.info('cron.database_log_cleanup.completed');
  });
}

module.exports = { startScheduler };
