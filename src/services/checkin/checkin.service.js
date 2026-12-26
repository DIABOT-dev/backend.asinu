/**
 * Health Check-in Service
 *
 * Flow states:
 *   monitoring  — "Tôi ổn", check lại lúc 21h
 *   follow_up   — "Hơi mệt", check lại sau 3h → 4h
 *   high_alert  — "Rất mệt", check lại sau 2h
 *   resolved    — Người dùng xác nhận đã ổn
 *
 * Routine "fine" monitoring never becomes a family alert just for missing a reply.
 * No-response escalation for symptomatic sessions (smart alert via shouldAlertFamily):
 *   miss × 1 → push nhắc
 *   miss × 2+ → smart decision based on severity, age, time of day, history
 *     - high_severity → always alert
 *     - elderly (65+) → alert after 1 miss
 *     - nighttime (22h-6h) → alert after 1 miss
 *     - habitual non-responder → alert after 3 misses
 *     - normal user → alert after 2 misses
 *   miss × 4+ → mark resolved to stop spamming
 */

const { deliverNotification } = require('../notification/notification-dispatch.service');
const { reminderTemplatesEnabledSql } = require('../notification/notification.policy');
const { readAdaptiveState, protectAdaptiveState, validateAdaptiveAnswers } = require('./adaptive-question.service');
const { isCompactStep, validateCompactAnswers } = require('./compact-interview.service');
const { getPatientRoleForCaregiver } = require('../../lib/relation');
const {
  getNextTriageQuestion,
  buildContinuityMessage,
  calcFollowUpHours,
} = require('./checkin.ai.service');
const { saveSymptomLogs } = require('./symptom-tracker.service');
const {
  dispatch: dispatchNotification,
} = require('../../core/notification/notification.orchestrator');
const { trackEvent } = require('../profile/engagement.service');
const { updateMissionProgress } = require('../missions/missions.service');
const { emitCrmEventAsync } = require('../integrations/crm-event.service');
const { t } = require('../../i18n');
const { getHonorifics } = require('../../lib/honorifics');
const { createHash, randomUUID } = require('crypto');
const { cacheGet, cacheSet, cacheDel } = require('../../lib/redis');
const { assessBloodPressure, bloodPressureMetricStatus } = require('../../lib/blood-pressure');
const { buildCheckinContext, applyIllusion } = require('../../core/checkin/illusion-layer');
const { rebuildPatientHealthTimeline } = require('../health/health-timeline.service');
const logger = require('../../lib/logger');
const checkinCallService = require('../checkin-call/checkin-call.service');
const {
  createCancelCheckpoint,
  publicCheckinSession,
  phaseIdOf,
  isCompletedCheckinResult,
} = require('./checkin-cancellation.service');
const { isRoutineMonitoringCheckin } = require('./checkin-inactivity.policy');
const { buildPatientContext } = require('./patient-context.service');
const { withCheckinAiWait } = require('../ai/checkin-wait-policy.service');
const { resetCheckinForDay } = require('./checkin-reset.service');
const console = { log: logger.debug, error: logger.error, warn: logger.warn };
const earlySignalJobs = new Map();

function evaluateEarlySignalAfterSymptoms(pool, userId, checkinId, answers, sessionDate, canonicalSymptoms) {
  // Loaded at runtime because the notification service imports this module.
  const earlySignalService = require('../early-signal/early-signal.service');
  const fingerprint = require('crypto')
    .createHash('sha256')
    .update(JSON.stringify(answers || []))
    .digest('hex')
    .slice(0, 16);
  const write = canonicalSymptoms === undefined
    ? saveSymptomLogs(pool, userId, checkinId, answers, sessionDate)
    : saveSymptomLogs(pool, userId, checkinId, answers, sessionDate, canonicalSymptoms);
  const pending = write
    .then(() =>
      earlySignalService.evaluateAfterNewHealthData(
        pool,
        userId,
        `checkin:${checkinId}:${fingerprint}`,
        { patientPresent: true }
      )
    )
    .catch((error) =>
      logger.warn('early_signal.checkin_evaluation_failed', {
        userId,
        checkinId,
        error: error.message || String(error),
      })
    );
  if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') {
    const key = `${userId}:${checkinId}`;
    const jobs = earlySignalJobs.get(key) || new Set();
    jobs.add(pending);
    earlySignalJobs.set(key, jobs);
    void pending.finally(() => {
      jobs.delete(pending);
      if (!jobs.size) earlySignalJobs.delete(key);
    });
  }
}

// ─── Priority map ────────────────────────────────────────────────
const TYPE_PRIORITY = {
  emergency: 'critical',
  checkin_followup_urgent: 'high', // Legacy name for a repeated missed follow-up.
  health_alert: 'high',
  caregiver_alert: 'high',
  checkin_followup: 'high',
  morning_checkin: 'medium',
  care_circle_invitation: 'medium',
  care_circle_accepted: 'medium',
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
};

/**
 * Send push notification AND save in-app notification to DB.
 * @param {object} pool
 * @param {number} userId - recipient user id
 * @param {string|null} pushToken - may be null (skip push)
 * @param {string} type
 * @param {string} title
 * @param {string} body
 * @param {object} data
 */
async function sendCheckinNotification(pool, userId, pushToken, type, title, body, data = {}) {
  const priority = TYPE_PRIORITY[type] || 'low';

  // Orchestrator controls cooldown — only send push if DB insert succeeds
  let dispatched = null;
  try {
    dispatched = await dispatchNotification(pool, { userId, type, title, body, data, priority });
    console.log(
      `[NOTIF] dispatchNotification type=${type} userId=${userId} ok=${dispatched?.ok} id=${dispatched?.notificationId}`
    );
  } catch (e) {
    console.error(`[NOTIF] dispatchNotification FAILED:`, e.message);
    return;
  }

  if (!dispatched) {
    console.log(`[NOTIF] push skipped type=${type} userId=${userId} — cooldown`);
    return;
  }

  // Resolve the current token at delivery time; retain failed sends for retry.
  await deliverNotification(pool, dispatched.notificationId);
}

const TZ = 'Asia/Ho_Chi_Minh';

// Ngưỡng risk score để cảnh báo gia đình tự động
const _FAMILY_ALERT_RISK_THRESHOLD = 30;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Lấy tên ngắn từ full name (tên cuối cùng trong tên Việt Nam).
 * "Dương Anh Đức" → "Đức"
 * "Nguyễn Thị Mai" → "Mai"
 */
function getShortName(fullName) {
  if (!fullName) return '';
  const parts = fullName.trim().split(/\s+/);
  return parts[parts.length - 1];
}

/** 21:00 VN time today — fixed timezone calculation */
function todayEvening9pm() {
  const vnDateStr = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
  const t = new Date(`${vnDateStr}T21:00:00+07:00`);
  // If already past 21:00 VN, push to tomorrow 21:00
  return t <= new Date() ? new Date(t.getTime() + 24 * 60 * 60 * 1000) : t;
}

/** now + hours in UTC */
function hoursFromNow(h) {
  return new Date(Date.now() + h * 60 * 60 * 1000);
}

/** Check-in session date: resets at 05:00 VN (not midnight).
 *  Before 05:00 → use previous calendar day. */
function checkinDateVN(offsetDays = 0, reference = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(reference)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)])
  );
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  date.setUTCDate(date.getUTCDate() + offsetDays - (parts.hour < 5 ? 1 : 0));
  return date.toISOString().slice(0, 10);
}

/** Calculate next follow-up time based on flow + checkin count */
function calcNextCheckin(flowState, currentStatus, followUpCount = 0, followUpHoursFromAI = null) {
  if (flowState === 'resolved') return null;
  if (flowState === 'monitoring') return todayEvening9pm();
  // Nếu AI trả về followUpHours → dùng luôn
  if (followUpHoursFromAI) return hoursFromNow(followUpHoursFromAI);
  if (flowState === 'high_alert') return hoursFromNow(followUpCount === 0 ? 1 : 2);
  // follow_up: first = 3h, subsequent = 4h
  return hoursFromNow(followUpCount === 0 ? 3 : 4);
}

// ─── Get yesterday's session ─────────────────────────────────────────────────

/**
 * Lấy session ngày hôm qua (dùng cho Continuity Check).
 */
async function getYesterdaySession(pool, userId) {
  const yesterday = checkinDateVN(-1);
  const { rows } = await pool.query(
    `SELECT session_date, initial_status, triage_summary, triage_severity, flow_state
     FROM health_checkins WHERE user_id = $1 AND session_date = $2`,
    [userId, yesterday]
  );
  return rows[0] || null;
}

// ─── Get today's session ─────────────────────────────────────────────────────

async function getTodayCheckin(pool, userId, requestLang = null) {
  const [sessionRes, profileRes, yesterdaySession] = await Promise.all([
    pool.query(`SELECT * FROM health_checkins WHERE user_id = $1 AND session_date = $2`, [
      userId,
      checkinDateVN(),
    ]),
    pool.query(`SELECT COALESCE(language_preference, 'vi') AS lang FROM users WHERE id = $1`, [
      userId,
    ]),
    getYesterdaySession(pool, userId),
  ]);

  const stored = sessionRes.rows[0] || null;
  const session = publicCheckinSession(stored);
  const lang = requestLang || profileRes.rows[0]?.lang || 'vi';
  const continuityMessage = buildContinuityMessage(yesterdaySession, lang);

  return { session, continuityMessage };
}

// ─── Start / record initial check-in ─────────────────────────────────────────

/**
 * Create or update today's check-in with user's initial status.
 * Called when user responds to morning push or taps "Update sức khoẻ".
 */
async function archiveCheckinOccurrence(pool, session) {
  if (!session) return;
  const state = session.triage_state || {};
  const assessment = isCompletedCheckinResult(session) && state.completed?.result
    ? {
        phase: state.phase,
        phase_id: phaseIdOf(session),
        baseline_answers: state.baseline_answers,
        completed: state.completed,
      }
    : null;
  await pool.query(
    `INSERT INTO health_checkin_occurrences
       (checkin_id, user_id, session_date, source, initial_status, current_status,
        flow_state, body_locations, body_location_other, triage_messages,
        triage_summary, triage_severity, family_alerted, emergency_triggered,
        started_at, completed_at, snapshot_updated_at, triage_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18::jsonb)
     ON CONFLICT (checkin_id, snapshot_updated_at) DO NOTHING`,
    [
      session.id,
      session.user_id,
      session.session_date,
      session.occurrence_source || 'scheduled',
      session.initial_status,
      session.current_status,
      session.flow_state,
      session.body_locations,
      session.body_location_other,
      JSON.stringify(session.triage_messages || []),
      session.triage_summary,
      session.triage_severity,
      session.family_alerted,
      session.emergency_triggered,
      session.occurrence_started_at || session.created_at || new Date(),
      session.triage_completed_at || session.resolved_at || session.updated_at || new Date(),
      session.updated_at || new Date(),
      assessment ? JSON.stringify(assessment) : null,
    ]
  );
}

