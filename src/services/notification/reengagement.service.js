'use strict';

/**
 * Re-engagement Service — Kéo user quay lại
 *
 * Targets:
 *   - semi_active (1-3 days inactive) → gentle nudge
 *   - inactive (4-7 days inactive) → concerned tone, mention symptoms
 *   - churned (>7 days inactive) → urgent + alert care-circle
 *
 * Escalation by inactive_days:
 *   D1-2: gentle nudge, mention last symptom if any
 *   D3-4: concerned, increase urgency
 *   D5-7: worried, suggest checking with family
 *   D8+:  urgent, alert care-circle
 *
 * Constraints:
 *   - Max 1 re-engagement push/day per user (dedup)
 *   - Connected people pause at 7 days; a separate durable notice informs
 *     their family once per absence (no recurring care-circle nags).
 *   - Skip if user has recent activity (lifecycle updates segment)
 */

const { getHonorifics } = require('../../lib/honorifics');
const { getUsersBySegment } = require('../profile/lifecycle.service');
const { t } = require('../../i18n');
const { formatPersonName } = require('../../lib/text-format');
const { readNotificationTopics, topicMetadata } = require('./notification-topic.service');
const { getCheckinInactivity } = require('../checkin/checkin-inactivity.policy');

// ─── Re-engagement Templates ────────────────────────────────────────────────

const REENGAGEMENT_TEMPLATES = {
  with_condition: {
    id: 'reengage_condition',
    level: 'gentle',
    titleKey: 'notification.reengagement.condition_title',
    key: 'notification.reengagement.condition',
  },
  // D1-2: gentle nudge
  d2_gentle_with_symptom: {
    id: 'reengage_d2_gentle_symptom',
    level: 'gentle',
    key: 'notification.reengagement.d2_gentle_symptom',
  },
  d2_gentle_no_symptom: {
    id: 'reengage_d2_gentle',
    level: 'gentle',
    key: 'notification.reengagement.d2_gentle',
  },

  // D3-4: concerned, mention symptom + previous severity
  d4_concerned_with_symptom: {
    id: 'reengage_d4_concerned_symptom',
    level: 'concerned',
    titleKey: 'notification.reengagement.monitoring_title',
    key: 'notification.reengagement.d4_concerned_symptom',
  },
  d4_concerned_was_severe: {
    id: 'reengage_d4_concerned_severe',
    level: 'concerned',
    titleKey: 'notification.reengagement.monitoring_alert_title',
    key: 'notification.reengagement.d4_concerned_severe',
  },
  d4_concerned_default: {
    id: 'reengage_d4_concerned',
    level: 'concerned',
    key: 'notification.reengagement.d4_concerned',
  },

  // D5-7: worried, suggest family
  d7_worried_with_symptom: {
    id: 'reengage_d7_worried_symptom',
    level: 'worried',
    titleKey: 'notification.reengagement.monitoring_alert_title',
    key: 'notification.reengagement.d7_worried_symptom',
  },
  d7_worried_default: {
    id: 'reengage_d7_worried',
    level: 'worried',
    key: 'notification.reengagement.d7_worried',
  },

  // D8+: urgent, churned
  d8_urgent: {
    id: 'reengage_d8_urgent',
    level: 'urgent',
    titleKey: 'notification.reengagement.urgent_title',
    key: 'notification.reengagement.d8_urgent',
  },

  // Care-circle alert (gửi cho gia đình)
  care_circle_alert: {
    id: 'reengage_care_circle',
    level: 'family',
    key: 'notification.reengagement.care_circle_alert',
  },
};

// ─── Escalation Level Mapping ───────────────────────────────────────────────

/**
 * Determine escalation level from inactive_days.
 * Returns: { level, includeFamily, mentionSymptom }
 */
function getEscalationLevel(inactiveDays) {
  if (inactiveDays >= 8) return { level: 'urgent', includeFamily: true, mentionSymptom: true };
  if (inactiveDays >= 5) return { level: 'worried', includeFamily: false, mentionSymptom: true };
  if (inactiveDays >= 3) return { level: 'concerned', includeFamily: false, mentionSymptom: true };
  if (inactiveDays >= 1) return { level: 'gentle', includeFamily: false, mentionSymptom: true };
  return null; // Active user, no escalation
}

// ─── Build re-engagement context ────────────────────────────────────────────

/**
 * Lightweight context query for re-engagement.
 * Includes: top symptom, last severity, lifecycle.
 */
