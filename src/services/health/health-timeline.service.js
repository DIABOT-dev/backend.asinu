'use strict';
const { activeLogTypeFilter, foodAndWaterLoggingEnabled } = require('../../config/logging-availability');
const { encryptHealthField, decryptHealthRows } = require('../../security/health-field-encryption');

const escapeMarkdown = (value) =>
  String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .trim();

const statusLabel = {
  fine: 'ổn',
  tired: 'hơi mệt',
  very_tired: 'rất mệt',
  specific_concern: 'có triệu chứng cụ thể',
};

const severityLabel = {
  low: 'nhẹ',
  medium: 'trung bình',
  high: 'cao',
  critical: 'nguy cấp',
  emergency: 'khẩn cấp',
};

const answerText = (answer) => {
  if (Array.isArray(answer)) return answer.map((item) => answerText(item)).join(', ');
  if (answer && typeof answer === 'object') return JSON.stringify(answer);
  return String(answer ?? '');
};

// Older consultation snapshots use the same headings and one-line fields.
// Keep indented patient answers even when their question uses one of these labels.
const stripCheckinAssessments = (markdown) =>
  markdown
    .split(/(?=^## )/m)
    .map((section) =>
      section.startsWith('## Check-in ')
        ? section.replace(/^- (?:Severity|Summary):[^\r\n]*(?:\r?\n|$)/gm, '')
        : section
    )
    .join('');

// Old attachments contain the original rendered timeline. Project it when
// opening it for Doctor, without rewriting the patient's stored snapshot.
function projectDoctorHealthTimeline(markdown) {
  const lifestylePrefix = '- Lifestyle and goals: ';
  const lifestyleKeys = ['goal', 'exercise_freq', 'walking_habit', 'sleep_hours', 'checkup_freq'];
  let heading = '';
  return stripCheckinAssessments(markdown).split(/\r?\n/u).flatMap((line) => {
    if (line.startsWith('## ')) {
      heading = line.slice(3);
    } else if (heading === 'Patient profile and declared health information' && line.startsWith(lifestylePrefix)) {
      try {
        const fields = JSON.parse(line.slice(lifestylePrefix.length).replace(/\\([\\|])/gu, '$1'));
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return [];
        return [lifestylePrefix + escapeMarkdown(JSON.stringify(
          Object.fromEntries(lifestyleKeys.filter(key => Object.hasOwn(fields, key)).map(key => [key, fields[key]]))
        ))];
      } catch {
        return [];
      }
    } else if (heading === 'Health measurements and symptom logs' && line.startsWith('- ') && line !== '- No health logs recorded.') {
      const separator = line.indexOf(': ');
      if (separator === -1 || !/^(?:blood pressure|glucose|medication|insulin|symptom) /u.test(line.slice(separator + 2))) {
        return [];
      }
      const metadataStart = line.slice(separator + 2).search(/; (?:note|metadata) /u);
      if (metadataStart !== -1 && !line.slice(separator + 2).startsWith('symptom ')) {
        return [line.slice(0, separator + 2 + metadataStart)];
      }
    }
    return [line];
  }).join('\n');
}

const buildHealthTimeline = async (
  pool,
  userId,
  { forConsultation = false, forDoctor = false } = {}
) => {
  const sharingWithDoctor = forConsultation || forDoctor;
  const includeFoodAndWater = foodAndWaterLoggingEnabled && !sharingWithDoctor;
  const logTypeFilter = forConsultation
    ? "log_type IN ('bp', 'blood_pressure', 'glucose', 'medication', 'insulin')"
    : forDoctor
      ? "log_type NOT IN ('weight', 'water', 'meal')"
      : activeLogTypeFilter;
  const [
    profileResult,
    checkinResult,
    logsResult,
    symptomsResult,
    recordsResult,
    messagesResult,
    filesResult,
  ] = await Promise.all([
    pool.query(
      `SELECT p.*, EXTRACT(YEAR FROM p.date_of_birth)::int AS birth_year_from_date
         FROM user_onboarding_profiles p
        WHERE p.user_id = $1`,
      [userId]
    ),
    pool.query(
      `SELECT id, session_date::text AS session_date, initial_status, current_status, triage_severity,
            triage_summary, triage_messages, triage_completed_at, occurrence_started_at AS started_at
       FROM health_checkins
      WHERE user_id = $1
      UNION ALL
      SELECT checkin_id, session_date::text, initial_status, current_status, triage_severity,
             triage_summary, triage_messages, completed_at, started_at
        FROM health_checkin_occurrences
       WHERE $2 AND user_id = $1 AND completed_at IS NOT NULL
      ORDER BY session_date ASC, started_at ASC, id ASC`,
      [userId, forConsultation]
    ),
    pool.query(
      `SELECT common.occurred_at, common.log_type, common.source,
              CASE WHEN NOT $2::boolean THEN common.note END AS note,
              CASE WHEN NOT $2::boolean THEN common.metadata END AS metadata,
              bp.systolic, bp.diastolic, bp.pulse,
              glucose.value AS glucose_value, glucose.unit AS glucose_unit,
              medication.med_name, medication.dose_text, medication.frequency_text,
              ${includeFoodAndWater ? 'water.volume_ml, meal.calories_kcal, meal.meal_text,' : ''}
              insulin.insulin_type, insulin.dose_units, insulin.unit AS insulin_unit,
              insulin.timing, insulin.injection_site
         FROM (SELECT * FROM logs_common WHERE ${logTypeFilter}) common
         -- Each detail has one row per log. Keep the lookups scoped to the selected log IDs.
         LEFT JOIN LATERAL (
           SELECT systolic, diastolic, pulse FROM blood_pressure_logs WHERE log_id = common.id LIMIT 1
         ) bp ON TRUE
         LEFT JOIN LATERAL (
           SELECT value, unit FROM glucose_logs WHERE log_id = common.id LIMIT 1
         ) glucose ON TRUE
         LEFT JOIN LATERAL (
           SELECT med_name, dose_text, frequency_text FROM medication_logs WHERE log_id = common.id LIMIT 1
         ) medication ON TRUE
         ${includeFoodAndWater ? `
         LEFT JOIN LATERAL (
           SELECT volume_ml FROM water_logs WHERE log_id = common.id LIMIT 1
         ) water ON TRUE
         LEFT JOIN LATERAL (
           SELECT calories_kcal, meal_text FROM meal_logs WHERE log_id = common.id LIMIT 1
         ) meal ON TRUE` : ''}
         LEFT JOIN LATERAL (
           SELECT insulin_type, dose_units, unit, timing, injection_site FROM insulin_logs WHERE log_id = common.id LIMIT 1
         ) insulin ON TRUE
        WHERE common.user_id = $1
        ORDER BY common.occurred_at ASC, common.id ASC`,
      [userId, sharingWithDoctor]
    ),
    pool.query(
      `SELECT symptom_name, severity, occurred_date, created_at
           FROM symptom_logs
          WHERE user_id = $1
          ORDER BY occurred_date ASC, id ASC`,
      [userId]
    ),
    pool.query(
      `SELECT record_type, title, diagnosis, summary, treatment, notes,
              doctor_ref, source_task_id, recorded_at
         FROM doctor_patient_medical_records
        WHERE user_id = $1 ORDER BY recorded_at ASC, id ASC`,
      [userId]
    ),
    forConsultation ? { rows: [] } : pool.query(
      `SELECT task_id, sender_type, message_type, content, created_at
         FROM doctor_task_messages
        WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`,
      [userId]
    ),
    forConsultation ? { rows: [] } : pool.query(
      `SELECT name, mime_type, size_bytes, source_task_id, created_at
         FROM doctor_patient_files
        WHERE user_id = $1 ORDER BY created_at ASC, id ASC`,
      [userId]
    ),
  ]);
  recordsResult.rows = decryptHealthRows(userId, 'doctor_patient_medical_records', ['title', 'diagnosis', 'summary', 'treatment', 'notes'], recordsResult.rows);
  logsResult.rows = decryptHealthRows(userId, 'medication_logs', ['med_name'], logsResult.rows);
  messagesResult.rows = decryptHealthRows(userId, 'doctor_task_messages', ['content'], messagesResult.rows);
  const profile = profileResult.rows[0] || {};
  const rawProfile =
    profile.raw_profile && typeof profile.raw_profile === 'object' ? profile.raw_profile : {};
  const profileValue = (value, fallback = 'not declared') => {
    if (value == null || value === '' || (Array.isArray(value) && value.length === 0))
      return fallback;
    return Array.isArray(value) || typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
  };
  const rows = checkinResult.rows;
  const birthInformation = forConsultation
    ? profile.birth_year_from_date ?? profile.birth_year
    : profile.birth_year || profile.date_of_birth;
  const lines = [
    '# Health timeline',
    '',
    '> De-identified health timeline assembled from onboarding, health logs, check-ins and consultations. Use as context only; verify with the patient.',
    '',
    '## Patient profile and declared health information',
    `- Gender: ${escapeMarkdown(profileValue(profile.gender))}`,
    `- Birth year/date of birth: ${escapeMarkdown(profileValue(birthInformation))}`,
    `- Height: ${escapeMarkdown(profileValue(profile.height_cm))} cm`,
    `- Weight: ${escapeMarkdown(profileValue(profile.weight_kg))} kg`,
    `- Blood type: ${escapeMarkdown(profileValue(profile.blood_type))}`,
    `- Medical conditions: ${escapeMarkdown(profileValue(profile.medical_conditions, 'none declared'))}`,
    `- Chronic symptoms: ${escapeMarkdown(profileValue(profile.chronic_symptoms, 'none declared'))}`,
    `- Joint issues: ${escapeMarkdown(profileValue(profile.joint_issues, 'none declared'))}`,
    `- Daily medication: ${escapeMarkdown(profileValue(profile.daily_medication))}`,
    `- Allergies: ${escapeMarkdown(profileValue(rawProfile.allergies, 'none declared'))}`,
    `- Medications declared: ${escapeMarkdown(profileValue(rawProfile.medications, 'none declared'))}`,
    `- Lifestyle and goals: ${escapeMarkdown(
      profileValue({
        goal: profile.goal || profile.user_goal,
        exercise_freq: profile.exercise_freq,
        walking_habit: profile.walking_habit,
        sleep_hours: profile.sleep_hours || profile.sleep_duration,
        ...(!sharingWithDoctor && { water_intake: profile.water_intake }),
        checkup_freq: profile.checkup_freq,
      })
    )}`,
    ...(!forConsultation
      ? [`- Profile updated at: ${escapeMarkdown(profile.updated_at || 'unknown')}`]
      : []),
    '',
  ];

  for (const row of rows) {
    const date = row.session_date ? String(row.session_date).slice(0, 10) : 'unknown date';
    lines.push(`## Check-in ${date}`);
    lines.push(
      `- Status: ${escapeMarkdown(statusLabel[row.current_status] || statusLabel[row.initial_status] || row.current_status || 'chưa rõ')}`
    );
    if (!forConsultation && row.triage_severity)
      lines.push(
        `- Severity: ${escapeMarkdown(severityLabel[row.triage_severity] || row.triage_severity)}`
      );
    if (!forConsultation && row.triage_summary)
      lines.push(`- Summary: ${escapeMarkdown(row.triage_summary)}`);
    if (row.triage_completed_at)
      lines.push(`- Completed at: ${escapeMarkdown(row.triage_completed_at)}`);
    const messages = Array.isArray(row.triage_messages) ? row.triage_messages : [];
    if (messages.length) {
      lines.push('- Answers:');
      for (const message of messages) {
        const question = escapeMarkdown(
          message.question || message.question_text || message.question_id || 'Question'
        );
        const answer = escapeMarkdown(answerText(message.answer));
        if (answer) lines.push(`  - ${question}: ${answer}`);
      }
    }
    lines.push('');
  }

  lines.push('## Health measurements and symptom logs');
  if (!logsResult.rows.length) lines.push('- No health logs recorded.');
  for (const log of logsResult.rows) {
    const values = [];
    if (log.systolic != null)
      values.push(
        `blood pressure ${log.systolic}/${log.diastolic}${log.pulse ? `, pulse ${log.pulse}` : ''}`
      );
    if (log.glucose_value != null)
      values.push(`glucose ${log.glucose_value} ${log.glucose_unit || ''}`);
    if (log.med_name)
      values.push(`medication ${log.med_name} ${log.dose_text || ''} ${log.frequency_text || ''}`);
    if (log.volume_ml != null) values.push(`water ${log.volume_ml} ml`);
    if (log.meal_text || log.calories_kcal != null)
      values.push(
        `meal ${log.meal_text || ''}${log.calories_kcal != null ? `, ${log.calories_kcal} kcal` : ''}`
      );
    if (log.dose_units != null)
      values.push(
        `insulin ${log.insulin_type || ''} ${log.dose_units}${log.insulin_unit || ' U'}${log.timing ? `, ${log.timing}` : ''}`
      );
    if (!sharingWithDoctor) {
      if (log.note) values.push(`note ${log.note}`);
      if (log.metadata && Object.keys(log.metadata).length)
        values.push(`metadata ${JSON.stringify(log.metadata)}`);
    }
    if (values.length)
      lines.push(`- ${escapeMarkdown(log.occurred_at)}: ${escapeMarkdown(values.join('; '))}`);
  }
  for (const symptom of symptomsResult.rows) {
    lines.push(
      `- ${escapeMarkdown(symptom.occurred_date)}: symptom ${escapeMarkdown(symptom.symptom_name)}${symptom.severity ? ` (${escapeMarkdown(symptom.severity)})` : ''}`
    );
  }
  lines.push('');

  lines.push('## Medical records');
  if (!recordsResult.rows.length) lines.push('- No medical records recorded.');
  for (const record of recordsResult.rows) {
    lines.push(
      `- ${escapeMarkdown(record.recorded_at)} | ${escapeMarkdown(record.record_type || record.title || 'record')}: ${escapeMarkdown([record.diagnosis, record.summary, record.treatment, record.notes].filter(Boolean).join(' | '))}`
    );
  }
  lines.push('');

  if (!forConsultation) {
    lines.push('## Consultation conversation timeline');
    if (!messagesResult.rows.length) lines.push('- No consultation messages recorded.');
    for (const message of messagesResult.rows) {
      lines.push(
        `- ${escapeMarkdown(message.created_at)} | task ${escapeMarkdown(message.task_id)} | ${message.sender_type === 'patient' ? 'Patient' : 'Doctor'}: ${escapeMarkdown(message.content)}`
      );
    }
    lines.push('');
  }

  if (!forConsultation) {
    lines.push('## Patient attachments');
    if (!filesResult.rows.length) lines.push('- No attachments recorded.');
    for (const file of filesResult.rows) {
      lines.push(
        `- ${escapeMarkdown(file.created_at)} | ${escapeMarkdown(file.name)} | ${escapeMarkdown(file.mime_type)} | task ${escapeMarkdown(file.source_task_id)}`
      );
    }
    lines.push('');
  }

  return { markdown: lines.join('\n'), checkinCount: rows.length };
};

const rebuildPatientHealthTimeline = async (pool, userId) => {
  const { markdown, checkinCount } = await buildHealthTimeline(pool, userId);
  await pool.query(
    `INSERT INTO patient_health_timeline_documents(user_id, content_markdown, checkin_count, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id) DO UPDATE SET content_markdown = EXCLUDED.content_markdown,
       checkin_count = EXCLUDED.checkin_count, updated_at = NOW()`,
    [userId, encryptHealthField(userId, 'patient_health_timeline_documents.content_markdown', markdown), checkinCount]
  );
  return markdown;
};

module.exports = { buildHealthTimeline, rebuildPatientHealthTimeline, stripCheckinAssessments, projectDoctorHealthTimeline };
