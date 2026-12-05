const { decryptHealthRows } = require('../../security/health-field-encryption');
const crypto = require('crypto');
const { assertTenantAllowed } = require('./doctor-task.service');
const { assertProfileRequest } = require('./doctor-profile.service');
const {
  buildHealthTimeline,
  rebuildPatientHealthTimeline,
  stripCheckinAssessments,
} = require('../health/health-timeline.service');
const { openSharedCheckin } = require('./doctor-checkin-attachment.service');
const { clinicalConversation } = require('./doctor-conversation-context');
const { reconcileMissingData, documentedFacts } = require('./doctor-documented-facts');

const integrationError = (statusCode, code, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((result, key) => {
        result[key] = canonicalize(value[key]);
        return result;
      }, {});
  }
  return value;
};

const hashClinicalContext = (value) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex');

const buildDataQuality = (context, { includeDemographicGaps = true } = {}) => {
  const missing = [];
  const conflicts = [];
  if (includeDemographicGaps) {
    if (!context.profile.birth_year) missing.push('Chưa có năm sinh của bệnh nhân.');
    if (!context.profile.gender) missing.push('Chưa có giới tính của bệnh nhân.');
  }
  if (!Array.isArray(context.profile.allergies) || !context.profile.allergies.length)
    missing.push('Chưa có thông tin dị ứng hoặc xác nhận không dị ứng.');
  if (!(context.medications || []).length)
    missing.push('Chưa có danh sách thuốc đang dùng hoặc xác nhận không dùng thuốc.');
  const medicationDoses = new Map();
  for (const medication of context.medications || []) {
    const key = String(medication.med_name || '')
      .trim()
      .toLocaleLowerCase('vi');
    if (!key) continue;
    const dose = String(medication.dose_text || '').trim();
    if (medicationDoses.has(key) && medicationDoses.get(key) !== dose)
      conflicts.push(`Thuốc ${medication.med_name} có nhiều thông tin liều khác nhau.`);
    medicationDoses.set(key, dose);
  }
  for (const measurement of context.blood_pressure || []) {
    if (Number(measurement.systolic) <= Number(measurement.diastolic))
      conflicts.push(
        `Chỉ số huyết áp lúc ${measurement.occurred_at} có tâm thu không lớn hơn tâm trương.`
      );
  }
  if ((context.medications || []).length && documentedFacts(context).noCurrentMedicines)
    conflicts.push(
      'Bệnh nhân xác nhận hiện không dùng thuốc nhưng hồ sơ có bản ghi thuốc; cần đối chiếu thời điểm sử dụng.'
    );
  return {
    missing_data: reconcileMissingData(context, [...new Set(missing)]),
    conflicts: [...new Set(conflicts)],
  };
};