async function startCheckin(
  pool,
  userId,
  status,
  bodyLocations = null,
  bodyLocationOther = null,
  { restart = false, source = 'scheduled' } = {}
) {
  const date = checkinDateVN();

  let restartExisting = false;
  let cancelCheckpoint = null;
  if (restart) {
    const { rows: existingRows } = await pool.query(
      `SELECT * FROM health_checkins WHERE user_id = $1 AND session_date = $2`,
      [userId, date]
    );
    const existing = existingRows[0] || null;
    // An active emergency must be resolved through its follow-up flow. A new
    // instant check-in must never silently erase an outstanding high alert.
    if (existing && existing.flow_state !== 'high_alert') {
      cancelCheckpoint = createCancelCheckpoint(existing);
      await archiveCheckinOccurrence(pool, existing);
      restartExisting = true;
    }
  }

  let flowState;
  if (status === 'fine') flowState = 'monitoring';
  else if (status === 'tired' || status === 'specific_concern') flowState = 'follow_up';
  else flowState = 'high_alert';

  const nextAt = calcNextCheckin(flowState, status, 0);

  // bodyLocations là array (mới). Cũng giữ body_location single = locations[0]
  // cho backward compat với code cũ đang đọc body_location.
  const locArr = Array.isArray(bodyLocations) && bodyLocations.length > 0 ? bodyLocations : null;
  const locFirst = locArr ? locArr[0] : null;

  const { rows } = await pool.query(
    `INSERT INTO health_checkins
       (user_id, session_date, initial_status, current_status, flow_state,
        next_checkin_at, last_response_at, no_response_count,
        body_location, body_locations, body_location_other,
        occurrence_source, occurrence_started_at, updated_at)
     VALUES ($1,$2,$3,$3,$4,$5,NOW(),0,$6,$7,$8,$10,NOW(),NOW())
     ON CONFLICT (user_id, session_date) DO UPDATE SET
       initial_status      = CASE WHEN $9 THEN $3 ELSE health_checkins.initial_status END,
       current_status      = CASE WHEN $9 THEN $3
                                  WHEN health_checkins.flow_state = 'high_alert' AND $3 = 'fine'
                                  THEN health_checkins.current_status ELSE $3 END,
       flow_state          = CASE WHEN $9 THEN $4
                                  WHEN health_checkins.flow_state = 'high_alert' AND $4 IN ('monitoring', 'follow_up')
                                  THEN 'high_alert' ELSE $4 END,
       next_checkin_at     = CASE WHEN $9 THEN $5
                                  WHEN health_checkins.flow_state = 'high_alert' AND $4 IN ('monitoring', 'follow_up')
                                  THEN health_checkins.next_checkin_at ELSE $5 END,
       last_response_at    = NOW(),
       no_response_count   = 0,
       body_location       = CASE WHEN $9 THEN $6 ELSE COALESCE($6, health_checkins.body_location) END,
       body_locations      = CASE WHEN $9 THEN $7 ELSE COALESCE($7, health_checkins.body_locations) END,
       body_location_other = CASE WHEN $9 THEN $8 ELSE COALESCE($8, health_checkins.body_location_other) END,
       triage_messages     = CASE WHEN $9 THEN '[]'::jsonb ELSE health_checkins.triage_messages END,
       triage_summary      = CASE WHEN $9 THEN NULL ELSE health_checkins.triage_summary END,
       triage_severity     = CASE WHEN $9 THEN NULL ELSE health_checkins.triage_severity END,
       triage_completed_at = CASE WHEN $9 THEN NULL ELSE health_checkins.triage_completed_at END,
       triage_state        = CASE WHEN $9 THEN $11::jsonb ELSE health_checkins.triage_state END,
       family_alerted      = CASE WHEN $9 THEN FALSE ELSE health_checkins.family_alerted END,
       family_alerted_at   = CASE WHEN $9 THEN NULL ELSE health_checkins.family_alerted_at END,
       emergency_triggered = CASE WHEN $9 THEN FALSE ELSE health_checkins.emergency_triggered END,
       emergency_location  = CASE WHEN $9 THEN NULL ELSE health_checkins.emergency_location END,
       occurrence_source   = CASE WHEN $9 THEN $10 ELSE health_checkins.occurrence_source END,
       occurrence_started_at = CASE WHEN $9 THEN NOW() ELSE health_checkins.occurrence_started_at END,
       resolved_at         = CASE WHEN $9 THEN NULL
                                  WHEN $3 = 'fine' AND health_checkins.flow_state = 'monitoring'
                                  THEN health_checkins.resolved_at ELSE NULL END,
       updated_at          = NOW()
     RETURNING *`,
    [
      userId,
      date,
      status,
      flowState,
      nextAt,
      locFirst,
      locArr,
      bodyLocationOther,
      restartExisting,
      source,
      JSON.stringify(cancelCheckpoint ? { cancel_checkpoint: cancelCheckpoint } : {}),
    ]
  );

  // A manual check-in is authoritative: stop every active automated call flow
  // so relatives are not contacted after the user has already responded.
  await checkinCallService.cancelActiveForManualCheckin(pool, userId);

  // Track engagement event
  trackEvent(pool, userId, 'checkin_response', { status, flowState }).catch(() => {});

  emitCrmEventAsync(
    pool,
    'checkin.started',
    {
      user_id: String(userId),
      checkin_id: rows[0]?.id ? String(rows[0].id) : null,
      status,
      flow_state: flowState,
    },
    { event_id: `checkin.started:${userId}:${date}:${rows[0]?.updated_at || Date.now()}` }
  );

  // Invalidate health score cache
  await cacheDel(`health:score:${userId}`);

  // Mark daily_checkin mission as completed
  updateMissionProgress(pool, userId, 'daily_checkin', 1, { goal: 1 }).catch(() => {});

  await require('../checkin-gifts/gift.service').safeAssign(pool, userId, rows[0]);
  return rows[0];
}

// ─── Record follow-up response ────────────────────────────────────────────────

/**
 * User responded to a follow-up push.
 * Updates flow state and schedules next check-in.
 */
async function recordFollowUp(pool, userId, checkinId, newStatus) {
  // Get current session
  const { rows: cur } = await pool.query(
    `SELECT * FROM health_checkins WHERE id = $1 AND user_id = $2`,
    [checkinId, userId]
  );
  if (!cur.length) return null;
  const session = cur[0];

  // Already resolved — nothing to update
  if (session.flow_state === 'resolved') return session;

  let flowState = session.flow_state;
  let resolvedAt = null;

  if (newStatus === 'fine') {
    if (session.flow_state === 'monitoring') {
      // Evening confirmation after a "fine" morning → fully resolved
      flowState = 'resolved';
      resolvedAt = new Date();
    } else {
      // Recovering from tired/high_alert → back to light monitoring
      flowState = 'monitoring';
    }
  } else if (newStatus === 'very_tired' || session.flow_state === 'high_alert') {
    // Escalate or maintain high alert
    flowState = 'high_alert';
  } else {
    flowState = 'follow_up';
  }

  // Count how many follow-up responses so far (dựa trên triage_messages đã có)
  const triageMessages = session.triage_messages || [];
  const followUpCount = triageMessages.filter((m) => m.role === 'user').length;

  const nextAt = calcNextCheckin(flowState, newStatus, followUpCount);

  if (isCompletedCheckinResult(session)) await archiveCheckinOccurrence(pool, session);
  const { rows } = await pool.query(
    `UPDATE health_checkins SET
       current_status   = $1,
       flow_state       = $2,
       next_checkin_at  = $3,
       last_response_at = NOW(),
       no_response_count = 0,
       resolved_at      = $4,
       triage_state     = $6::jsonb,
       triage_messages  = CASE WHEN $1 = 'fine' THEN triage_messages ELSE '[]'::jsonb END,
       updated_at       = NOW()
     WHERE id = $5
     RETURNING *`,
    [
      newStatus,
      flowState,
      nextAt,
      resolvedAt,
      checkinId,
      JSON.stringify({
        phase: 'followup',
        phase_id: randomUUID(),
        revision: randomUUID(),
        baseline_answers: Array.from(
          new Map(
            [
              ...(session.triage_state?.baseline_answers || []),
              ...(session.triage_messages || []),
            ].map((entry) => [JSON.stringify(entry), entry])
          ).values()
        ),
        previous_severity: session.triage_severity || null,
        cancel_checkpoint: createCancelCheckpoint(session),
      }),
    ]
  );

  // Track engagement event
  trackEvent(pool, userId, 'checkin_response', { newStatus, flowState, isFollowUp: true }).catch(
    () => {}
  );

  return rows[0];
}

// ─── Triage ──────────────────────────────────────────────────────────────────

/**
 * Get user profile for AI context.
 */