async function buildReengagementContext(pool, userId, language = 'vi') {
  const [topics, sessionRes, lifecycleRes] = await Promise.all([
    readNotificationTopics(pool, userId, language),
    pool.query(
      `SELECT severity, created_at FROM script_sessions
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId]
    ),
    pool.query(
      `SELECT segment, inactive_days, last_checkin_at FROM user_lifecycle WHERE user_id = $1`,
      [userId]
    ),
  ]);

  const lastSession = sessionRes.rows[0];
  const sessionAge = (Date.now() - new Date(lastSession?.created_at).getTime()) / 3600000;
  return {
    topSymptom: topics.topSymptom,
    topCondition: topics.topCondition,
    lastSeverity: sessionAge >= 0 && sessionAge <= 48 ? lastSession?.severity || null : null,
    lifecycle: lifecycleRes.rows[0] || { segment: 'active', inactive_days: 0 },
  };
}

// ─── Select template based on escalation + context ──────────────────────────

function selectReengagementTemplate(ctx, escalation) {
  const hasSymptom = Boolean(ctx.topSymptom);
  const wasSevere = ctx.lastSeverity === 'high';
  const conditionTemplate = () => ({
    template: { ...REENGAGEMENT_TEMPLATES.with_condition, level: escalation.level },
  });

  if (escalation.level === 'urgent') {
    return { template: REENGAGEMENT_TEMPLATES.d8_urgent };
  }

  if (escalation.level === 'worried') {
    if (hasSymptom) return { template: REENGAGEMENT_TEMPLATES.d7_worried_with_symptom };
    if (ctx.topCondition) return conditionTemplate();
    return { template: REENGAGEMENT_TEMPLATES.d7_worried_default };
  }

  if (escalation.level === 'concerned') {
    if (hasSymptom) return { template: REENGAGEMENT_TEMPLATES.d4_concerned_with_symptom };
    if (wasSevere) return { template: REENGAGEMENT_TEMPLATES.d4_concerned_was_severe };
    if (ctx.topCondition) return conditionTemplate();
    return { template: REENGAGEMENT_TEMPLATES.d4_concerned_default };
  }

  if (escalation.level === 'gentle') {
    if (hasSymptom) return { template: REENGAGEMENT_TEMPLATES.d2_gentle_with_symptom };
    if (ctx.topCondition) return conditionTemplate();
    return { template: REENGAGEMENT_TEMPLATES.d2_gentle_no_symptom };
  }

  return null;
}

// ─── Render template ────────────────────────────────────────────────────────

function renderReengagementMessage(template, ctx, user, _escalation) {
  const lang = user.lang || 'vi';
  const h = getHonorifics(user);

  const text = t(template.key, lang, {
    callName: h.callName,
    CallName: h.CallName,
    honorific: h.honorific,
    Honorific: h.Honorific,
    selfRef: h.selfRef,
    symptom: ctx.topSymptom?.display_name || t('notification.reengagement.symptom_fallback', lang),
    condition: ctx.topCondition?.display_name || t('notification.topic.condition.other', lang),
    days: ctx.lifecycle.inactive_days || 0,
  });

  return {
    title: t(template.titleKey || 'notification.reengagement.user_title', lang),
    text,
    templateId: template.id,
    level: template.level,
    topic: topicMetadata(
      template.id === REENGAGEMENT_TEMPLATES.with_condition.id ? ctx.topCondition : ctx.topSymptom
    ),
  };
}

// ─── Generate re-engagement message for a user ──────────────────────────────

/**
 * Generate full re-engagement message + decide if should send.
 *
 * @returns {{ shouldSend: boolean, message: object, escalation: object } | null}
 */
async function generateReengagementMessage(pool, userId, user) {
  const ctx = await buildReengagementContext(pool, userId, user.lang || 'vi');

  // A user who has never checked in is new, not inactive. Legacy lifecycle
  // rows used inactive_days=999 for this case, so guard by the actual date.
  if (ctx.lifecycle.segment === 'active' || !ctx.lifecycle.last_checkin_at) {
    return null;
  }

  const escalation = getEscalationLevel(ctx.lifecycle.inactive_days);
  if (!escalation) return null;

  const selection = selectReengagementTemplate(ctx, escalation);
  if (!selection) return null;

  const message = renderReengagementMessage(selection.template, ctx, user, escalation);

  return {
    shouldSend: true,
    message,
    escalation,
    context: ctx,
  };
}

// ─── Care-circle alert (sent to family members) ─────────────────────────────

async function sendCareCircleAlert(pool, sendAndSave, patientId, patientName, inactiveDays) {
  // Get active care circle members (user_connections + can_receive_alerts)
  const { rows: guardians } = await pool.query(
    `SELECT u.id, u.push_token, u.display_name,
            COALESCE(u.language_preference, 'vi') AS lang
     FROM user_connections uc
     JOIN users u ON u.id = CASE
       WHEN uc.requester_id = $1 THEN uc.addressee_id
       ELSE uc.requester_id
     END
     WHERE (uc.requester_id = $1 OR uc.addressee_id = $1)
       AND uc.status = 'accepted'
       AND COALESCE((uc.permissions->>'can_receive_alerts')::boolean, false) = true
       AND u.deleted_at IS NULL`,
    [patientId]
  );

  let sent = 0;
  for (const guardian of guardians) {
    // Dedup: skip if alert sent in last 3 days
    const { rows: recent } = await pool.query(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'caregiver_alert'
       AND created_at >= NOW() - INTERVAL '3 days'
       AND data->>'reengage_patient_id' = $2 LIMIT 1`,
      [guardian.id, String(patientId)]
    );
    if (recent.length > 0) continue;

    // Use the person's name directly, without inferring a family role.
    const lang = guardian.lang || 'vi';
    const patientDisplay =
      formatPersonName(patientName) || t('notification.reengagement.family_fallback', lang);

    const tmpl = REENGAGEMENT_TEMPLATES.care_circle_alert;
    const text = t(tmpl.key, lang, { patientName: patientDisplay, days: inactiveDays });
    const title = t('notification.reengagement.family_title', lang);

    const ok = await sendAndSave(pool, guardian, 'caregiver_alert', title, text, {
      type: 'caregiver_alert',
      reengage_patient_id: patientId,
      inactive_days: inactiveDays,
      templateId: tmpl.id,
    });
    if (ok) sent++;
  }
  return sent;
}

// ─── Main runner — called by cron ───────────────────────────────────────────

async function runReengagement(pool, sendAndSave) {
  // Get inactive + churned + semi_active users
  // (semi_active = 1-3 days inactive — also gets gentle nudge)
  const [semiActive, inactive, churned] = await Promise.all([
    getUsersBySegment(pool, 'semi_active'),
    getUsersBySegment(pool, 'inactive'),
    getUsersBySegment(pool, 'churned'),
  ]);

  // Re-engagement only applies to users who have completed at least one
  // check-in. This excludes legacy rows with no check-in and inactive_days=999.
  const allUsers = [...semiActive, ...inactive, ...churned].filter(
    (user) => user.last_checkin_at != null
  );
  let sent = 0;
  let careAlertsSent = 0;
  let skipped = 0;

  for (const lc of allUsers) {
    try {
      // The weekly pause uses actual check-ins, not the nightly segment cache.
      // Its one-off family notice is handled by checkin-inactivity.service.
      if ((await getCheckinInactivity(pool, lc.user_id)).paused) {
        skipped++;
        continue;
      }
      // Get full user details
      const { rows: users } = await pool.query(
        `SELECT u.id, u.push_token, u.display_name, u.full_name,
                COALESCE(u.language_preference, 'vi') AS lang,
                uop.birth_year, uop.gender
         FROM users u
         LEFT JOIN user_onboarding_profiles uop ON uop.user_id = u.id
         WHERE u.id = $1 AND u.deleted_at IS NULL`,
        [lc.user_id]
      );
      if (users.length === 0) continue;
      const user = users[0];

      // Skip if no push token (still log to DB but no push)
      // Allow continue — sendAndSave handles missing token

      // Dedup: max 1 re-engagement per day
      const { rows: recent } = await pool.query(
        `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'reengagement'
         AND DATE(created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')
             = DATE(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') LIMIT 1`,
        [user.id]
      );
      if (recent.length > 0) {
        skipped++;
        continue;
      }

      // Generate message
      const result = await generateReengagementMessage(pool, user.id, user);
      if (!result || !result.shouldSend) continue;

      const ok = await sendAndSave(pool, user, 'reengagement', result.message.title, result.message.text, {
        type: 'reengagement',
        templateId: result.message.templateId,
        topic: result.message.topic,
        level: result.escalation.level,
        inactive_days: lc.inactive_days,
      });
      if (ok) sent++;

      // Care-circle alert if escalation level requires it
      if (result.escalation.includeFamily) {
        const careSent = await sendCareCircleAlert(
          pool,
          sendAndSave,
          user.id,
          user.full_name || user.display_name,
          lc.inactive_days
        );
        careAlertsSent += careSent;
      }
    } catch (err) {
      console.warn(`[Reengagement] Failed for user ${lc.user_id}:`, err.message);
    }
  }

  return {
    type: 'reengagement',
    total: allUsers.length,
    sent,
    careAlertsSent,
    skipped,
  };
}

// ─── Exports ────────────────────────────────────────────────────────────────

module.exports = {
  runReengagement,
  generateReengagementMessage,
  buildReengagementContext,
  selectReengagementTemplate,
  renderReengagementMessage,
  getEscalationLevel,
  sendCareCircleAlert,
  REENGAGEMENT_TEMPLATES,
};
