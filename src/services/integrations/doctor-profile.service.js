const { decryptHealthRows } = require('../../security/health-field-encryption');
const crypto = require('crypto');
const { loadSharedCheckin, openSharedCheckin } = require('./doctor-checkin-attachment.service');
const {
  authenticatedAssetUrl,
  isSupportedPatientFile,
  requirePrivateDeliveryConfig,
  resourceTypeForMime,
} = require('../media/private-media.service');

const DOCTOR_SECRET = process.env.DOCTOR_ASINU_INTEGRATION_SECRET || '';
const MAX_SKEW_SECONDS = Number(process.env.DOCTOR_INTEGRATION_MAX_SKEW_SECONDS || 300);
const DEFAULT_TENANT_ID = process.env.DOCTOR_DEFAULT_TENANT_ID || 'clinic-demo';
const DECLARED_DAILY_MEDICATION = new Map([
  ['Có', 'yes'],
  ['Không', 'no'],
  ['Chỉ thực phẩm chức năng', 'supplements_only'],
]);
const ALLOWED_TENANT_IDS = new Set(
  (process.env.DOCTOR_ALLOWED_TENANT_IDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);

const integrationError = (statusCode, code, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const isAllowedTenant = (tenantId) => {
  if (ALLOWED_TENANT_IDS.size > 0) return ALLOWED_TENANT_IDS.has(tenantId);
  return tenantId === DEFAULT_TENANT_ID;
};

const verifyDoctorSignature = (req) => {
  if (!DOCTOR_SECRET)
    throw integrationError(
      503,
      'DOCTOR_PROFILE_NOT_CONFIGURED',
      'Doctor profile integration is not configured.'
    );
  const timestamp = Number(req.headers['x-doctor-timestamp']);
  const received = String(req.headers['x-doctor-signature'] || '').replace(/^sha256=/i, '');
  const rawBody = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.from(JSON.stringify(req.body || {}));
  if (
    !Number.isInteger(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - timestamp) > MAX_SKEW_SECONDS
  ) {
    throw integrationError(
      401,
      'DOCTOR_PROFILE_SIGNATURE_EXPIRED',
      'Doctor profile signature is expired.'
    );
  }
  const expected = crypto
    .createHmac('sha256', DOCTOR_SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  const receivedBuffer = Buffer.from(received, 'hex');
  if (
    !received ||
    expectedBuffer.length !== receivedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
  ) {
    throw integrationError(
      401,
      'DOCTOR_PROFILE_SIGNATURE_INVALID',
      'Doctor profile signature is invalid.'
    );
  }
};

const assertProfileRequest = (body) => {
  const tenantId = typeof body?.tenant_id === 'string' ? body.tenant_id.trim() : '';
  const appUserId = String(body?.app_user_id || '').trim();
  const taskId = typeof body?.task_id === 'string' ? body.task_id.trim() : '';
  if (!tenantId || !appUserId || !taskId) {
    throw integrationError(
      400,
      'INVALID_DOCTOR_PROFILE_REQUEST',
      'tenant_id, app_user_id and task_id are required.'
    );
  }
  if (!isAllowedTenant(tenantId)) {
    throw integrationError(
      403,
      'DOCTOR_TENANT_NOT_ALLOWED',
      'The requested Doctor tenant is not allowed.'
    );
  }
  return { tenantId, appUserId, taskId };
};

const patientAvatarUrl = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const avatar = new URL(value);
    return avatar.protocol === 'https:' && !avatar.username && !avatar.password ? avatar.href : null;
  } catch {
    return null;
  }
};

const loadPatientProfile = async (pool, req) => {
  verifyDoctorSignature(req);
  const { tenantId, appUserId, taskId } = assertProfileRequest(req.body);
  const requestedBefore = req.body.history_before;
  const historyBefore = typeof requestedBefore === 'string' ? Date.parse(requestedBefore) : null;
  if (requestedBefore !== undefined && (historyBefore === null || !Number.isFinite(historyBefore) ||
      new Date(historyBefore).toISOString() !== requestedBefore)) {
    throw integrationError(400, 'INVALID_DOCTOR_PROFILE_REQUEST', 'Invalid patient profile cutoff.');
  }
  const before = typeof requestedBefore === 'string' ? requestedBefore : null;
  const requestedHistory = req.body.history_task_ids;
  if (requestedHistory !== undefined && (!Array.isArray(requestedHistory) || requestedHistory.length > 50 ||
      requestedHistory.some((id) => typeof id !== 'string' || !id.trim() || id.length > 160))) {
    throw integrationError(400, 'INVALID_DOCTOR_PROFILE_REQUEST', 'Invalid consultation history scope.');
  }
  const historyTaskIds = requestedHistory ? [...new Set([taskId, ...requestedHistory])] : null;
  const task = await pool.query(
    `SELECT payload->'payload'->>'app_user_id' AS app_user_id, checkin_attachment, created_at AS shared_at
       FROM doctor_task_outbox
      WHERE tenant_id = $1 AND payload->>'event_type' = 'doctor.task.requested'
        AND payload->'payload'->>'task_id' = $2
      LIMIT 1`,
    [tenantId, taskId]
  );
  if (!task.rows[0] || task.rows[0].app_user_id !== appUserId) {
    throw integrationError(
      404,
      'DOCTOR_TASK_NOT_FOUND',
      'The requested Doctor task was not found.'
    );
  }

  const result = await pool.query(
    `SELECT u.id, u.avatar_url,
            p.gender, p.age, p.birth_year, p.date_of_birth, p.height_cm,
            p.weight_kg AS declared_weight_kg, p.daily_medication,
            COALESCE(latest_weight.weight_kg, p.weight_kg) AS weight_kg,
            latest_weight.occurred_at AS weight_measured_at,
            COALESCE(p.medical_conditions, '[]'::jsonb) AS medical_conditions,
            COALESCE(p.chronic_symptoms, '[]'::jsonb) AS chronic_symptoms,
            COALESCE(p.raw_profile, '{}'::jsonb) AS raw_profile,
            COALESCE(p.updated_at, u.updated_at, u.created_at) AS profile_version
       FROM users u
       LEFT JOIN user_onboarding_profiles p ON p.user_id = u.id
         AND ($2::timestamptz IS NULL OR p.updated_at < $2)
       LEFT JOIN LATERAL (
         SELECT w.weight_kg, l.occurred_at
           FROM logs_common l JOIN weight_logs w ON w.log_id = l.id
          WHERE l.user_id = u.id AND l.log_type = 'weight'
            AND ($2::timestamptz IS NULL OR GREATEST(l.occurred_at, l.created_at) < $2)
          ORDER BY l.occurred_at DESC, l.id DESC LIMIT 1
       ) latest_weight ON TRUE
      WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [appUserId, before]
  );
  const patient = result.rows[0];
  if (!patient) throw integrationError(404, 'PATIENT_NOT_FOUND', 'Patient not found.');

  let age = null;
  const ageOn = historyBefore === null ? new Date() : new Date(historyBefore - 1);
  if (patient.date_of_birth) {
    const birthDate = new Date(patient.date_of_birth);
    if (!Number.isNaN(birthDate.getTime())) {
      age = Math.max(0, ageOn.getUTCFullYear() - birthDate.getUTCFullYear());
      if (
        age > 0 && (ageOn.getUTCMonth() < birthDate.getUTCMonth() ||
        (ageOn.getUTCMonth() === birthDate.getUTCMonth() &&
          ageOn.getUTCDate() < birthDate.getUTCDate()))
      )
        age -= 1;
    }
  } else if (patient.birth_year) {
    const birthYear = Number(patient.birth_year);
    if (
      Number.isInteger(birthYear) &&
      birthYear > 1900 &&
      birthYear <= ageOn.getUTCFullYear()
    ) {
      age = ageOn.getUTCFullYear() - birthYear;
    }
  }
  const reportedAge = String(patient.age ?? '').trim();
  if (age === null && /^\d{1,3}$/.test(reportedAge) && Number(reportedAge) <= 120) {
    age = Number(reportedAge);
  }
  const declaredAgeRange = age === null && /^(?:\d{1,3}[-–]\d{1,3}|\d{1,3}\+)$/.test(reportedAge)
    ? reportedAge : null;

  const records = await pool.query(
    `SELECT id, record_type, title, diagnosis, summary, treatment, notes,
            doctor_ref, source_task_id, recorded_at, created_at, updated_at
       FROM doctor_patient_medical_records
      WHERE user_id = $1 AND ($2::text[] IS NULL OR source_task_id IS NULL OR source_task_id = ANY($2::text[]))
        AND ($3::timestamptz IS NULL OR GREATEST(recorded_at, created_at, updated_at) < $3)
      ORDER BY recorded_at DESC LIMIT 100`,
    [appUserId, historyTaskIds, before]
  );
  records.rows = decryptHealthRows(appUserId, 'doctor_patient_medical_records', ['title', 'diagnosis', 'summary', 'treatment', 'notes'], records.rows);
  const files = await pool.query(
    `SELECT id, name, mime_type, size_bytes, public_id, resource_type, delivery_type,
            source_task_id, uploaded_by, created_at
       FROM doctor_patient_files
      WHERE user_id = $1 AND source_task_id = $2
        AND ($3::timestamptz IS NULL OR created_at < $3)
      ORDER BY created_at DESC, id DESC LIMIT 100`,
    [appUserId, taskId, before]
  );
  const consultationHistory = historyTaskIds ? { rows: [] } : await pool.query(
    `WITH request_history AS (
      SELECT event_id,
             payload->>'event_type' AS event_type,
             payload->'payload'->>'task_id' AS task_id,
             COALESCE(payload->'payload'->>'status', 'queued') AS status,
             status AS delivery_status,
             payload->'payload'->>'service_code' AS service_code,
             payload->'payload'->>'specialty' AS specialty,
             payload->'payload'->>'service_flow' AS service_flow,
             payload->'payload'->>'priority' AS priority,
             payload->'payload'->>'summary' AS summary,
             COALESCE(payload->'payload'->>'doctor_name', payload->'payload'->>'doctor_ref', '—') AS doctor_name,
             COALESCE((payload->>'occurred_at')::timestamptz, created_at) AS date
        FROM doctor_task_outbox
       WHERE tenant_id = $1
         AND payload->>'event_type' = 'doctor.task.requested'
         AND payload->'payload'->>'app_user_id' = $2
    ), lifecycle_history AS (
      SELECT event_id, event_type, task_id, status, 'received' AS delivery_status,
             payload->>'service_code' AS service_code,
             payload->>'specialty' AS specialty,
             payload->>'service_flow' AS service_flow,
             payload->>'priority' AS priority,
             payload->>'summary' AS summary,
             COALESCE(doctor_ref, '—') AS doctor_name,
             occurred_at AS date
        FROM doctor_task_lifecycle_events
       WHERE tenant_id = $1 AND app_user_id = $2::integer
    )
    SELECT * FROM request_history WHERE ($3::timestamptz IS NULL OR date < $3)
    UNION ALL
    SELECT * FROM lifecycle_history WHERE ($3::timestamptz IS NULL OR date < $3)
    ORDER BY date DESC LIMIT 100`,
    [tenantId, appUserId, before]
  );
  const [bloodPressure, glucose, medications, symptoms, historicalCheckins] = await Promise.all([
    pool.query(
      `SELECT common.occurred_at, logs.systolic, logs.diastolic, logs.pulse, logs.unit
         FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common
         JOIN blood_pressure_logs logs ON logs.log_id = common.id
        WHERE common.user_id = $1
          AND ($2::timestamptz IS NULL OR GREATEST(common.occurred_at, common.created_at) < $2)
        ORDER BY common.occurred_at DESC LIMIT 90`,
      [appUserId, before]
    ),
    pool.query(
      `SELECT common.occurred_at, logs.value, logs.unit, logs.context, logs.meal_tag
         FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common
         JOIN glucose_logs logs ON logs.log_id = common.id
        WHERE common.user_id = $1
          AND ($2::timestamptz IS NULL OR GREATEST(common.occurred_at, common.created_at) < $2)
        ORDER BY common.occurred_at DESC LIMIT 90`,
      [appUserId, before]
    ),
    pool.query(
      `SELECT logs.med_name, logs.dose_text,
              logs.frequency_text, common.occurred_at
         FROM (SELECT * FROM logs_common WHERE log_type <> 'weight') common
         JOIN medication_logs logs ON logs.log_id = common.id
        WHERE common.user_id = $1
          AND ($2::timestamptz IS NULL OR GREATEST(common.occurred_at, common.created_at) < $2)
        ORDER BY common.occurred_at DESC LIMIT 150`,
      [appUserId, before]
    ),
    pool.query(
      `SELECT symptom_name, severity, occurred_date
         FROM symptom_logs WHERE user_id = $1
          AND ($2::timestamptz IS NULL OR (
            occurred_date < ($2 AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            AND (created_at IS NULL OR created_at < $2)
          ))
        ORDER BY occurred_date DESC, id DESC LIMIT 50`,
      [appUserId, before]
    ),
    historyTaskIds && historyTaskIds.length > 1 ? pool.query(
      `SELECT payload->'payload'->>'task_id' AS task_id, checkin_attachment
         FROM doctor_task_outbox
        WHERE tenant_id = $1 AND payload->>'event_type' = 'doctor.task.requested'
          AND payload->'payload'->>'app_user_id' = $2
          AND payload->'payload'->>'task_id' = ANY($3::text[])
          AND checkin_attachment IS NOT NULL
          AND ($4::timestamptz IS NULL OR created_at < $4)
        ORDER BY created_at DESC LIMIT 20`,
      [tenantId, appUserId, historyTaskIds.filter((id) => id !== taskId), before]
    ) : { rows: [] },
  ]);

  const rawProfile =
    patient.raw_profile && typeof patient.raw_profile === 'object' ? patient.raw_profile : {};
  const allergies = Array.isArray(rawProfile.allergies)
    ? rawProfile.allergies.filter((item) => typeof item === 'string').slice(0, 50)
    : [];
  const declaredMedications = Array.isArray(rawProfile.medications)
    ? [...new Set(rawProfile.medications
        .map((item) => typeof item === 'string' ? item : item?.med_name ?? item?.name)
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim()).filter(Boolean))].slice(0, 50)
    : [];

  const checkinInScope = (checkin) =>
    checkin && (historyBefore === null || Date.parse(checkin.completed_at) < historyBefore);
  const sharedBeforeCutoff = historyBefore === null || new Date(task.rows[0].shared_at).getTime() < historyBefore;
  const sharedCheckin = sharedBeforeCutoff
    ? await loadSharedCheckin(pool, appUserId, task.rows[0].checkin_attachment)
    : null;
  return {
    ...(before ? { history_before: before } : {}),
    shared_checkin: checkinInScope(sharedCheckin) ? sharedCheckin : null,
    history_checkins: historicalCheckins.rows.flatMap(({ task_id, checkin_attachment }) => {
      try {
        const snapshot = openSharedCheckin(appUserId, checkin_attachment, false);
        return checkinInScope(snapshot) ? [{ ...snapshot, task_id }] : [];
      } catch {
        return [];
      }
    }),
    avatar_url: patientAvatarUrl(patient.avatar_url),
    gender: patient.gender || null,
    age,
    declared_age_range: declaredAgeRange,
    height_cm: patient.height_cm ?? null,
    weight_kg: patient.weight_kg ?? null,
    declared_weight_kg: patient.declared_weight_kg ?? null,
    weight_measured_at: patient.weight_measured_at ?? null,
    consultation_history: consultationHistory.rows,
    medical_records: records.rows,
    medical_conditions: Array.isArray(patient.medical_conditions) ? patient.medical_conditions : [],
    chronic_symptoms: Array.isArray(patient.chronic_symptoms) ? patient.chronic_symptoms : [],
    allergies,
    declared_medications: declaredMedications,
    declared_daily_medication:
      DECLARED_DAILY_MEDICATION.get(patient.daily_medication ?? rawProfile.daily_medication) ?? null,
    medications: [...new Map(require('../../security/health-field-encryption')
      .decryptHealthRows(appUserId, 'medication_logs', ['med_name'], medications.rows)
      .reverse().map(row => [String(row.med_name).toLocaleLowerCase('vi'), row])).values()].slice(-50).reverse(),
    recent_symptoms: symptoms.rows,
    vitals: {
      blood_pressure: bloodPressure.rows.reverse(),
      glucose: glucose.rows.reverse(),
    },
    attachments: files.rows.map((file) => ({
      id: String(file.id),
      name: file.name,
      mime_type: file.mime_type,
      size_bytes: file.size_bytes,
      size: `${Math.max(1, Math.round(Number(file.size_bytes) / 1024))} KB`,
      url: authenticatedAssetUrl(
        file.public_id,
        ['image', 'video', 'raw'].includes(file.resource_type)
          ? file.resource_type
          : resourceTypeForMime(file.mime_type),
        file.delivery_type,
        file.mime_type
      ),
      source_task_id: file.source_task_id,
      uploaded_by: file.uploaded_by,
      created_at: file.created_at ? new Date(file.created_at).toISOString() : null,
    })),
    app_user_id: String(patient.id),
    profile_version: patient.profile_version
      ? new Date(patient.profile_version).toISOString()
      : null,
  };
};

const loadAuthorisedPatient = async (pool, body) => {
  const { tenantId, appUserId, taskId } = assertProfileRequest(body);
  const task = await pool.query(
    `SELECT payload->'payload'->>'app_user_id' AS app_user_id
       FROM doctor_task_outbox WHERE tenant_id = $1
        AND payload->'payload'->>'task_id' = $2 LIMIT 1`,
    [tenantId, taskId]
  );
  if (!task.rows[0] || task.rows[0].app_user_id !== appUserId) {
    throw integrationError(
      404,
      'DOCTOR_TASK_NOT_FOUND',
      'The requested Doctor task was not found.'
    );
  }
  return { tenantId, appUserId, taskId };
};

const createPatientFile = async (pool, req) => {
  verifyDoctorSignature(req);
  const { appUserId, taskId } = await loadAuthorisedPatient(pool, req.body);
  const { file_name, mime_type, size_bytes, content_base64, uploaded_by } = req.body || {};
  const content = typeof content_base64 === 'string' ? Buffer.from(content_base64, 'base64') : null;
  const normalizedMimeType = typeof mime_type === 'string' ? mime_type.trim().toLowerCase() : '';
  if (
    !file_name ||
    !normalizedMimeType ||
    !content ||
    content.length === 0 ||
    content.length > 10 * 1024 * 1024
  ) {
    throw integrationError(400, 'INVALID_PATIENT_FILE', 'A valid file up to 10 MB is required.');
  }
  if (Number(size_bytes) !== content.length) {
    throw integrationError(400, 'INVALID_PATIENT_FILE_SIZE', 'The file size is invalid.');
  }
  if (!isSupportedPatientFile(content, normalizedMimeType)) {
    throw integrationError(400, 'INVALID_PATIENT_FILE', 'The patient file content is invalid.');
  }
  const resourceType = resourceTypeForMime(normalizedMimeType);
  try {
    requirePrivateDeliveryConfig();
  } catch {
    throw integrationError(
      503,
      'CLOUDINARY_PRIVATE_DELIVERY_NOT_CONFIGURED',
      'Private file delivery is not configured.'
    );
  }
  const { uploadBuffer } = require('../../services/media/cloudinary-upload.service');
  const uploaded = await uploadBuffer(content, {
    folder: process.env.CLOUDINARY_PATIENT_FILE_FOLDER || 'asinu/patient-files',
    resource_type: resourceType,
    type: 'authenticated',
    use_filename: true,
    unique_filename: true,
  });
  const privateUrl = authenticatedAssetUrl(uploaded.public_id, resourceType, 'authenticated', normalizedMimeType);
  if (!privateUrl)
    throw integrationError(
      503,
      'CLOUDINARY_PRIVATE_DELIVERY_NOT_CONFIGURED',
      'Private file delivery is not configured.'
    );
  const result = await pool.query(
    `INSERT INTO doctor_patient_files
      (user_id, name, mime_type, size_bytes, secure_url, public_id, resource_type, delivery_type, source_task_id, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'authenticated',$8,$9)
     RETURNING id, name, mime_type, size_bytes, secure_url, public_id, resource_type, delivery_type, source_task_id, uploaded_by, created_at`,
    [
      appUserId,
      String(file_name).slice(0, 255),
      normalizedMimeType,
      content.length,
      privateUrl,
      uploaded.public_id || null,
      resourceType,
      taskId,
      uploaded_by || null,
    ]
  );
  const file = result.rows[0];
  return {
    id: String(file.id),
    name: file.name,
    mime_type: file.mime_type,
    size_bytes: file.size_bytes,
    url: privateUrl,
    source_task_id: file.source_task_id,
    uploaded_by: file.uploaded_by,
    created_at: file.created_at,
  };
};

module.exports = {
  loadPatientProfile,
  createPatientFile,
  verifyDoctorSignature,
  assertProfileRequest,
};