async function getUserProfile(pool, userId) {
  const { rows } = await pool.query(
    `SELECT uop.*, u.id as uid, u.full_name, u.updated_at AS account_updated_at,
            COALESCE(uop.display_name, u.display_name) AS display_name,
            COALESCE(u.language_preference, 'vi') as lang
     FROM users u
     LEFT JOIN user_onboarding_profiles uop ON u.id = uop.user_id
     WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId]
  );
  return rows[0] || {};
}

/**
 * Get recent health metrics + previous checkin summaries for AI context.
 */
async function getRecentHealthContext(pool, userId) {
  const {
    getSymptomFrequencyContext,
    getMedicationAdherenceContext,
  } = require('./symptom-tracker.service');
  const currentSessionDate = checkinDateVN();
  const [glucoseRes, bpRes, checkinsRes, medRes, symptomFreqCtx, medAdherenceCtx] =
    await Promise.all([
      // Glucose 7 ngày gần nhất (tối đa 5 bản ghi)
      pool.query(
        `SELECT lc.id AS log_id, lc.user_id, gl.value, gl.unit, gl.context, lc.occurred_at
       FROM glucose_logs gl
       JOIN logs_common lc ON lc.id = gl.log_id
       WHERE lc.user_id = $1 AND lc.occurred_at >= NOW() - INTERVAL '7 days'
       ORDER BY lc.occurred_at DESC LIMIT 5`,
        [userId]
      ),
      // Huyết áp 7 ngày gần nhất (tối đa 5 bản ghi)
      pool.query(
        `SELECT lc.id AS log_id, lc.user_id, bp.systolic, bp.diastolic, bp.pulse, lc.occurred_at
       FROM blood_pressure_logs bp
       JOIN logs_common lc ON lc.id = bp.log_id
       WHERE lc.user_id = $1 AND lc.occurred_at >= NOW() - INTERVAL '7 days'
       ORDER BY lc.occurred_at DESC LIMIT 5`,
        [userId]
      ),
      // 3 lần checkin gần nhất (không tính hôm nay)
      pool.query(
        `SELECT id, user_id, session_date, initial_status, current_status, flow_state,
                triage_messages, triage_summary, triage_severity, triage_completed_at,
                last_response_at, updated_at
       FROM health_checkins
       WHERE user_id = $1
         AND session_date < $2
         AND triage_completed_at IS NOT NULL
       ORDER BY session_date DESC LIMIT 3`,
        [userId, currentSessionDate]
      ),
      // [G8] Medication log today — check if user took medication
      pool.query(
        `SELECT lc.log_type, lc.occurred_at
       FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') lc
       WHERE lc.user_id = $1 AND lc.log_type = 'medication'
         AND DATE(lc.occurred_at AT TIME ZONE 'Asia/Ho_Chi_Minh') = DATE(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')
       LIMIT 1`,
        [userId]
      ),
      // Symptom frequency context (from symptom_frequency table)
      getSymptomFrequencyContext(pool, userId).catch(() => null),
      // Medication adherence 7 days (from medication_adherence table)
      getMedicationAdherenceContext(pool, userId).catch(() => null),
    ]);

  return {
    recentGlucose: glucoseRes.rows,
    recentBP: bpRes.rows,
    previousCheckins: checkinsRes.rows,
    tookMedicationToday: medRes.rows.length > 0,
    symptomFrequencyContext: symptomFreqCtx,
    medicationAdherenceContext: medAdherenceCtx,
  };
}

/**
 * Process one triage step. Returns next question or final summary.
 */
const triageRequests = new Map();
const waitingTriagePhases = new Map();
function triageFingerprint(answers, lang) {
  // JSONB changes object key order on a database round trip. Compare the
  // interview fields in a fixed order so resuming cannot invalidate a result.
  const canonicalAnswers = answers.map(({ step, question, answer }) => ({ step, question, answer }));
  return createHash('sha256').update(JSON.stringify({ answers: canonicalAnswers, lang })).digest('hex');
}

async function processTriageStep(
  pool,
  userId,
  checkinId,
  previousAnswers,
  requestLang = null,
  options = {}
) {
  const key = `${userId}:${checkinId}:${triageFingerprint(previousAnswers, requestLang)}:${options.conclusionFormat || 'structured'}:${options.assessmentVersion || 'legacy'}:${options.adaptiveQuestions === true ? 'adaptive' : 'fixed'}:${options.phaseId || 'unscoped'}:${options.waitForAi === true ? 'waiting' : 'bounded'}`;
  const existing = triageRequests.get(key);
  if (existing) {
    options.observeProgress?.(existing.progress);
    return existing.pending;
  }
  const waitingPhase = options.waitForAi === true ? `${userId}:${checkinId}:${options.phaseId || 'unscoped'}` : null;
  if (waitingPhase && waitingTriagePhases.has(waitingPhase))
    throw Object.assign(new Error('Another answer is being processed for this phase'), { code: 'TRIAGE_CHANGED', statusCode: 409 });
  const progress = {};
  options.observeProgress?.(progress);
  const pending = processTriageStepOnce(
    pool,
    userId,
    checkinId,
    previousAnswers,
    requestLang,
    options,
    progress
  ).then(async (result) => {
    if (result.isDone && result.conclusionVersion === 2 && result.severity !== 'emergency') {
      // Derive speech from the saved visible result even when it was created by
      // an earlier build with a deliberately abbreviated audio transcript.
      result = {
        ...result,
        speechText: require('../../core/checkin/triage-conclusion-speech').conclusionSpeech(result),
      };
      if (options.conclusionFormat) {
        await require('../checkin-call/conclusion-audio.service').prepareConclusionAudio(
          userId,
          result,
          requestLang || 'vi'
        ).catch(() => {});
      }
    }
    return result;
  });
  triageRequests.set(key, { pending, progress });
  if (waitingPhase) waitingTriagePhases.set(waitingPhase, pending);
  try {
    return await pending;
  } finally {
    if (triageRequests.get(key)?.pending === pending) triageRequests.delete(key);
    if (waitingPhase && waitingTriagePhases.get(waitingPhase) === pending) waitingTriagePhases.delete(waitingPhase);
  }
}

async function processTriageStepOnce(
  pool,
  userId,
  checkinId,
  previousAnswers,
  requestLang = null,
  options,
  progress
) {
  const { rows } = await pool.query(
    `SELECT * FROM health_checkins WHERE id = $1 AND user_id = $2`,
    [checkinId, userId]
  );
  if (!rows.length) {
    throw Object.assign(new Error(t('error.session_not_found')), {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }
  const session = rows[0];

  const persistedState = session.triage_state || {};
  const currentPhaseId = persistedState.phase_id || (persistedState.phase === 'followup'
    ? persistedState.revision
    : `initial:${session.occurrence_started_at || session.created_at
      ? new Date(session.occurrence_started_at || session.created_at).toISOString() : checkinId}`);
  const storedAnswers = Array.isArray(session.triage_messages) ? session.triage_messages : [];
  if ((options.phaseId && options.phaseId !== currentPhaseId) ||
    storedAnswers.length > previousAnswers.length || storedAnswers.some((saved, index) => {
      const received = previousAnswers[index];
      return !received || saved.question !== received.question ||
        JSON.stringify(saved.answer) !== JSON.stringify(received.answer) ||
        (saved.step && saved.step !== received.step);
    })) {
    throw Object.assign(new Error('Check-in changed; reload the latest conversation'), {
      code: 'TRIAGE_CHANGED', statusCode: 409,
    });
  }
  const adaptiveState = readAdaptiveState(userId, persistedState.adaptive_payload);
  validateAdaptiveAnswers(adaptiveState, previousAnswers);
  validateCompactAnswers(adaptiveState, previousAnswers);
  const adaptiveEnabled = !['false', '0'].includes(process.env.CHECKIN_ADAPTIVE_QUESTIONS_ENABLED) &&
    (options.adaptiveQuestions === true || persistedState.adaptive_enabled === true);
  const cached = persistedState.completed;
  const cachedMatches =
    cached?.fingerprint ===
    triageFingerprint(previousAnswers, requestLang || persistedState.lang || 'vi') ||
    // Older releases hashed the client's object order. The prefix checks above
    // already establish that every persisted interview field is identical;
    // requiring the same length and language also excludes extra new answers.
    (cached?.fingerprint_version === undefined &&
      cached?.result?.isDone === true &&
      previousAnswers.length === storedAnswers.length &&
      (requestLang || persistedState.lang || 'vi') === (persistedState.lang || 'vi'));
  const cachedResult =
    cachedMatches && cached.result?.isDone ? structuredClone(cached.result) : null;
  // The first CAS reserves an answer; it does not prove that completion and
  // next_checkin_at were committed. Recover the saved answer after a failed
  // completion write, without calling AI again or reporting a false success.
  if (cachedResult && cached.finalized !== false && session.triage_completed_at)
    return options.conclusionFormat === 'narrative'
      ? require('../../core/checkin/triage-conclusion-narrative').adaptSavedConclusion(cachedResult)
      : cachedResult;
  if (cached && !cachedMatches)
    throw Object.assign(new Error('Check-in is complete; start a new follow-up'), {
      code: 'TRIAGE_CHANGED',
      statusCode: 409,
    });
  const isFollowUpPhase =
    persistedState.phase === 'followup' ||
    (!persistedState.phase &&
      session.triage_completed_at != null &&
      !previousAnswers.some((entry) => entry.step === 'symptoms'));

  const [profile, healthContext] = await Promise.all([
    getUserProfile(pool, userId),
    getRecentHealthContext(pool, userId),
  ]);
  const selectedLang = String(requestLang || profile.lang || 'vi')
    .toLowerCase()
    .startsWith('en')
    ? 'en'
    : 'vi';

  healthContext.patientContext = await buildPatientContext(pool, userId, {
    profile, healthContext, session, answers: previousAnswers,
    sessionDate: checkinDateVN(), lang: selectedLang,
  });

  const isFollowUp = isFollowUpPhase;
  const prevTriageMessages = isFollowUpPhase
    ? persistedState.baseline_answers || session.triage_messages || []
    : [];

  // Pin the interview version once a question is offered. Updating the app
  // must never reinterpret the answers of an already-started interview.
  const compactEnabled = process.env.CHECKIN_COMPACT_INTERVIEW_ENABLED === undefined
    ? ['development', 'test'].includes(process.env.NODE_ENV)
    : ['true', '1'].includes(process.env.CHECKIN_COMPACT_INTERVIEW_ENABLED);
  const assessmentVersion = persistedState.assessment_version ||
    (options.assessmentVersion === 3
      ? storedAnswers.some((a) => !isCompactStep(a.step)) || adaptiveState.lastQuestion || !compactEnabled || isFollowUpPhase ? 2 : 3
      : options.assessmentVersion);
  const detailedAssessment = assessmentVersion === 3 || options.assessmentVersion === 2 ||
    persistedState.assessment_version === 2 ||
    previousAnswers.some((item) =>
      require('../../core/checkin/triage-detail-questions').isDetailedStep(item.step)
    );
  const generateNext = () => getNextTriageQuestion({
      status: isFollowUpPhase
        ? session.current_status || session.initial_status
        : session.initial_status,
      phase: isFollowUpPhase ? 'followup' : 'initial',
      lang: selectedLang,
      profile,
      healthContext,
      conclusionFormat: options.conclusionFormat,
      assessmentVersion,
      interviewLayout: options.interviewLayout,
      useSystemQuestions: options.waitForAi === true,
      previousAnswers,
      previousSessionSummary: session.triage_summary || null,
      previousTriageMessages: prevTriageMessages,
      previousSeverity:
        persistedState.previous_severity || (isFollowUpPhase ? session.triage_severity : null),
      adaptiveEnabled,
      adaptiveState,
      // The detailed interview ends when its applicable questions are answered,
      // never because the request contains a particular number of answers.
      // The controller's payload bound remains a request-size safeguard.
      forceConclusion: !detailedAssessment && !adaptiveEnabled && previousAnswers.length >= 8,
      bodyLocation: session.body_location || null,
      bodyLocations:
        session.body_locations || (session.body_location ? [session.body_location] : null),
      bodyLocationOther: session.body_location_other || null,
      pool,
      userId,
    });
  const result = cachedResult || await (options.waitForAi
    ? withCheckinAiWait(generateNext, async () => {
      const active = await pool.query(
        'SELECT id, user_id, triage_state, occurrence_started_at, created_at FROM health_checkins WHERE id=$1 AND user_id=$2',
        [checkinId, userId]
      );
      if (!active.rows[0] || phaseIdOf(active.rows[0]) !== currentPhaseId)
        throw Object.assign(new Error('Check-in phase changed'), { code: 'TRIAGE_CHANGED', statusCode: 409 });
    }, (stage) => { progress.stage = stage; })
    : generateNext());

  const nextAdaptive = result._adaptiveState || adaptiveState;
  delete result._adaptiveState;

  // ── Illusion Layer: enhance response with continuity/empathy/progress ──
  try {
    const illusionCtx = await buildCheckinContext(pool, userId);
    const lastAnswer =
      previousAnswers.length > 0 ? previousAnswers[previousAnswers.length - 1] : null;
    const illusionUser = { id: userId, ...profile, lang: selectedLang };

    if (result.isDone) {
      // Conclusion: add progress feedback
      const enhanced = applyIllusion(
        {
          isDone: true,
          conclusion: { severity: result.severity },
          currentStep: previousAnswers.length,
          totalSteps: previousAnswers.length,
        },
        {},
        illusionCtx,
        illusionUser,
        {}
      );
      if (enhanced._progress) result._progress = enhanced._progress;
    } else if (result.question) {
      // Question: add empathy + continuity
      const enhanced = applyIllusion(
        {
          isDone: false,
          question: {
            id: `q${previousAnswers.length}`,
            text: result.question,
            type: 'single_choice',
          },
          currentStep: previousAnswers.length,
          totalSteps: result.questionProgress?.total || (isFollowUp ? 2 : 4),
        },
        { greeting: null },
        illusionCtx,
        illusionUser,
        { lastAnswer }
      );
      if (enhanced._empathy) result._empathy = enhanced._empathy;
      if (enhanced._continuity) result._continuity = enhanced._continuity;
      if (enhanced._greeting) result._greeting = enhanced._greeting;
    }
  } catch (err) {
    console.warn('[Illusion] Failed in triage, using original:', err.message);
  }

  const nextState = {
    ...(persistedState.cancel_checkpoint ? { cancel_checkpoint: persistedState.cancel_checkpoint } : {}),
    ...(options.assessmentVersion || persistedState.assessment_version
      ? { assessment_version: assessmentVersion }
      : {}),
    phase: isFollowUp ? 'followup' : 'initial',
    // A phase survives question writes; revision remains a per-write CAS token.
    // Existing follow-ups adopt their current token once, then keep phase_id.
    phase_id: persistedState.phase_id || (isFollowUp
      ? persistedState.revision || randomUUID()
      : `initial:${session.occurrence_started_at || session.created_at
        ? new Date(session.occurrence_started_at || session.created_at).toISOString() : checkinId}`),
    revision: randomUUID(),
    ...(assessmentVersion === 3 || adaptiveEnabled || persistedState.adaptive_enabled ? {
      adaptive_enabled: true,
      adaptive_payload: protectAdaptiveState(userId, nextAdaptive),
    } : {}),
    lang: selectedLang,
    baseline_answers: prevTriageMessages,
    previous_severity:
      persistedState.previous_severity || (isFollowUp ? session.triage_severity : null),
    ...(result.isDone
      ? {
          completed: {
            fingerprint_version: 2,
            fingerprint: triageFingerprint(previousAnswers, selectedLang),
            result,
            finalized: false,
          },
        }
      : {}),
  };
  // Reject a stale concurrent response instead of overwriting a newer answer.
  const saved = await pool.query(
    `UPDATE health_checkins SET triage_messages = $1::jsonb,
       triage_state = $3::jsonb,
       last_response_at = CASE WHEN $5 THEN NOW() ELSE last_response_at END,
       no_response_count = CASE WHEN $5 THEN 0 ELSE no_response_count END,
       updated_at = NOW()
     WHERE id = $2 AND triage_state = $4::jsonb RETURNING id`,
    [
      JSON.stringify(previousAnswers),
      checkinId,
      JSON.stringify(nextState),
      JSON.stringify(persistedState),
      previousAnswers.length > storedAnswers.length,
    ]
  );
  if (!saved.rows.length) {
    const latest = await pool.query(
      'SELECT triage_state FROM health_checkins WHERE id=$1 AND user_id=$2',
      [checkinId, userId]
    );
    const completed = latest.rows[0]?.triage_state?.completed;
    if (
      completed?.fingerprint === triageFingerprint(previousAnswers, selectedLang) &&
      completed.finalized !== false
    )
      return completed.result;
    throw Object.assign(new Error('Check-in changed; reload the latest conversation'), {
      code: 'TRIAGE_CHANGED',
      statusCode: 409,
    });
  }

  // If AI says done, save summary + update next check-in time
  if (result.isDone) {
    const followUpHours = result.followUpHours || calcFollowUpHours(result.severity || 'medium');
    const nextAt = hoursFromNow(followUpHours);

    // Emergency severity → set emergency_triggered=true + flow_state='high_alert'
    const isEmergencyResult = result.severity === 'emergency';
    const finalized = await pool.query(
      `UPDATE health_checkins SET
         triage_summary       = $1,
         triage_severity      = $2,
         triage_messages      = $3::jsonb,
         triage_completed_at  = NOW(),
         last_response_at     = NOW(),
         no_response_count    = 0,
         triage_state         = jsonb_set(triage_state, '{completed,committed}', 'true'::jsonb),
         next_checkin_at      = $4,
         emergency_triggered  = COALESCE($6, emergency_triggered),
         flow_state           = CASE WHEN $6 = TRUE THEN 'high_alert' ELSE flow_state END,
         updated_at           = NOW()
       WHERE id = $5 AND triage_state->>'revision' = $7 RETURNING id`,
      [
        result.summary,
        result.severity,
        JSON.stringify(previousAnswers),
        nextAt,
        checkinId,
        isEmergencyResult,
        nextState.revision,
      ]
    );
    if (!finalized.rows.length)
      throw Object.assign(new Error('Check-in changed before completion'), {
        code: 'TRIAGE_CHANGED',
        statusCode: 409,
      });
    // Cancellation and this update compete on the same row lock. Once the
    // conclusion is committed, its notifications must finish without rollback.
    nextState.completed.committed = true;
    await rebuildPatientHealthTimeline(pool, userId).catch((error) =>
      console.warn('[Triage] Timeline refresh unavailable:', error.message)
    );

    // Safety override: severity='emergency' / 'high' → LUÔN cảnh báo người thân,
    // không phụ thuộc vào AI judgment. AI có thể sai. User safety > AI confidence.
    // Emergency dùng alertType='emergency' (priority critical, cooldown 1min).
    // High dùng alertType='caregiver_alert' (priority high, cooldown 30min).
    const shouldAlertFamilyNow =
      result.needsFamilyAlert || result.severity === 'high' || result.severity === 'emergency';
    const alertType = result.severity === 'emergency' ? 'emergency' : 'caregiver_alert';

    if (shouldAlertFamilyNow) {
      const caregiversAlerted = await alertFamily(pool, session, alertType);
      // Trả về số caregivers đã alert để FE hiển thị banner đúng
      result.familyAlertResult = {
        attempted: true,
        caregiversNotified: caregiversAlerted || 0,
        alreadyAlerted: session.family_alerted && caregiversAlerted === 0,
      };
      if (caregiversAlerted > 0) {
        await pool.query(
          `UPDATE health_checkins SET family_alerted=true, family_alerted_at=NOW(), updated_at=NOW() WHERE id=$1`,
          [checkinId]
        );

        // Thông báo in-app cho chính user biết gia đình đã được nhắn
        const userLang = selectedLang;
        await sendCheckinNotification(
          pool,
          userId,
          null,
          'caregiver_alert',
          t('checkin.family_notified_title', userLang),
          t('checkin.family_notified_body', userLang),
          { checkinId: String(checkinId) }
        );
      }
    }

    // #2: System reacts to AI findings
    await reactToTriageResult(pool, userId, checkinId, result, { patientPresent: true });

    // #3: Extract and save symptoms for AI memory
    evaluateEarlySignalAfterSymptoms(
      pool,
      userId,
      checkinId,
      previousAnswers,
      session.session_date,
      nextAdaptive.compact?.version === 2 && nextAdaptive.compact.coverage?.processed.length === previousAnswers.length
        ? nextAdaptive.compact.coverage.concerns.filter((c) => !c.unparsed).map((c) => c.label)
        : undefined
    );

    // Invalidate health score cache so home screen updates immediately
    await cacheDel(`health:score:${userId}`);
    nextState.completed.result = result;
    nextState.completed.finalized = true;
    await pool.query(
      `UPDATE health_checkins SET triage_state = $1::jsonb
       WHERE id=$2 AND triage_state->>'revision' = $3`,
      [JSON.stringify(nextState), checkinId, nextState.revision]
    );
  }

  return result;
}

// ─── #2: System reacts to AI triage findings ─────────────────────────────────

/**
 * After triage completes, adjust session state and notifications based on severity.
 * - high   → flow_state='high_alert', next check-in in 1h
 * - medium → ensure follow-up in 3-4h
 * - needsDoctor → notification only outside the patient's active result flow
 */
async function reactToTriageResult(pool, userId, checkinId, result, options = {}) {
  const severity = result.severity || 'low';

  try {
    if (severity === 'high') {
      // Escalate: set high_alert, reduce next check-in to 1h
      await pool.query(
        `UPDATE health_checkins SET
           flow_state      = 'high_alert',
           current_status  = COALESCE($1, current_status),
           next_checkin_at = $2,
           updated_at      = NOW()
         WHERE id = $3`,
        [severity === 'high' ? 'very_tired' : null, hoursFromNow(1), checkinId]
      );
    } else if (severity === 'medium') {
      // Ensure follow-up in 3-4h
      const followUpHours = result.followUpHours || 3;
      await pool.query(
        `UPDATE health_checkins SET
           flow_state      = CASE
             WHEN flow_state = 'monitoring' THEN 'follow_up'
             WHEN flow_state = 'high_alert'
               AND triage_state->>'phase' = 'initial'
               AND COALESCE(triage_state->>'previous_severity','') NOT IN ('high','emergency')
               AND NOT COALESCE(emergency_triggered,false)
             THEN 'follow_up'
             ELSE flow_state END,
           current_status  = COALESCE(current_status, 'tired'),
           next_checkin_at = LEAST(next_checkin_at, $1),
           updated_at      = NOW()
         WHERE id = $2`,
        [hoursFromNow(followUpHours), checkinId]
      );
    }
    // For 'low' severity — no additional state changes needed

    // The active patient receives this guidance in the same API result. A
    // self-push here arrives before the result/audio UI and interrupts it.
    if (result.needsDoctor && options.patientPresent !== true) {
      // Get user lang
      const { rows: langRows } = await pool.query(
        `SELECT push_token, COALESCE(language_preference,'vi') AS lang FROM users WHERE id=$1`,
        [userId]
      );
      const lang = langRows[0]?.lang || 'vi';
      const title = t('checkin.specialist_visit_title', lang);
      const body = t('checkin.specialist_visit_body', lang);

      await sendCheckinNotification(
        pool,
        userId,
        langRows[0]?.push_token || null,
        'health_alert',
        title,
        body,
        { checkinId: String(checkinId), severity, needsDoctor: true }
      );
    }

    // Update current_status based on severity progression
    const statusBySeverity = { high: 'very_tired', medium: 'tired', low: 'fine' };
    const newStatus = statusBySeverity[severity];
    if (newStatus) {
      await pool.query(
        `UPDATE health_checkins SET
           current_status = CASE
             WHEN $1 = 'very_tired' THEN 'very_tired'
             WHEN $1 = 'tired' AND current_status NOT IN ('very_tired') THEN 'tired'
             ELSE current_status
           END,
           updated_at = NOW()
         WHERE id = $2`,
        [newStatus, checkinId]
      );
    }
  } catch (err) {
    console.error('[reactToTriageResult] Error reacting to triage:', err.message);
    // Non-fatal: don't break triage flow if reaction fails
  }
}

// ─── Emergency ───────────────────────────────────────────────────────────────

/**
 * User pressed emergency button.
 * Alerts ALL care circle members with can_receive_alerts=true.
 */
async function triggerEmergency(pool, userId, location) {
  logger.info('[SOS] emergency triggered', {
    userId,
    hasLocation: Boolean(location),
  });

  // Dedup: nếu user vừa kích hoạt emergency trong 5 phút và caregiver chưa
  // confirm → không gửi lại. Tránh spam khi user nhấn SOS nhiều lần (panic
  // taps) hoặc FE retry. Resend cron riêng (30 phút) vẫn xử lý được.
  const { rows: recent } = await pool.query(
    `SELECT 1 FROM caregiver_alert_confirmations
     WHERE patient_id = $1 AND alert_type = 'emergency'
       AND confirmed_at IS NULL
       AND sent_at >= NOW() - INTERVAL '5 minutes'
     LIMIT 1`,
    [userId]
  );
  if (recent.length > 0) {
    logger.info('[SOS] emergency dedup skipped', { userId });
    // Lấy lang của user để render message theo ngôn ngữ họ chọn (không hardcode 'vi')
    const { rows: langRows } = await pool.query(
      `SELECT COALESCE(language_preference, 'vi') AS lang FROM users WHERE id = $1`,
      [userId]
    );
    const userLang = langRows[0]?.lang || 'vi';
    return {
      ok: true,
      caregiversAlerted: 0,
      deduped: true,
      message: t('checkin.emergency_already_sent', userLang),
    };
  }

  // Mark session
  const { rows: sessionRows } = await pool.query(
    `INSERT INTO health_checkins
       (user_id, session_date, initial_status, current_status, flow_state,
        emergency_triggered, emergency_location, resolved_at, updated_at)
     VALUES ($1,$2,'very_tired','very_tired','high_alert',true,$3::jsonb,NULL,NOW())
     ON CONFLICT (user_id, session_date) DO UPDATE SET
       emergency_triggered = true,
       emergency_location  = $3::jsonb,
       flow_state          = 'high_alert',
       updated_at          = NOW()
     RETURNING id`,
    [userId, checkinDateVN(), JSON.stringify(location || null)]
  );
  const checkinId = sessionRows[0]?.id;
  logger.debug('[SOS] emergency checkin upserted', {
    userId,
    checkinId,
  });

  // Get user info
  const { rows: userRows } = await pool.query(
    `SELECT u.display_name, u.full_name, u.phone_number,
            COALESCE(u.language_preference,'vi') as lang
     FROM users u WHERE u.id = $1`,
    [userId]
  );
  const user = userRows[0] || {};
  const lang = user.lang || 'vi';
  // Ưu tiên full_name (canonical) hơn display_name (legacy nickname).
  // FE chỉ có 1 field "Họ tên" → full_name là source of truth.
  const fullName = user.full_name || user.display_name || t('careCircle.user_label', lang);
  const userName = fullName;

  // Get care circle members who can receive alerts (both directions)
  // relationship_type: vai trò của addressee với requester (VD: requester='con', addressee='Bố')
  // → nếu patient là requester, caregiver (addressee) thấy patient là "con" (reverse)
  // → nếu patient là addressee, caregiver (requester) thấy patient theo relationship_type
  const { rows: caregivers } = await pool.query(
    `SELECT u.id, u.push_token,
            COALESCE(u.language_preference, 'vi') as lang,
            uc.permissions->>'can_receive_alerts' as can_receive_alerts,
            uc.status,
            uc.relationship_type,
            CASE WHEN uc.requester_id = $1 THEN 'requester' ELSE 'addressee' END as patient_side
     FROM user_connections uc
     JOIN users u ON u.id = CASE
       WHEN uc.requester_id = $1 THEN uc.addressee_id
       ELSE uc.requester_id
     END
     WHERE (uc.requester_id = $1 OR uc.addressee_id = $1)
       AND uc.status = 'accepted'
       AND COALESCE((uc.permissions->>'can_receive_alerts')::boolean, false) = true`,
    [userId]
  );
  logger.debug('[SOS] caregivers matched', {
    userId,
    caregiversCount: caregivers.length,
  });

  const locationStr = location ? ` (${location.lat?.toFixed(4)}, ${location.lng?.toFixed(4)})` : '';
  const data = {
    type: 'emergency',
    userId: String(userId),
    location,
    patientPhone: user.phone_number || '',
  };

  for (const cg of caregivers) {
    const cgLang = cg.lang || 'vi';
    // Title/body đều bắt đầu bằng {{name}} → viết hoa
    const patientDisplay =
      cg.patient_side === 'requester'
        ? getPatientRoleForCaregiver(cg.relationship_type, userName, cgLang, true)
        : userName;
    const title = t('checkin.emergency_title', cgLang, { name: patientDisplay });
    const body = t('checkin.emergency_body', cgLang, {
      name: patientDisplay,
      location: locationStr,
    });
    // Insert confirmation record so caregiver sees pending alert
    if (checkinId) {
      try {
        await pool.query(
          `INSERT INTO caregiver_alert_confirmations
             (checkin_id, caregiver_id, patient_id, alert_type, sent_at, resent_count)
           VALUES ($1,$2,$3,'emergency',NOW(),0)
           ON CONFLICT (checkin_id, caregiver_id) DO UPDATE SET
             alert_type = 'emergency', sent_at = NOW(), confirmed_at = NULL, resent_count = 0`,
          [checkinId, cg.id, userId]
        );
        logger.debug('[SOS] caregiver confirmation upserted', {
          userId,
          caregiverId: cg.id,
        });
      } catch (e) {
        console.error(`[SOS] failed to insert confirmation for caregiver=${cg.id}:`, e.message);
      }
    }

    const result = await sendCheckinNotification(
      pool,
      cg.id,
      cg.push_token || null,
      'emergency',
      title,
      body,
      data
    );
    logger.debug('[SOS] notification dispatch complete', {
      userId,
      caregiverId: cg.id,
      success: Boolean(result?.ok ?? result?.success ?? true),
    });
  }

  return {
    ok: true,
    caregiversAlerted: caregivers.length,
    message: caregivers.length
      ? t('checkin.emergency_alerted', lang, { count: caregivers.length })
      : t('checkin.emergency_no_caregivers', lang),
  };
}

// ─── Smart family alert logic ─────────────────────────────────────────────────

/**
 * Determine whether family should be alerted based on user history,
 * age, time of day, and severity — instead of a simple miss count check.
 */
async function shouldAlertFamily(pool, userId, session) {
  if (isRoutineMonitoringCheckin(session))
    return { shouldAlert: false, reason: 'routine_monitoring' };
  // 1. Check user response history (last 7 days)
  const historyRes = await pool.query(
    `SELECT no_response_count, initial_status, triage_severity, created_at
     FROM health_checkins
     WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '7 days'
     ORDER BY created_at DESC LIMIT 7`,
    [userId]
  );

  const history = historyRes.rows;
  const avgNoResponse =
    history.length > 0
      ? history.reduce((sum, h) => sum + (h.no_response_count || 0), 0) / history.length
      : 0;

  // 2. Check user age (elderly = more urgent)
  const profileRes = await pool.query(
    `SELECT birth_year FROM user_onboarding_profiles WHERE user_id = $1`,
    [userId]
  );
  const age = profileRes.rows[0]?.birth_year
    ? new Date().getFullYear() - profileRes.rows[0].birth_year
    : null;
  const isElderly = age && age >= 65;

  // 3. Check time of day (night = more concerning)
  const hour = parseInt(
    new Date().toLocaleString('en-US', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: 'numeric',
      hour12: false,
    }),
    10
  );
  const isNightTime = hour >= 22 || hour < 6;

  // 4. Check latest severity
  const isHighSeverity = session.triage_severity === 'high' || session.flow_state === 'high_alert';

  // Decision logic:
  // - High severity → always alert
  // - Elderly + no response → alert after 1 miss
  // - Night time + no response → alert after 1 miss
  // - Normal user who often doesn't respond (avg > 1) → wait longer (3 misses)
  // - Normal user → alert after 2 misses

  const noResponseCount = session.no_response_count || 0;

  if (isHighSeverity) return { shouldAlert: true, reason: 'high_severity' };
  if (isElderly && noResponseCount >= 1)
    return { shouldAlert: true, reason: 'elderly_no_response' };
  if (isNightTime && noResponseCount >= 1)
    return { shouldAlert: true, reason: 'nighttime_no_response' };
  if (avgNoResponse > 1 && noResponseCount >= 3)
    return { shouldAlert: true, reason: 'habitual_non_responder_exceeded' };
  if (noResponseCount >= 2) return { shouldAlert: true, reason: 'no_response_threshold' };

  return { shouldAlert: false, reason: 'within_tolerance' };
}

// ─── No-response escalation (called by cron) ─────────────────────────────────

/**
 * Check all active sessions where next_checkin_at has passed.
 * Send follow-up push or escalate to family alert.
 */
async function runCheckinFollowUps(pool) {
  const { followUpCopyKeys, followUpSnapshot, isStaleCheckinReminder } = require('../notification/checkin-reminder.policy');
  const now = new Date();

  // Atomically claim overdue sessions by pushing next_checkin_at forward,
  // preventing concurrent cron ticks from picking up the same session
  const { rows: overdue } = await pool.query(
    `UPDATE health_checkins
     SET next_checkin_at = NOW() + INTERVAL '2 hours', updated_at = NOW()
     FROM users u
     WHERE u.id = health_checkins.user_id
       AND u.deleted_at IS NULL
       AND health_checkins.next_checkin_at <= $1
       AND health_checkins.resolved_at IS NULL
       AND health_checkins.session_date = $2
       AND health_checkins.flow_state != 'resolved'
     RETURNING health_checkins.*, health_checkins.last_response_at::text AS reminder_response_version, u.push_token, u.display_name, u.full_name,
               COALESCE(u.language_preference,'vi') as lang,
               (SELECT uop.risk_score FROM user_onboarding_profiles uop WHERE uop.user_id = u.id) as risk_score,
               (SELECT uop.birth_year FROM user_onboarding_profiles uop WHERE uop.user_id = u.id) as birth_year,
               (SELECT uop.gender FROM user_onboarding_profiles uop WHERE uop.user_id = u.id) as gender`,
    [now, checkinDateVN()]
  );

  let sent = 0;
  let escalated = 0;

  for (const session of overdue) {
    const newMissCount = session.no_response_count + 1;
    const routineMonitoring = isRoutineMonitoringCheckin(session);
    const copy = followUpCopyKeys(session, newMissCount);
    const reminderData = { ...followUpSnapshot(session), templateId: copy.templateId };
    if (await isStaleCheckinReminder(pool, {
      type: 'checkin_followup', user_id: session.user_id, data: reminderData,
    })) continue;

    if (newMissCount === 1) {
      // First miss → push + in-app nhắc
      const sLang = session.lang || 'vi';
      const h = getHonorifics(session);
      // Spread toàn bộ honorifics object để cover cả lowercase + PascalCase
      // variants ({{honorific}}, {{Honorific}}, {{selfRef}}, {{SelfRef}},
      // {{callName}}, {{CallName}}). Trước đây chỉ list 4 → template dùng
      // {{CallName}} (PascalCase) không được fill → render literal.
      const hParams = { ...h };
      const msg = t(copy.body, sLang, hParams);

      await sendCheckinNotification(
        pool,
        session.user_id,
        session.push_token,
        'checkin_followup',
        t(copy.title, sLang, hParams),
        msg,
        reminderData
      );
      sent++;

      // Schedule next check — same interval as before
      const nextAt = session.flow_state === 'high_alert' ? hoursFromNow(2) : hoursFromNow(4);
      await pool.query(
        `UPDATE health_checkins SET no_response_count=$1, next_checkin_at=$2, updated_at=NOW()
         WHERE id=$3 AND last_response_at IS NOT DISTINCT FROM $4
           AND triage_state=$5::jsonb`,
        [newMissCount, nextAt, session.id, session.reminder_response_version ?? session.last_response_at, JSON.stringify(session.triage_state || {})]
      );
    } else {
      // 2+ misses: use smart alert logic to decide whether to alert family
      const updatedSession = { ...session, no_response_count: newMissCount };
      const alertDecision = await shouldAlertFamily(pool, session.user_id, updatedSession);
      const doAlert = alertDecision.shouldAlert && !session.family_alerted;

      if (doAlert) {
        await alertFamily(pool, session);
        escalated++;
        console.log(
          `[runCheckinFollowUps] Smart alert triggered for user ${session.user_id}: ${alertDecision.reason}`
        );
      }

      // Still push + in-app user one more time
      const sLang2 = session.lang || 'vi';
      const h2 = getHonorifics(session);
      // Spread honorifics + thêm name (short name từ full_name) cho templates
      // có {{name}}. Cover cả PascalCase variants {{CallName}} {{SelfRef}} {{Honorific}}.
      const hParams2 = {
        ...h2,
        name: getShortName(session.display_name || session.full_name) || '',
      };
      await sendCheckinNotification(
        pool,
        session.user_id,
        session.push_token,
        routineMonitoring ? 'checkin_followup' : 'checkin_followup_urgent',
        t(copy.title, sLang2, hParams2),
        t(copy.body, sLang2, hParams2),
        reminderData
      );
      sent++;

      // If miss count exceeds 4, mark resolved to stop spamming
      if (newMissCount >= 4) {
        await pool.query(
          `UPDATE health_checkins SET no_response_count=$1, family_alerted=$2,
             family_alerted_at=CASE WHEN $2 THEN NOW() ELSE family_alerted_at END,
             resolved_at=NOW(), updated_at=NOW() WHERE id=$3
               AND last_response_at IS NOT DISTINCT FROM $4 AND triage_state=$5::jsonb`,
          [newMissCount, doAlert, session.id, session.reminder_response_version ?? session.last_response_at, JSON.stringify(session.triage_state || {})]
        );
      } else {
        const nextAt = session.flow_state === 'high_alert' ? hoursFromNow(2) : hoursFromNow(4);
        await pool.query(
          `UPDATE health_checkins SET no_response_count=$1, family_alerted=$2,
             family_alerted_at=CASE WHEN $2 THEN NOW() ELSE family_alerted_at END,
             next_checkin_at=$3, updated_at=NOW() WHERE id=$4
               AND last_response_at IS NOT DISTINCT FROM $5 AND triage_state=$6::jsonb`,
          [newMissCount, doAlert, nextAt, session.id, session.reminder_response_version ?? session.last_response_at, JSON.stringify(session.triage_state || {})]
        );
      }
    }
  }

  return { total: overdue.length, sent, escalated };
}

/** Alert all eligible care circle members about user's non-response */
async function alertFamily(pool, session, alertType = 'caregiver_alert') {
  const { rows: userRows } = await pool.query(
    `SELECT display_name, full_name, phone_number, COALESCE(language_preference,'vi') AS lang FROM users WHERE id=$1`,
    [session.user_id]
  );
  const user = userRows[0] || {};
  const aLang = user.lang || 'vi';
  // Ưu tiên full_name hơn display_name (xem comment ở triggerEmergency)
  const fullN = user.full_name || user.display_name || t('brain.relative_label', aLang);
  const name = fullN;

  const { rows: caregivers } = await pool.query(
    `SELECT u.id, u.push_token,
            COALESCE(u.language_preference, 'vi') as lang,
            uc.relationship_type,
            CASE WHEN uc.requester_id = $1 THEN 'requester' ELSE 'addressee' END as patient_side
     FROM user_connections uc
     JOIN users u ON u.id = CASE
       WHEN uc.requester_id = $1 THEN uc.addressee_id
       ELSE uc.requester_id
     END
     WHERE (uc.requester_id = $1 OR uc.addressee_id = $1)
       AND uc.status = 'accepted'
       AND COALESCE((uc.permissions->>'can_receive_alerts')::boolean,false) = true`,
    [session.user_id]
  );

  if (!caregivers.length) return 0;

  let notifiedCount = 0;
  for (const cg of caregivers) {
    const cgLang = cg.lang || 'vi';
    const patientDisplay =
      cg.patient_side === 'requester'
        ? getPatientRoleForCaregiver(cg.relationship_type, name, cgLang, true)
        : name;
    const title =
      alertType === 'emergency'
        ? t('checkin.emergency_title', cgLang, { name: patientDisplay })
        : t('checkin.health_check_needed_title', cgLang);
    const body =
      alertType === 'emergency'
        ? t('checkin.emergency_family_body', cgLang, { name: patientDisplay })
        : t('checkin.no_response_family_body', cgLang, { name: patientDisplay });

    // Re-alert policy: cho phép gửi lại NẾU caregiver confirmed >30 phút trước
    // VÀ event hiện tại là high-severity (state vẫn nguy), HOẶC alertType escalate
    // (caregiver_alert → emergency). Chống spam thực sự bằng orchestrator cooldown
    // (30min cho caregiver_alert / 1min cho emergency).
    const { rows: existing } = await pool.query(
      `SELECT id, confirmed_at, confirmed_action, alert_type,
              EXTRACT(EPOCH FROM (NOW() - confirmed_at))/60 AS mins_since_confirm
       FROM caregiver_alert_confirmations
       WHERE checkin_id=$1 AND caregiver_id=$2`,
      [session.id, cg.id]
    );
    const isEscalation =
      existing.length && existing[0].alert_type === 'caregiver_alert' && alertType === 'emergency';
    // Option B — phân biệt confirmed_action:
    //   - 'on_my_way' / 'called' = caregiver đã COMMIT hành động → KHÔNG re-alert
    //     bất kể bao lâu (trừ escalation severity).
    //   - 'seen' / null = chỉ acknowledge nhẹ → re-alert sau 30 phút nếu patient
    //     vẫn nguy (push patient mới có action thực sự).
    if (existing.length && existing[0].confirmed_at) {
      const action = existing[0].confirmed_action;
      const isCommitted = action === 'on_my_way' || action === 'called';
      if (isCommitted && !isEscalation) {
        // Caregiver đã commit, không spam dù bao lâu (trừ escalation)
        continue;
      }
      const minsSince = Number(existing[0].mins_since_confirm) || 0;
      if (!isEscalation && minsSince < 30) continue;
    }

    let alertId;
    if (!existing.length) {
      const { rows: ins } = await pool.query(
        `INSERT INTO caregiver_alert_confirmations
           (checkin_id, caregiver_id, patient_id, alert_type)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [session.id, cg.id, session.user_id, alertType]
      );
      alertId = ins[0].id;
    } else {
      alertId = existing[0].id;
      const prevAction = existing[0].confirmed_action;
      const wasCommitted = prevAction === 'on_my_way' || prevAction === 'called';
      // 3 case:
      //   1. Escalation severity → RESET confirmed_at (buộc xác nhận lại)
      //   2. Caregiver acknowledged 'seen' nhẹ + đã 30min → RESET (re-prompt
      //      với câu hỏi "vẫn cần action thực sự không?")
      //   3. Caregiver đã commit 'on_my_way'/'called' → KHÔNG reset, chỉ bump
      //      resent_count (nhưng case này đã filtered ở `continue` phía trên)
      const shouldResetPending = isEscalation || !wasCommitted;
      if (shouldResetPending) {
        await pool.query(
          `UPDATE caregiver_alert_confirmations
           SET confirmed_at = NULL,
               confirmed_action = NULL,
               alert_type = $2,
               resent_count = resent_count + 1,
               resent_at = NOW()
           WHERE id = $1`,
          [alertId, isEscalation ? alertType : existing[0].alert_type]
        );
      } else {
        // Defensive: chỉ bump count, không động pending state
        await pool.query(
          `UPDATE caregiver_alert_confirmations
           SET resent_count = resent_count + 1,
               resent_at = NOW()
           WHERE id = $1`,
          [alertId]
        );
      }
    }

    await sendCheckinNotification(pool, cg.id, cg.push_token || null, alertType, title, body, {
      alertId: String(alertId),
      patientId: String(session.user_id),
      checkinId: String(session.id),
      patientPhone: user.phone_number || '',
    });
    notifiedCount++;
  }
  return notifiedCount;
}

