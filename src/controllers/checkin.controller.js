const checkinService = require('../services/checkin/checkin.service');
const checkinApiService = require('../services/checkin/checkin-api.service');
const cancellationService = require('../services/checkin/checkin-cancellation.service');
const engagementService = require('../services/profile/engagement.service');
const { t, getLang } = require('../i18n');
const {
  BODY_LOCATIONS,
  getLocationOptions,
  getSymptomsForLocation,
} = require('../services/checkin/body-location');

const TRIAGE_STEPS = new Set([
  'symptoms',
  'associated',
  'onset',
  'progression',
  'red_flags',
  'cause',
  'action',
  'followup_status',
  'followup_detail',
]);
const { isDetailedStep, MAX_DETAILED_ANSWERS } = require('../core/checkin/triage-detail-questions');
const { isAdaptiveStep } = require('../services/checkin/adaptive-question.service');
const { isCompactStep } = require('../services/checkin/compact-interview.service');

async function startCheckinHandler(pool, req, res) {
  const {
    status,
    body_locations: bodyLocations,
    body_location_other: bodyLocationOther,
    restart = false,
    source = 'scheduled',
  } = req.body;
  // Backward compat: nếu FE cũ gửi body_location single → wrap vào array
  let locations = bodyLocations;
  if (!locations && req.body.body_location) {
    locations = [req.body.body_location];
  }

  if (!['fine', 'tired', 'very_tired', 'specific_concern'].includes(status)) {
    return res.status(400).json({ ok: false, error: t('error.invalid_status', getLang(req)) });
  }
  if (typeof restart !== 'boolean' || !['scheduled', 'instant'].includes(source)) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }
  // Validate locations array (mỗi element phải nằm trong enum)
  if (locations !== undefined && locations !== null) {
    if (!Array.isArray(locations)) {
      return res.status(400).json({
        ok: false,
        error: t('error.body_locations_array', getLang(req)),
        code: 'BODY_LOCATIONS_ARRAY_REQUIRED',
      });
    }
    const invalid = locations.find((l) => !BODY_LOCATIONS.includes(l));
    if (invalid) {
      return res.status(400).json({
        ok: false,
        error: t('error.invalid_body_location', getLang(req), { location: invalid }),
        code: 'INVALID_BODY_LOCATION',
      });
    }
    // Dedupe + giới hạn cứng max 7 (toàn bộ enum) để tránh array bloated
    locations = [...new Set(locations)].slice(0, 7);
  }
  // body_location_other: optional free-text, sanitize length
  let other = null;
  if (bodyLocationOther && typeof bodyLocationOther === 'string') {
    other = bodyLocationOther.trim().slice(0, 2000);
    if (!other) other = null;
  }

  try {
    const session = await checkinApiService.startCheckin(
      pool,
      req.user.id,
      status,
      locations,
      other,
      {
        restart,
        source,
      }
    );
    let gift = null;
    try {
      const gifts = require('../services/checkin-gifts/gift.service');
      gift = await gifts.publicGift(
        pool,
        await gifts.safeAssign(pool, req.user.id, session),
        getLang(req)
      );
    } catch {
      /* Rewards never block the accepted health response. */
    }
    return res.json({ ok: true, session, gift });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

/**
 * GET /api/mobile/checkin/locations
 * Trả về list 7 body locations + symptom suggestions cho FE T2 + T3 screen.
 */
async function getLocationsHandler(pool, req, res) {
  const lang = getLang(req);
  const locations = getLocationOptions(lang).map((loc) => ({
    ...loc,
    symptoms: getSymptomsForLocation(loc.key, lang),
  }));
  return res.json({ ok: true, locations });
}

async function followUpHandler(pool, req, res) {
  const { checkin_id, status } = req.body;
  if (!checkin_id || !['fine', 'specific_concern', 'tired', 'very_tired'].includes(status)) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }
  try {
    const { session, alreadyResolved } = await checkinApiService.recordFollowUp(
      pool,
      req.user.id,
      checkin_id,
      status
    );
    if (!session)
      return res.status(404).json({ ok: false, error: t('error.session_not_found', getLang(req)) });
    if (alreadyResolved) {
      return res.json({ ok: true, session, already_resolved: true });
    }
    return res.json({ ok: true, session });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function triageHandler(pool, req, res) {
  const {
    checkin_id,
    previous_answers = [],
    conclusion_format,
    assessment_version,
    adaptive_questions,
    interview_layout,
    phase_id,
    wait_for_ai,
  } = req.body;
  if (!checkin_id)
    return res.status(400).json({ ok: false, error: t('error.missing_checkin_id', getLang(req)) });
  const validAnswers =
    Array.isArray(previous_answers) &&
    previous_answers.length <=
      (adaptive_questions === true ||
      [2, 3].includes(assessment_version) ||
      previous_answers.some((item) => isDetailedStep(item?.step) || isAdaptiveStep(item?.step) || isCompactStep(item?.step))
        ? MAX_DETAILED_ANSWERS
        : 8) &&
    previous_answers.every(
      (item) =>
        item &&
        typeof item.question === 'string' &&
        item.question.trim().length > 0 &&
        item.question.length <= 500 &&
        (item.step === undefined ||
          (typeof item.step === 'string' &&
            (TRIAGE_STEPS.has(item.step) ||
              isDetailedStep(item.step) ||
              isAdaptiveStep(item.step) || isCompactStep(item.step)))) &&
        ((typeof item.answer === 'string' && item.answer.length <= 2000) ||
          (Array.isArray(item.answer) &&
            item.answer.length <= 20 &&
            item.answer.every((answer) => typeof answer === 'string' && answer.length <= 500)))
    );
  if (
    !validAnswers ||
    (wait_for_ai !== undefined && typeof wait_for_ai !== 'boolean') ||
    (phase_id !== undefined &&
      (typeof phase_id !== 'string' || !phase_id.trim() || phase_id.length > 160)) ||
    (adaptive_questions !== undefined && typeof adaptive_questions !== 'boolean') ||
    (assessment_version !== undefined && ![2, 3].includes(assessment_version)) ||
    (interview_layout !== undefined && interview_layout !== 'eight_groups') ||
    (conclusion_format !== undefined && !['structured', 'narrative'].includes(conclusion_format))
  ) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }
  try {
    let progress;
    const pending = checkinService.processTriageStep(
      pool,
      req.user.id,
      checkin_id,
      previous_answers,
      getLang(req),
      {
        conclusionFormat: conclusion_format,
        assessmentVersion: assessment_version,
        adaptiveQuestions: adaptive_questions,
        interviewLayout: interview_layout,
        phaseId: phase_id,
        waitForAi: wait_for_ai === true,
        observeProgress: (current) => { progress = current; },
      }
    );
    // The service deduplicates the same user/phase/answer request. Reply before
    // proxy timeouts; repeating this request waits on the SAME operation.
    let timer;
    const waiting = Symbol('processing');
    let result;
    try {
      result = wait_for_ai === true
        ? await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve(waiting), 8000); })])
        : await pending;
    } finally {
      clearTimeout(timer);
    }
    if (result === waiting) return res.status(202).json({
      ok: true, processing: true, ...(progress?.stage ? { stage: progress.stage } : {}),
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    if (err.code === 'CHECKIN_QUESTION_RETRY')
      return res.status(503).json({ ok: false, code: err.code, error: t('checkin.triage.question_retry', getLang(req)) });
    if (err.code === 'CHECKIN_ANSWER_RETRY')
      return res.status(503).json({ ok: false, code: err.code, error: t('checkin.triage.answer_retry', getLang(req)) });
    if (err.code === 'TRIAGE_CHANGED')
      return res
        .status(409)
        .json({ ok: false, code: err.code, error: t('checkin.triage.changed', getLang(req)) });
    if (err.code === 'SESSION_NOT_FOUND') {
      return res
        .status(404)
        .json({ ok: false, code: err.code, error: t('error.session_not_found', getLang(req)) });
    }
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function cancelCheckinHandler(pool, req, res) {
  const { checkin_id, phase_id } = req.body;
  if (
    !/^[1-9]\d*$/.test(String(checkin_id)) ||
    typeof phase_id !== 'string' ||
    !phase_id.trim() ||
    phase_id.length > 160
  ) {
    return res
      .status(400)
      .json({ ok: false, code: 'INVALID_INPUT', error: t('error.invalid_payload', getLang(req)) });
  }
  try {
    const result = await cancellationService.cancelCheckin(pool, req.user.id, checkin_id, phase_id);
    return res.json({ ok: true, ...result });
  } catch (error) {
    const code = error.code;
    const known = ['SESSION_NOT_FOUND', 'TRIAGE_CHANGED', 'CHECKIN_ALREADY_COMPLETED'].includes(
      code
    );
    return res.status(known ? error.statusCode : 500).json({
      ok: false,
      code: known ? code : 'INTERNAL_ERROR',
      error: t(known ? 'checkin.cancel.changed' : 'error.server', getLang(req)),
    });
  }
}

async function todayCheckinHandler(pool, req, res) {
  try {
    const { session, continuityMessage } = await checkinService.getTodayCheckin(
      pool,
      req.user.id,
      getLang(req)
    );
    return res.json({ ok: true, session, continuityMessage });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function emergencyHandler(pool, req, res) {
  const { location } = req.body; // { lat, lng, accuracy }
  const validLocation =
    location === undefined ||
    location === null ||
    (typeof location === 'object' &&
      !Array.isArray(location) &&
      Number.isFinite(location.lat) &&
      location.lat >= -90 &&
      location.lat <= 90 &&
      Number.isFinite(location.lng) &&
      location.lng >= -180 &&
      location.lng <= 180 &&
      (location.accuracy === undefined ||
        (Number.isFinite(location.accuracy) && location.accuracy >= 0)));
  if (!validLocation) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }
  try {
    const result = await checkinApiService.triggerEmergency(pool, req.user.id, location);
    return res.json(result);
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function pendingAlertsHandler(pool, req, res) {
  try {
    const alerts = await checkinService.getPendingCaregiverAlerts(pool, req.user.id);
    return res.json({ ok: true, alerts });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function confirmAlertHandler(pool, req, res) {
  const { alert_id, action } = req.body;
  if (!alert_id || !['seen', 'on_my_way', 'called'].includes(action)) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }
  try {
    const result = await checkinService.confirmCaregiverAlert(pool, req.user.id, alert_id, action);
    if (!result.ok) {
      return res.status(result.code === 'FORBIDDEN' ? 403 : 404).json(result);
    }
    return res.json(result);
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

// DEV ONLY — simulate time passing: set next_checkin_at to past so follow-up triggers immediately
async function simulateTimePassHandler(pool, req, res) {
  try {
    const session = await checkinService.simulateTimePassing(pool, req.user.id);
    if (!session) {
      return res.json({
        ok: false,
        error: t('error.no_active_checkin', getLang(req)),
        code: 'NO_ACTIVE_CHECKIN',
      });
    }
    return res.json({ ok: true, session, message: t('error.followup_ready', getLang(req)) });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

// DEV ONLY — reset today's checkin session for testing
async function resetTodayHandler(pool, req, res) {
  const { checkin_id: checkinId, phase_id: phaseId } = req.body || {};
  if ((checkinId != null && !/^[1-9]\d*$/.test(String(checkinId))) ||
    (phaseId != null && (checkinId == null || typeof phaseId !== 'string' || !phaseId.trim() || phaseId.length > 160))) {
    return res.status(400).json({ ok: false, code: 'INVALID_INPUT', error: t('error.invalid_payload', getLang(req)) });
  }
  try {
    const result = await checkinService.resetTodayCheckin(pool, req.user.id, {
      checkinId: checkinId == null ? checkinId : String(checkinId), phaseId,
    });
    return res.json({ ok: true, ...result, message: t('success.today_session_reset', getLang(req)) });
  } catch (err) {
    if (err.code === 'TRIAGE_CHANGED') {
      return res.status(409).json({ ok: false, code: err.code, error: t('checkin.cancel.changed', getLang(req)) });
    }
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

async function healthReportHandler(pool, req, res) {
  const period = req.query.period || 'week'; // 'week' | 'month'
  if (!['week', 'month'].includes(period)) {
    return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
  }

  let dateRange = null;
  if (req.query.month !== undefined) {
    const monthValue = String(req.query.month);
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthValue);
    if (period !== 'month' || !match) {
      return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year < 2000 || year > 2100) {
      return res.status(400).json({ ok: false, error: t('error.invalid_params', getLang(req)) });
    }
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    dateRange = {
      startDate: `${match[1]}-${match[2]}-01`,
      endDateExclusive: `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`,
      totalDays: new Date(Date.UTC(year, month, 0)).getUTCDate(),
    };
  }

  const days = period === 'month' ? 30 : 7;
  try {
    const report = await checkinService.getHealthReport(pool, req.user.id, days, dateRange, {
      includeOccurrences: req.query.include_occurrences === '1',
    });
    return res.json({ ok: true, period, month: req.query.month || undefined, ...report });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

/**
 * GET /api/mobile/health-score
 * Get user's health score
 */
async function healthScoreHandler(pool, req, res) {
  try {
    const result = await checkinService.getHealthScore(pool, req.user.id);
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

/**
 * GET /api/mobile/engagement/pattern
 * Get user's engagement pattern
 */
async function engagementPatternHandler(pool, req, res) {
  try {
    const pattern = await engagementService.getUserPattern(pool, req.user.id);
    return res.json({ ok: true, ...pattern });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

/**
 * GET /api/mobile/engagement/optimal-time
 * Get user's optimal notification time
 */
async function engagementOptimalTimeHandler(pool, req, res) {
  try {
    const times = await engagementService.getOptimalNotificationTime(pool, req.user.id);
    return res.json({ ok: true, ...times });
  } catch (err) {
    return res
      .status(500)
      .json({ ok: false, error: t('error.server', getLang(req)), code: 'INTERNAL_ERROR' });
  }
}

module.exports = {
  cancelCheckinHandler,
  startCheckinHandler,
  getLocationsHandler,
  followUpHandler,
  triageHandler,
  todayCheckinHandler,
  emergencyHandler,
  pendingAlertsHandler,
  confirmAlertHandler,
  healthReportHandler,
  resetTodayHandler,
  simulateTimePassHandler,
  healthScoreHandler,
  engagementPatternHandler,
  engagementOptimalTimeHandler,
};
