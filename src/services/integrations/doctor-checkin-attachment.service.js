'use strict';

const { isUnknown, affirmativeParts } = require('../../core/checkin/triage-facts');
const { isCompletedCheckinResult, phaseIdOf } = require('../checkin/checkin-cancellation.service');
const { projectDoctorHealthTimeline } = require('../health/health-timeline.service');
const { checkinSectionForStep } = require('./doctor-checkin-form');
const {
  decryptHealthField,
  encryptHealthField,
} = require('../../security/health-field-encryption');

const field = 'doctor_task_outbox.checkin_attachment';

function openAttachment(userId, stored) {
  return stored ? JSON.parse(decryptHealthField(userId, field, stored)) : null;
}

function openSharedCheckin(userId, stored, includeHealthTimeline = true) {
  const snapshot = openAttachment(userId, stored);
  if (!snapshot) return null;
  const {
    checkin_id,
    phase_id,
    completed_at,
    status,
    body_locations,
    location_detail,
    baseline_answers,
    answers,
    health_timeline,
  } = snapshot;
  return {
    checkin_id,
    phase_id,
    completed_at,
    status,
    body_locations,
    location_detail,
    baseline_answers,
    answers,
    // Older Doctor pages read the array even when no symptom summary is shared.
    symptoms: [],
    ...(includeHealthTimeline && health_timeline && { health_timeline: projectDoctorHealthTimeline(health_timeline) }),
  };
}

function sealAttachment(userId, attachment) {
  return encryptHealthField(userId, field, JSON.stringify(attachment));
}

async function loadSharedCheckin(db, userId, stored) {
  const snapshot = openSharedCheckin(userId, stored);
  if (!snapshot?.answers?.length || snapshot.answers.some((entry) => entry.section)) return snapshot;
  if (!snapshot.phase_id) return snapshot;
  let { attachment } = await readCompletedCheckin(db, userId, snapshot);
  if (!attachment && !snapshot.phase_id.startsWith('archive:')) {
    const archived = await db.query(
      `SELECT id FROM health_checkin_occurrences
        WHERE user_id=$1 AND checkin_id=$2 AND triage_state->>'phase_id'=$3
          AND completed_at >= $4::timestamptz
          AND completed_at < $4::timestamptz + INTERVAL '1 millisecond'
        ORDER BY snapshot_updated_at DESC LIMIT 1`,
      [userId, snapshot.checkin_id, snapshot.phase_id, snapshot.completed_at]
    );
    if (archived.rows[0]) {
      ({ attachment } = await readCompletedCheckin(db, userId, {
        ...snapshot,
        phase_id: `archive:${archived.rows[0].id}`,
      }));
    }
  }
  if (!attachment || attachment.completed_at !== snapshot.completed_at) return snapshot;
  // Earlier snapshots did not store the question category. Reuse it only for
  // entries that still match the originally shared question and answer.
  const answers = snapshot.answers.map((entry, index) => {
    const source = attachment.answers[index];
    return source?.question === entry.question && source.answer === entry.answer
      ? { ...entry, section: source.section, selected_options: source.selected_options }
      : entry;
  });
  return { ...snapshot, answers };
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
                current_status, body_locations, body_location_other
           FROM health_checkin_occurrences
          WHERE user_id=$1 AND checkin_id=$2 AND id=$3 AND completed_at IS NOT NULL
          ${lock ? 'FOR SHARE' : ''}`,
        [userId, reference.checkin_id, archived[1]]
      )
    : await db.query(
        `SELECT id, occurrence_started_at, created_at, triage_state, triage_messages,
                triage_completed_at, triage_summary, triage_severity, emergency_triggered,
                current_status, body_locations, body_location, body_location_other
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
    (Array.isArray(items) ? items : []).map(({ question, answer, step }) => ({
      question,
      answer: Array.isArray(answer) ? answer.join('; ') : answer,
      ...(Array.isArray(answer) && answer.length > 1 && { selected_options: answer }),
      section: checkinSectionForStep(step),
    }));
  return {
    attachment: {
      checkin_id: reference.checkin_id,
      phase_id: reference.phase_id,
      completed_at: new Date(row.triage_completed_at).toISOString(),
      status: row.current_status,
      severity,
      warning_signs: reported ? 'reported' : uncertain ? 'uncertain' : 'not_reported',
      body_locations: row.body_locations || (row.body_location ? [row.body_location] : []),
      location_detail: row.body_location_other || null,
      baseline_answers: answers(state.baseline_answers),
      answers: answers(row.triage_messages),
    },
  };
}

module.exports = { readCompletedCheckin, openAttachment, openSharedCheckin, loadSharedCheckin, sealAttachment };