// ─── Caregiver alert confirmation ────────────────────────────────────────────

/**
 * Caregiver xác nhận đã đọc alert.
 * @param {number} caregiverId
 * @param {number} alertId
 * @param {'seen'|'on_my_way'|'called'} action
 */
async function confirmCaregiverAlert(pool, caregiverId, alertId, action) {
  // 1. SELECT the alert first to get patient_id before updating
  const { rows: alertRows } = await pool.query(
    `SELECT cac.*, (SELECT user_id FROM health_checkins WHERE id=cac.checkin_id) AS patient_id
     FROM caregiver_alert_confirmations cac
     WHERE cac.id=$1 AND cac.caregiver_id=$2 AND cac.confirmed_at IS NULL`,
    [alertId, caregiverId]
  );
  if (!alertRows.length) {
    return {
      ok: false,
      code: 'ALERT_NOT_FOUND_OR_CONFIRMED',
      error: t('careCircle.alert_not_found_or_confirmed'),
    };
  }

  const alert = alertRows[0];

  // 2. Check can_ack_escalation permission
  const { rows: permRows } = await pool.query(
    `SELECT id FROM user_connections
     WHERE status = 'accepted'
       AND ((requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1))
       AND COALESCE((permissions->>'can_ack_escalation')::boolean, false) = true`,
    [alert.patient_id, caregiverId]
  );
  if (permRows.length === 0) {
    return { ok: false, code: 'FORBIDDEN', error: t('careCircle.no_permission') };
  }

  // `seen` is read tracking only. It deliberately remains pending until the
  // caregiver commits to an action (`on_my_way` or `called`).
  if (action === 'seen') {
    await pool.query(
      `UPDATE caregiver_alert_confirmations
       SET seen_at=COALESCE(seen_at, NOW())
       WHERE id=$1 AND caregiver_id=$2 AND confirmed_at IS NULL`,
      [alertId, caregiverId]
    );
    return { ok: true, action, confirmed: false };
  }

  // 3. Commit an action that is allowed to close the alert.
  await pool.query(
    `UPDATE caregiver_alert_confirmations
     SET confirmed_at=NOW(), confirmed_action=$1
     WHERE id=$2 AND caregiver_id=$3 AND confirmed_at IS NULL`,
    [action, alertId, caregiverId]
  );

  // Thông báo in-app cho user bệnh biết người thân đã xác nhận.
  // Bỏ qua trong 2 trường hợp:
  //   1. action='called' — caregiver đã gọi điện trực tiếp rồi, push thêm là thừa
  //   2. alert đã >1h — caregiver phản hồi muộn hoặc FE auto-confirm "missed"
  //      (xem CaregiverAlertModal.fetchPendingAlerts) → user đã không còn context,
  //      push lúc này chỉ làm user confused.
  const ACK_NOTIFY_TTL_HOURS = 1;
  const hoursSinceSent = (Date.now() - new Date(alert.sent_at).getTime()) / 3600000;
  const skipNotify = action === 'called' || hoursSinceSent > ACK_NOTIFY_TTL_HOURS;

  if (!skipNotify) {
    const { rows: cgRows } = await pool.query(
      `SELECT display_name, full_name FROM users WHERE id=$1`,
      [caregiverId]
    );
    const { rows: patientRows } = await pool.query(
      `SELECT COALESCE(language_preference,'vi') AS lang, push_token FROM users WHERE id=$1`,
      [alert.patient_id]
    );
    const pLang = patientRows[0]?.lang || 'vi';
    const cgFullName =
      cgRows[0]?.display_name || cgRows[0]?.full_name || t('brain.relative_fallback', pLang);
    const cgName = getShortName(cgFullName) || cgFullName;
    const actionKey = action === 'on_my_way' ? 'checkin.action_on_my_way' : 'checkin.action_seen';
    const actionLabel = t(actionKey, pLang);

    await sendCheckinNotification(
      pool,
      alert.patient_id,
      patientRows[0]?.push_token || null,
      'caregiver_confirmed',
      `${cgName} ${actionLabel}`,
      t('checkin.caregiver_confirmed_body', pLang, { name: cgName, action: actionLabel }),
      { alertId: String(alertId), caregiverId: String(caregiverId), action }
    );
  }

  return { ok: true, action };
}