const loadDoctorClinicalContext = async (pool, input) => {
  const { tenantId, appUserId, taskId } = assertProfileRequest(input);
  assertTenantAllowed(tenantId);
  const task = await pool.query(
    `SELECT payload->'payload'->>'app_user_id' AS app_user_id,
            payload->'payload'->>'summary' AS summary,
            payload->'payload'->'clinical_intake' AS clinical_intake,
            payload->'payload'->'legal_screening' AS legal_screening,
            checkin_attachment, created_at
       FROM doctor_task_outbox
      WHERE tenant_id = $1 AND payload->>'event_type' = 'doctor.task.requested'
        AND payload->'payload'->>'task_id' = $2 LIMIT 1`,
    [tenantId, taskId]
  );
  if (!task.rows[0] || task.rows[0].app_user_id !== appUserId) {
    throw integrationError(404, 'DOCTOR_TASK_NOT_FOUND', 'The Doctor task was not found.');
  }
  const patientSummary = input.touchpoint === 'patient_summary';
  // JSONB keeps exact ages numeric and legacy age groups as text.
  const declaredProfile = patientSummary ? `,
                CASE WHEN p.date_of_birth IS NULL THEN to_jsonb(p.age)
                     ELSE to_jsonb(EXTRACT(YEAR FROM AGE((NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, p.date_of_birth))::int)
                END AS age,
                p.height_cm, p.weight_kg, p.blood_type,
                p.body_type, p.joint_issues, p.flexibility, p.stairs_performance, p.exercise_freq,
                p.walking_habit, p.water_intake, p.sleep_duration, p.sleep_hours, p.checkup_freq,
                p.meals_per_day, p.post_meal_drowsy, p.dinner_time, p.sweet_intake, p.goal, p.user_goal,
                COALESCE(p.raw_profile->'medications', '[]'::jsonb) AS declared_medications` : '';
  const [profile, bloodPressure, glucose, medication, symptoms, records, checkins, messages, ivrIntake] =
    await Promise.all([
      pool.query(
        `SELECT COALESCE(EXTRACT(YEAR FROM p.date_of_birth)::int, p.birth_year) AS birth_year,
                p.gender, p.daily_medication,
                COALESCE(p.medical_conditions, '[]'::jsonb) AS conditions,
                COALESCE(p.chronic_symptoms, '[]'::jsonb) AS chronic_symptoms,
                COALESCE(p.raw_profile->'allergies', '[]'::jsonb) AS allergies${declaredProfile}
           FROM user_onboarding_profiles p WHERE p.user_id = $1`,
        [appUserId]
      ),
      pool.query(
        `SELECT logs.systolic, logs.diastolic, logs.pulse, 'mmHg' AS unit, common.occurred_at
           FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common JOIN blood_pressure_logs logs ON logs.log_id = common.id
          WHERE common.user_id = $1 ORDER BY common.occurred_at DESC LIMIT 30`,
        [appUserId]
      ),
      pool.query(
        `SELECT logs.value, logs.unit, logs.context, logs.meal_tag, common.occurred_at
           FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common JOIN glucose_logs logs ON logs.log_id = common.id
          WHERE common.user_id = $1 ORDER BY common.occurred_at DESC LIMIT 30`,
        [appUserId]
      ),
      pool.query(
        `SELECT logs.med_name, logs.dose_text, logs.frequency_text, common.occurred_at, common.source
           FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common JOIN medication_logs logs ON logs.log_id = common.id
          WHERE common.user_id = $1 ORDER BY common.occurred_at DESC LIMIT 30`,
        [appUserId]
      ),
      pool.query(
        `SELECT symptom_name, severity, occurred_date FROM symptom_logs
          WHERE user_id = $1 ORDER BY occurred_date DESC LIMIT 30`,
        [appUserId]
      ),
      pool.query(
        `SELECT record_type, diagnosis, summary, treatment, recorded_at
           FROM doctor_patient_medical_records WHERE user_id = $1
          ORDER BY recorded_at DESC LIMIT 30`,
        [appUserId]
      ),
      pool.query(
        `SELECT id, session_date, initial_status, current_status, flow_state,
                resolved_at, updated_at
           FROM health_checkins WHERE user_id = $1 ORDER BY session_date DESC LIMIT 12`,
        [appUserId]
      ),
      pool.query(
        `SELECT id, sender_type, sender_ref, message_type, content, created_at
           FROM doctor_task_messages
          WHERE tenant_id = $1 AND task_id = $2 AND user_id = $3 AND deleted_at IS NULL
            AND (sender_type = 'patient'
                 OR (sender_type = 'doctor'
                     AND COALESCE(sender_ref, '') NOT IN ('doctor-sla-worker', 'doctor-ivr-completion')))
          ORDER BY created_at ASC, id ASC`,
        [tenantId, taskId, appUserId]
      ),
      patientSummary
        ? require('../doctor-ivr/ivr.service').loadConsultationIvrIntake(pool, { tenant: tenantId, taskId, user: Number(appUserId) })
        : [],
    ]);
  records.rows = decryptHealthRows(
    appUserId,
    'doctor_patient_medical_records',
    ['diagnosis', 'summary', 'treatment'],
    records.rows
  );
  messages.rows = decryptHealthRows(appUserId, 'doctor_task_messages', ['content'], messages.rows);
  const timelineMarkdown = patientSummary
    ? (await buildHealthTimeline(pool, appUserId, { forConsultation: true })).markdown
    : await rebuildPatientHealthTimeline(pool, appUserId);
  const conversation = clinicalConversation({
    conversation: messages.rows.filter((message) => !patientSummary || message.sender_ref !== 'doctor-ivr-worker').map((message) => ({
      id: String(message.id),
      role: message.sender_type === 'patient' ? 'patient' : 'doctor',
      sender_ref: message.sender_ref,
      message: message.content,
      message_type: message.message_type,
      created_at: new Date(message.created_at).toISOString(),
    })),
  }).map(({ sender_ref: _senderRef, ...turn }) => turn);
  const latestPatientMessage =
    [...conversation].reverse().find((message) => message.role === 'patient') || null;
  // The request form is also patient-authored. The chat UI displays this
  // opening complaint, so the copilot must see it even before a chat is sent.
  // Its synthetic identity must never replace the real patient-message version.
  const initialPatientStatement = task.rows[0].summary?.trim()
    ? {
        id: `intake:${taskId}`,
        role: 'patient',
        source: 'intake',
        message: task.rows[0].summary.trim(),
        message_type: 'question',
        created_at: new Date(task.rows[0].created_at).toISOString(),
      }
    : null;
  if (initialPatientStatement && conversation[0]?.message !== initialPatientStatement.message)
    conversation.unshift(initialPatientStatement);
  const attachment = openSharedCheckin(appUserId, task.rows[0].checkin_attachment);
  // The longitudinal timeline is already supplied separately for the copilot.
  if (attachment) delete attachment.health_timeline;
  const context = {
    ...(attachment ? { shared_checkin: attachment } : {}),
    profile: profile.rows[0] || {},
    blood_pressure: bloodPressure.rows,
    glucose: glucose.rows,
    medications: require('../../security/health-field-encryption').decryptHealthRows(
      appUserId,
      'medication_logs',
      ['med_name'],
      medication.rows
    ),
    symptoms: symptoms.rows,
    medical_records: records.rows,
    // This snapshot comes only from the signed Doctor integration. Historical
    // medical records must not be mistaken for the plan for this task.
    consultation_summary: input.consultation_summary || null,
    checkins: checkins.rows,
    conversation,
    latest_patient_message: latestPatientMessage,
    initial_patient_statement: initialPatientStatement,
    health_timeline_markdown: stripCheckinAssessments(timelineMarkdown),
    ...(patientSummary ? { ivr_intake: ivrIntake } : {}),
  };
  const quality = buildDataQuality(context, { includeDemographicGaps: !patientSummary });
  const hashInput = {
    ...context,
    health_timeline_markdown: patientSummary ? context.health_timeline_markdown : undefined,
    task_summary: input.task_summary || '',
    policy_version: input.clinical_support?.policy_version || '',
    ...(patientSummary ? {
      clinical_intake: task.rows[0].clinical_intake ?? null,
      legal_screening: task.rows[0].legal_screening ?? null,
    } : {}),
  };
  return {
    ...context,
    ...quality,
    clinical_intake: task.rows[0].clinical_intake ?? null,
    legal_screening: task.rows[0].legal_screening ?? null,
    context_version: latestPatientMessage?.id || '0',
    context_hash: hashClinicalContext(hashInput),
  };
};

module.exports = { buildDataQuality, hashClinicalContext, loadDoctorClinicalContext };
