'use strict';

const { isUnknown, affirmativeParts } = require('../../core/checkin/triage-facts');
const { isCompletedCheckinResult, phaseIdOf } = require('../checkin/checkin-cancellation.service');
const {
  decryptHealthField,
  encryptHealthField,
} = require('../../security/health-field-encryption');

const field = 'doctor_task_outbox.checkin_attachment';

function openAttachment(userId, stored) {
  return stored ? JSON.parse(decryptHealthField(userId, field, stored)) : null;
}

function sealAttachment(userId, attachment) {
  return encryptHealthField(userId, field, JSON.stringify(attachment));
}

async function readCompletedCheckin(db, userId, reference, lock = false) {
  const archived = /^archive:([1-9]\d{0,18})$/.exec(reference.phase_id);
  if (archived && BigInt(archived[1]) > 9223372036854775807n) {
    return { kind: 'CHECKIN_UNAVAILABLE' };
  }
  const { rows } = archived
    ? await db.query(
        `SELECT triage_state, triage_messages, completed_at AS triage_completed_at,
                triage_summary, triage_severity, emergency_triggered,
                body_locations, body_location_other
           FROM health_checkin_occurrences
          WHERE user_id=$1 AND checkin_id=$2 AND id=$3 AND completed_at IS NOT NULL
          ${lock ? 'FOR SHARE' : ''}`,
        [userId, reference.checkin_id, archived[1]]
      )
    : await db.query(
        `SELECT id, occurrence_started_at, created_at, triage_state, triage_messages,
                triage_completed_at, triage_summary, triage_severity, emergency_triggered,
                body_locations, body_location, body_location_other
           FROM health_checkins WHERE user_id=$1 AND id=$2 AND triage_completed_at IS NOT NULL
           ${lock ? 'FOR SHARE' : ''}`,
        [userId, reference.checkin_id]
      );
  const row = rows[0];
  const state = row?.triage_state || {};
  const result = state.completed?.result || {};
  if (
    !isCompletedCheckinResult(row) ||
    (!archived && phaseIdOf(row) !== reference.phase_id)
  ) {
    return { kind: 'CHECKIN_UNAVAILABLE' };
  }
  const severity = row.emergency_triggered || result.severity === 'emergency'
    ? 'emergency'
    : row.triage_severity;
  if (!['low', 'medium', 'high', 'emergency'].includes(severity) || !row.triage_summary) {
    return { kind: 'CHECKIN_UNAVAILABLE' };
  }
  const messages = Array.isArray(row.triage_messages) ? row.triage_messages : [];
  const warnings = messages.filter((item) => /^(?:compact_)?red_flags(?:_q\d+)?$/.test(item.step));
  const reported = result.hasRedFlag ||
    (result.hasRedFlag === undefined &&
      warnings.some((item) => affirmativeParts(item.answer).length));
  const uncertain = warnings.some((item) =>
    (Array.isArray(item.answer) ? item.answer : [item.answer]).some(isUnknown)
  );
  const answers = (items) =>
    (Array.isArray(items) ? items : []).map(({ question, answer }) => ({
      question,
      answer: Array.isArray(answer) ? answer.join('; ') : answer,
    }));
  return {
    attachment: {
      checkin_id: reference.checkin_id,
      phase_id: reference.phase_id,
      completed_at: new Date(row.triage_completed_at).toISOString(),
      severity,
      warning_signs: reported ? 'reported' : uncertain ? 'uncertain' : 'not_reported',
      symptoms: Array.isArray(result.recordedSymptoms) ? result.recordedSymptoms : [],
      body_locations: row.body_locations || (row.body_location ? [row.body_location] : []),
      location_detail: row.body_location_other || null,
      baseline_answers: answers(state.baseline_answers),
      answers: answers(row.triage_messages),
      conclusion: result.narrative || row.triage_summary,
      recommendation: result.recommendation || '',
      disclaimer: result.disclaimer || '',
      ai_notice: result.aiNotice || '',
    },
  };
}

module.exports = { readCompletedCheckin, openAttachment, sealAttachment };