/**
 * Lấy danh sách alerts chưa xác nhận dành cho caregiver hiện tại.
 */
async function getPendingCaregiverAlerts(pool, caregiverId) {
  // Filter chia 2 state:
  //   - 'active'  : sent <1h + session chưa resolved → modal urgent
  //   - 'missed'  : sent 1-12h, hoặc session đã resolved → soft notification
  //                 ("Bạn đã lỡ thông báo từ X")
  //   - >12h     : skip (stale, không show)
  const ACTIVE_THRESHOLD_HOURS = 1;
  const STALE_HOURS = 12;
  const { rows } = await pool.query(
    `SELECT cac.id as alert_id, cac.alert_type, cac.sent_at, cac.seen_at,
            cac.resent_at, cac.checkin_id,
            u.display_name, u.full_name,
            hc.current_status, hc.flow_state, hc.resolved_at,
            hc.triage_severity, hc.emergency_triggered,
            EXTRACT(EPOCH FROM (NOW() - cac.sent_at))/3600 AS hours_since_sent
     FROM caregiver_alert_confirmations cac
     JOIN users u ON u.id = cac.patient_id
     JOIN health_checkins hc ON hc.id = cac.checkin_id
     WHERE cac.caregiver_id=$1
       AND cac.confirmed_at IS NULL
       AND (cac.seen_at IS NULL OR (cac.resent_at IS NOT NULL AND cac.resent_at > cac.seen_at))
       AND cac.sent_at >= NOW() - make_interval(hours => $2)
     ORDER BY cac.sent_at DESC`,
    [caregiverId, STALE_HOURS]
  );
  return rows
    .filter((r) => r.alert_type === 'emergency' || !isRoutineMonitoringCheckin(r))
    .map((r) => {
      const hoursSinceSent = Number(r.hours_since_sent) || 0;
      const sessionDone = ['resolved', 'monitoring'].includes(r.flow_state) || r.resolved_at;
      // 'active' nếu fresh + session active. Else 'missed'.
      const state = hoursSinceSent < ACTIVE_THRESHOLD_HOURS && !sessionDone ? 'active' : 'missed';
      return {
        alertId: r.alert_id,
        alertType: r.alert_type,
        sentAt: r.sent_at,
        checkinId: r.checkin_id,
        patientName: r.full_name || r.display_name || t('brain.relative_fallback'),
        currentStatus: r.current_status,
        flowState: r.flow_state,
        state, // 'active' | 'missed' — FE render UI khác nhau
      };
    });
}

/**
 * Cron: gửi lại alert sau 30 phút nếu chưa xác nhận (tối đa 1 lần)
 */
async function runAlertConfirmationFollowUps(pool) {
  // Re-alert every 30 minutes until caregiver confirms, up to MAX_RESENDS times
  const MAX_RESENDS = 4; // max 4 re-alerts (= 2 hours total after initial)
  const RESEND_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

  // Find unconfirmed alerts where last send was >= 30 min ago and haven't hit max
  const cutoff = new Date(Date.now() - RESEND_INTERVAL_MS);
  const { rows } = await pool.query(
    `SELECT cac.*, u.push_token,
            COALESCE(u.language_preference, 'vi') AS cg_lang,
            p.display_name AS patient_name, p.full_name AS patient_full_name,
            hc.current_status, hc.flow_state, hc.triage_severity, hc.emergency_triggered,
            uc.relationship_type,
            CASE WHEN uc.requester_id = cac.patient_id THEN 'requester' ELSE 'addressee' END as patient_side
     FROM caregiver_alert_confirmations cac
     JOIN users u ON u.id = cac.caregiver_id
     JOIN users p ON p.id = cac.patient_id
     LEFT JOIN health_checkins hc ON hc.id = cac.checkin_id
     LEFT JOIN user_connections uc ON
       (uc.requester_id = cac.patient_id AND uc.addressee_id = cac.caregiver_id)
       OR (uc.requester_id = cac.caregiver_id AND uc.addressee_id = cac.patient_id)
     WHERE cac.confirmed_at IS NULL
       AND cac.resent_count < $1
       AND COALESCE(cac.resent_at, cac.sent_at) <= $2`,
    [MAX_RESENDS, cutoff]
  );

  for (const alert of rows) {
    // Also ignore false routine-monitoring alerts created by older versions.
    if (alert.alert_type !== 'emergency' && isRoutineMonitoringCheckin(alert)) continue;
    // Skip if alertFamily already sent a caregiver_alert to this caregiver within the resend interval
    const { rows: recentNotif } = await pool.query(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'caregiver_alert' AND created_at >= $2 LIMIT 1`,
      [alert.caregiver_id, cutoff]
    );
    if (recentNotif.length > 0) continue;

    const cgLang = alert.cg_lang || 'vi';
    const patientFullName =
      alert.patient_name || alert.patient_full_name || t('brain.relative_fallback', cgLang);
    const patientName = getShortName(patientFullName) || patientFullName;
    const patientDisplay =
      alert.patient_side === 'requester'
        ? getPatientRoleForCaregiver(alert.relationship_type, patientName, cgLang, true)
        : patientName;
    const resendNum = alert.resent_count + 1;
    const title =
      alert.alert_type === 'emergency'
        ? t('checkin.reminder_emergency_title', cgLang)
        : t('checkin.reminder_health_check_title', cgLang);
    const body = t('checkin.reminder_confirm_body', cgLang, { name: patientDisplay });

    await sendCheckinNotification(
      pool,
      alert.caregiver_id,
      alert.push_token || null,
      alert.alert_type,
      title,
      body,
      {
        alertId: String(alert.id),
        patientId: String(alert.patient_id),
        checkinId: String(alert.checkin_id),
      }
    );
    await pool.query(
      `UPDATE caregiver_alert_confirmations SET resent_count=$1, resent_at=NOW() WHERE id=$2`,
      [resendNum, alert.id]
    );
  }
  return { resent: rows.length };
}

// ─── Morning check-in notification (7am cron) ────────────────────────────────

/**
 * Send morning health check-in push to all users who haven't checked in today.
 * Called by basic.notification.service at hour=7.
 */
async function runMorningCheckin(pool, hour) {
  if (hour !== 7) return { type: 'morning_checkin', total: 0, sent: 0 };

  const { rows } = await pool.query(
    `SELECT u.id, u.push_token, COALESCE(u.language_preference,'vi') AS lang,
            u.display_name, u.full_name, uop.birth_year, uop.gender
     FROM users u
     JOIN user_onboarding_profiles uop ON uop.user_id = u.id
     LEFT JOIN user_notification_preferences np ON np.user_id = u.id
     WHERE u.push_token IS NOT NULL
       AND u.deleted_at IS NULL
       AND uop.onboarding_completed_at IS NOT NULL
       AND ${reminderTemplatesEnabledSql('morning_checkin')}
       AND NOT EXISTS (
         SELECT 1 FROM health_checkins hc
         WHERE hc.user_id = u.id AND hc.session_date = $1
       )
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.user_id = u.id AND n.type = 'morning_checkin'
           AND DATE(n.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh') = DATE(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')
       )`,
    [checkinDateVN()]
  );

  let sent = 0;
  for (const user of rows) {
    const h = getHonorifics(user);
    // Spread toàn bộ honorifics — cover {{CallName}} {{SelfRef}} {{Honorific}} PascalCase
    const hParams = { ...h };
    await sendCheckinNotification(
      pool,
      user.id,
      user.push_token,
      'morning_checkin',
      t('checkin.morning_title', user.lang, hParams),
      t('checkin.morning_body', user.lang, hParams),
      { type: 'morning_checkin' }
    );
    sent++;
  }

  return { type: 'morning_checkin', total: rows.length, sent };
}

// ─── Health Report ──────────────────────────────────────────────────────────

/**
 * Tạo báo cáo sức khoẻ tuần/tháng từ lịch sử check-in.
 * @param {object} pool
 * @param {number} userId
 * @param {number} days - 7 (tuần) hoặc 30 (tháng)
 * @param {{startDate: string, endDateExclusive: string, totalDays: number}|null} dateRange
 */
async function getHealthReport(pool, userId, days = 7, dateRange = null, { includeOccurrences = false } = {}) {
  const since = new Date();
  since.setDate(since.getDate() - days);
  const startDate = dateRange?.startDate || since.toISOString().slice(0, 10);
  const endDateExclusive = dateRange?.endDateExclusive || null;
  const totalDays = dateRange?.totalDays || days;
  const rangeClause = endDateExclusive ? 'AND session_date < $3' : '';
  const rangeParams = endDateExclusive
    ? [userId, startDate, endDateExclusive]
    : [userId, startDate];

  // Lấy tất cả sessions trong khoảng thời gian
  const { rows: sessions } = await pool.query(
    `SELECT id, session_date::text AS session_date, initial_status, current_status, flow_state,
            triage_summary, triage_severity, triage_messages,
            body_locations, body_location_other, triage_completed_at,
            resolved_at, family_alerted, emergency_triggered, last_response_at,
            occurrence_started_at AS created_at,
            ${includeOccurrences ? 'triage_state' : 'NULL::jsonb AS triage_state'}
     FROM health_checkins
     WHERE user_id = $1 AND session_date >= $2
       ${rangeClause}
     ORDER BY session_date DESC`,
    rangeParams
  );

  if (!sessions.length) {
    return {
      totalDays,
      checkinDays: 0,
      sessions: [],
      severityDistribution: { low: 0, medium: 0, high: 0, emergency: 0 },
      statusDistribution: { fine: 0, tired: 0, very_tired: 0, specific_concern: 0 },
      commonSymptoms: [],
      alerts: { familyAlerted: 0, emergencyTriggered: 0 },
      trend: 'stable',
      highlights: [],
    };
  }

  // Phân bố severity
  const severityDist = { low: 0, medium: 0, high: 0, emergency: 0 };
  const statusDist = { fine: 0, tired: 0, very_tired: 0, specific_concern: 0 };
  let familyAlerted = 0;
  let emergencyTriggered = 0;
  const symptomMap = {};

  for (const s of sessions) {
    if (s.triage_severity && severityDist[s.triage_severity] !== undefined) {
      severityDist[s.triage_severity]++;
    }
    if (s.initial_status && statusDist[s.initial_status] !== undefined) {
      statusDist[s.initial_status]++;
    }
    if (s.family_alerted) familyAlerted++;
    if (s.emergency_triggered) emergencyTriggered++;

    // Trích xuất triệu chứng từ triage_messages (chỉ giữ triệu chứng thực sự)
    const NON_SYMPTOM_ANSWERS = new Set([
      // Severity responses
      'nhẹ',
      'trung bình',
      'khá nặng',
      'rất nặng',
      'mild',
      'moderate',
      'quite severe',
      'very severe',
      // Time responses
      'vừa mới',
      'vài giờ trước',
      'từ sáng',
      'từ hôm qua',
      'vài tiếng trước',
      'just now',
      'a few hours ago',
      'since morning',
      'since yesterday',
      // Status responses
      'đã đỡ',
      'vẫn vậy',
      'mệt hơn',
      'đã đỡ hơn',
      'vẫn như cũ',
      'mệt hơn trước',
      'vẫn như lúc đầu',
      'có vẻ nặng hơn',
      'đang đỡ dần',
      'vẫn giống lúc đầu',
      'better',
      'about the same',
      'worse',
      'getting better',
      'getting worse',
      // Selection responses
      'không có gì thêm',
      'không có triệu chứng mới',
      'không thêm gì',
      // Action responses
      'nghỉ ngơi',
      'ăn uống',
      'uống nước',
      'uống thuốc',
      'chưa làm gì',
      'đã nghỉ ngơi',
      'đã ăn uống',
      'đã uống thuốc',
      // Cause responses
      'ngủ ít',
      'bỏ bữa',
      'căng thẳng',
      'quên uống thuốc',
      'không rõ',
      // Generic / yes-no
      'có',
      'không',
      'ổn',
      'ok',
      'đúng',
      'rồi',
      'chưa',
      'không có',
      'không có gì thêm',
      'nothing new',
      'nothing yet',
    ]);
    const msgs = Array.isArray(s.triage_messages) ? s.triage_messages : [];
    for (const m of msgs) {
      for (const value of Array.isArray(m.answer) ? m.answer : [m.answer]) {
        if (typeof value !== 'string') continue;
        const answer = value.toLowerCase().trim();
        if (answer.length > 1 && answer.length < 50 && !NON_SYMPTOM_ANSWERS.has(answer)) {
          symptomMap[answer] = (symptomMap[answer] || 0) + 1;
        }
      }
    }
  }

  // Top triệu chứng
  const commonSymptoms = Object.entries(symptomMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([symptom, count]) => ({ symptom, count }));

  // Xu hướng: so sánh nửa đầu vs nửa sau
  const half = Math.ceil(sessions.length / 2);
  const recentHalf = sessions.slice(0, half);
  const olderHalf = sessions.slice(half);
  const severityScore = { low: 1, medium: 2, high: 3, emergency: 4 };
  const avgRecent =
    recentHalf.reduce((s, r) => s + (severityScore[r.triage_severity] || 1), 0) /
    (recentHalf.length || 1);
  const avgOlder = olderHalf.length
    ? olderHalf.reduce((s, r) => s + (severityScore[r.triage_severity] || 1), 0) / olderHalf.length
    : avgRecent;

  let trend = 'stable';
  if (avgRecent < avgOlder - 0.3) trend = 'improving';
  else if (avgRecent > avgOlder + 0.3) trend = 'worsening';

  // Highlights
  const highlights = [];
  const checkinDays = new Set(sessions.map((s) => s.session_date)).size;
  highlights.push({ type: 'consistency', value: `${checkinDays}/${totalDays}` });
  if (severityDist.high + severityDist.emergency > 0)
    highlights.push({
      type: 'high_severity_days',
      value: severityDist.high + severityDist.emergency,
    });
  if (trend === 'improving') highlights.push({ type: 'trend', value: 'improving' });
  if (trend === 'worsening') highlights.push({ type: 'trend', value: 'worsening' });

  let history = sessions;
  if (includeOccurrences) {
    const { rows: archived } = await pool.query(
      `SELECT DISTINCT ON (a.checkin_id, a.started_at, a.completed_at)
              h.id, a.id AS occurrence_id, a.session_date::text AS session_date,
              a.initial_status, a.current_status, a.flow_state, a.triage_summary, a.triage_severity,
              a.triage_messages, a.triage_state, a.body_locations, a.body_location_other,
              a.emergency_triggered, a.started_at AS created_at, a.completed_at AS triage_completed_at
       FROM health_checkin_occurrences a
       JOIN health_checkins h ON h.id = a.checkin_id AND h.user_id = a.user_id
       WHERE a.user_id = $1 AND a.session_date >= $2
         ${endDateExclusive ? 'AND a.session_date < $3' : ''}
         AND (a.triage_summary IS NOT NULL OR a.current_status = 'fine')
         AND NOT (
           a.started_at = h.occurrence_started_at AND (
             (h.triage_completed_at IS NOT NULL AND a.completed_at = h.triage_completed_at
              AND (h.triage_state->>'phase' IS DISTINCT FROM 'followup'
                   OR h.triage_state->'completed' IS NOT NULL))
             OR (h.initial_status = 'fine' AND a.triage_summary IS NULL)
           )
         )
       ORDER BY a.checkin_id, a.started_at, a.completed_at,
                (a.triage_state IS NOT NULL) DESC, a.id DESC`,
      rangeParams
    );
    const current = sessions.flatMap((session) => {
      if (isCompletedCheckinResult(session) || session.emergency_triggered) return [session];
      if (session.current_status !== 'fine') return [];
      return [{
        ...session,
        initial_status: 'fine',
        created_at: session.last_response_at || session.created_at,
        triage_summary: null,
        triage_severity: null,
        triage_completed_at: null,
        triage_messages: [],
      }];
    });
    const historyTime = (session) => new Date(session.triage_completed_at || session.created_at).getTime();
    history = [...current, ...archived].sort((a, b) => historyTime(b) - historyTime(a));
  }

  const sessionSummaries = history.map((s) => ({
    id: includeOccurrences ? Number(s.id) : s.id,
    date: s.session_date,
    status: s.initial_status,
    currentStatus: s.current_status,
    severity: s.triage_severity,
    summary: s.triage_summary,
    flowState: s.flow_state,
    resolved: !!s.resolved_at,
    resolvedAt: s.resolved_at,
    createdAt: s.created_at,
    lastResponseAt: s.last_response_at,
    triageCompletedAt: s.triage_completed_at,
    bodyLocations: s.body_locations || [],
    bodyLocationOther: s.body_location_other,
    messages: Array.isArray(s.triage_messages) ? s.triage_messages : [],
    ...(includeOccurrences && {
      occurrenceId: s.occurrence_id || null,
      phaseId: isCompletedCheckinResult(s) && s.triage_summary &&
        (s.emergency_triggered || ['low', 'medium', 'high', 'emergency'].includes(s.triage_severity))
        ? s.occurrence_id
          ? `archive:${s.occurrence_id}`
          : phaseIdOf({ ...s, occurrence_started_at: s.created_at })
        : null,
    }),
  }));

  // Engagement stats (habit report)
  const engagementRes = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE no_response_count = 0) as responded,
       COUNT(*) as total,
       AVG(EXTRACT(HOUR FROM occurrence_started_at)) as avg_checkin_hour
     FROM health_checkins
     WHERE user_id = $1 AND session_date >= $2
       ${rangeClause}`,
    rangeParams
  );

  const engagement = engagementRes.rows[0];
  const responseRate =
    engagement.total > 0 ? Math.round((engagement.responded / engagement.total) * 100) : 0;

  return {
    totalDays,
    checkinDays,
    sessions: sessionSummaries,
    severityDistribution: severityDist,
    statusDistribution: statusDist,
    commonSymptoms,
    alerts: { familyAlerted, emergencyTriggered },
    trend,
    highlights,
    responseRate,
    avgCheckinHour: Math.round(engagement.avg_checkin_hour || 8),
  };
}

// ─── Health Score ────────────────────────────────────────────────────────────

/**
 * Compute a unified health score for the home screen.
 * @param {object} pool
 * @param {number} userId
 * @returns {{ level: 'ok'|'monitor'|'danger', factors: string[], checkinDone: boolean }}
 */
async function getHealthScore(pool, userId) {
  // Try cache first (TTL 3 min)
  const cached = await cacheGet(`health:score:${userId}`);
  if (cached) return cached;

  const today = checkinDateVN();
  const factors = [];

  // 1. Today's check-in
  const { rows: checkinRows } = await pool.query(
    `SELECT initial_status, triage_severity, emergency_triggered, flow_state, triage_completed_at
     FROM health_checkins WHERE user_id = $1 AND session_date = $2`,
    [userId, today]
  );
  const checkin = checkinRows[0] || null;
  // Check-in is "done" if:
  // - status is "fine" (no triage needed), OR
  // - triage completed, OR
  // - flow_state is "monitoring" or "resolved" (backend already processed)
  const checkinDone =
    checkin !== null &&
    (checkin.initial_status === 'fine' ||
      checkin.triage_completed_at !== null ||
      checkin.flow_state === 'monitoring' ||
      checkin.flow_state === 'resolved');

  // 2. Latest glucose (last 24h)
  const { rows: glucoseRows } = await pool.query(
    `SELECT gl.value
     FROM glucose_logs gl
     JOIN logs_common lc ON lc.id = gl.log_id
     WHERE lc.user_id = $1 AND lc.occurred_at >= NOW() - INTERVAL '24 hours'
     ORDER BY lc.occurred_at DESC LIMIT 1`,
    [userId]
  );
  const glucose = glucoseRows[0]?.value ?? null;

  // 3. Latest BP (last 24h)
  const { rows: bpRows } = await pool.query(
    `SELECT bp.systolic, bp.diastolic,
            TO_CHAR(ob.date_of_birth, 'YYYY-MM-DD') AS date_of_birth, ob.birth_year
     FROM blood_pressure_logs bp
     JOIN logs_common lc ON lc.id = bp.log_id
     LEFT JOIN user_onboarding_profiles ob ON ob.user_id = lc.user_id
     WHERE lc.user_id = $1 AND lc.occurred_at >= NOW() - INTERVAL '24 hours'
     ORDER BY lc.occurred_at DESC LIMIT 1`,
    [userId]
  );
  const systolic = bpRows[0]?.systolic ?? null;
  const diastolic = bpRows[0]?.diastolic ?? null;
  const bpProfile = { dateOfBirth: bpRows[0]?.date_of_birth, birthYear: bpRows[0]?.birth_year };
  const bpAssessment = assessBloodPressure(systolic, diastolic, bpProfile);
  const bpStatus = bloodPressureMetricStatus(systolic, diastolic, bpProfile);

  // 4. Compute level
  let level = 'ok';

  // Danger conditions
  if (checkin?.emergency_triggered) {
    level = 'danger';
    factors.push('emergency_triggered');
  }
  if (checkin?.triage_severity === 'emergency') {
    level = 'danger';
    factors.push('triage_severity_emergency');
  }
  if (checkin?.triage_severity === 'high') {
    level = 'danger';
    factors.push('triage_severity_high');
  }
  if (glucose !== null && glucose > 250) {
    level = 'danger';
    factors.push('glucose_very_high');
  }
  if (glucose !== null && glucose < 70) {
    level = 'danger';
    factors.push('glucose_very_low');
  }
  if (bpStatus === 'danger') {
    level = 'danger';
    if (Number(systolic) >= 180) factors.push('systolic_very_high');
    if (Number(diastolic) >= 120) factors.push('diastolic_very_high');
  }

  // Monitor conditions (only upgrade if not already danger)
  if (level !== 'danger') {
    if (checkin?.initial_status === 'tired') {
      level = 'monitor';
      factors.push('status_tired');
    }
    if (checkin?.triage_severity === 'medium') {
      level = 'monitor';
      factors.push('triage_severity_medium');
    }
    if (glucose !== null && glucose >= 200 && glucose <= 250) {
      level = 'monitor';
      factors.push('glucose_high');
    }
    if (bpStatus === 'monitor') {
      level = 'monitor';
      if (Number(systolic) >= 120) factors.push('systolic_high');
      if (Number(diastolic) >= 80) factors.push('diastolic_high');
      if (bpAssessment.low) factors.push('blood_pressure_low');
    }
  }

  const result = { level, factors, checkinDone };
  await cacheSet(`health:score:${userId}`, result, 180); // 3 min
  return result;
}

/**
 * DEV ONLY — Simulate time passing by setting next_checkin_at to past
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<Object|null>} - Updated session row or null
 */
async function simulateTimePassing(pool, userId) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
  const { rows } = await pool.query(
    `UPDATE health_checkins
     SET next_checkin_at = NOW() - INTERVAL '1 minute', updated_at = NOW()
     WHERE user_id = $1 AND session_date = $2 AND resolved_at IS NULL
     RETURNING id, next_checkin_at, flow_state, current_status`,
    [userId, today]
  );
  return rows[0] || null;
}

/**
 * DEV ONLY — Reset today's checkin session for testing
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<{reset: boolean}>}
 */
async function resetTodayCheckin(pool, userId, expected) {
  return resetCheckinForDay(pool, userId, checkinDateVN(), expected, (checkinId) => {
    const key = `${userId}:${checkinId}`;
    return earlySignalJobs.has(key) || [...triageRequests.keys()].some((id) => id.startsWith(`${key}:`));
  });
}

module.exports = {
  checkinDateVN,
  getTodayCheckin,
  getYesterdaySession,
  startCheckin,
  recordFollowUp,
  processTriageStep,
  triggerEmergency,
  runCheckinFollowUps,
  runMorningCheckin,
  confirmCaregiverAlert,
  getPendingCaregiverAlerts,
  runAlertConfirmationFollowUps,
  getHealthReport,
  getHealthScore,
  simulateTimePassing,
  resetTodayCheckin,
};
