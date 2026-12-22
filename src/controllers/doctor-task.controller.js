const { t, getLang } = require('../i18n');
const logger = require('../lib/logger');
const { z } = require('zod');
const {
  doctorTaskRequestSchema,
  usesAutomaticConsultationRouting,
  patientTaskHistoryFiltersSchema,
  checkinReferenceSchema,
  patientRatingRequestSchema,
  privacyRequestSchema,
  doctorRecommendationRequestSchema,
  doctorDirectoryRequestSchema,
  doctorReviewsRequestSchema,
  patientMessageRequestSchema,
  messageActionSchema,
} = require('../services/integrations/doctor-task.policy');
const {
  submitPatientRating,
  submitPrivacyRequest,
  requestDoctorRecommendations,
  requestDoctorDirectory,
  requestDoctorDirectorySpecialties,
  requestDoctorReviews,
  requestDoctorTaskStatus,
  requestDoctorSpecialties,
  requestDoctorClinics,
  listPrivacyReceipts,
  assertTenantAllowed,
  deliverDoctorRequest,
  flushDoctorTaskOutbox,
  configuredTenantIds,
} = require('../services/integrations/doctor-task.service');
const {
  listMessages,
  loadOwnedTask,
  listPatientTasks,
  messageAction,
} = require('../services/integrations/doctor-messaging.service');
const {
  requestDoctorTask: createDoctorTask,
  retryPaidConsultation,
  loadPatientProjection,
} = require('../services/integrations/doctor-task-request.service');
const { screeningRequestSchema, evaluateConsultationScreening, presentConsultationScreening } = require('../services/integrations/doctor-screening.service');
const { readConsultationPayment } = require('../services/payment/consultation-sepay.service');
const {
  listPatientConversation,
  sendPatientConversationMessage,
  sendPatientConversationAttachment,
  sendPatientConversationVoice,
} = require('../services/integrations/doctor-patient-conversation.service');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validOptionalReply = (value) =>
  value === undefined || (typeof value === 'string' && UUID_PATTERN.test(value));

const screenDoctorConsultation = async (pool, req, res) => {
  const parsed = screeningRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  const patient = await loadPatientProjection(pool, req.user.id);
  if (!patient) return res.status(404).json({ ok: false, error: t('error.patient_not_found', getLang(req)) });
  const result = evaluateConsultationScreening(parsed.data, patient);
  return res.json({ ok: true, data: presentConsultationScreening(result, parsed.data.locale) });
};

const previewCheckinAttachment = async (pool, req, res) => {
  const parsed = checkinReferenceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  const { readCompletedCheckin } = require('../services/integrations/doctor-checkin-attachment.service');
  const outcome = await readCompletedCheckin(pool, req.user.id, parsed.data);
  if (!outcome.attachment) return checkinAttachmentError(outcome.kind, req, res);
  // Older app versions still render this array in the review screen.
  return res.json({ ok: true, data: { ...outcome.attachment, symptoms: [] } });
};

function checkinAttachmentError(code, req, res) {
  return res.status(409).json({ ok: false, code,
    error: t('doctor.checkin.unavailable', getLang(req)) });
}

const requestDoctorTask = async (pool, req, res) => {
  const parsed = doctorTaskRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('error.invalid_data', getLang(req)),
      details: parsed.error.issues,
    });
  }

  const outcome = await createDoctorTask(pool, req.user.id, parsed.data);
  if (outcome.kind === 'PATIENT_NOT_FOUND') {
    return res.status(404).json({
      ok: false,
      error: t('error.patient_not_found', getLang(req)),
      code: 'PATIENT_NOT_FOUND',
    });
  }
  if (outcome.kind === 'CONSULTATION_SCREENING_REQUIRED') {
    return res.status(422).json({
      ok: false, error: t('doctor.screening.required', getLang(req)),
      code: outcome.kind, data: outcome.screening,
    });
  }
  if (outcome.kind === 'PAYMENT_REQUIRED' || outcome.kind === 'PREPAY_OFFER') {
    res.set('Cache-Control', 'no-store');
    return res.status(202).json({ ok: true, data: {
      ...(outcome.kind === 'PAYMENT_REQUIRED' ? { payment: outcome.payment } : { prepay_offer: outcome.prepay_offer }),
      ...(outcome.tenant_id ? { tenant_id: outcome.tenant_id } : {}),
    } });
  }
  if (parsed.data.checkin && outcome.kind !== 'CREATED') return checkinAttachmentError(outcome.kind, req, res);
  if (usesAutomaticConsultationRouting(parsed.data) && outcome.result?.event_id) {
    // Claim just this committed request. The scheduled outbox worker can retry it if Doctor is unavailable.
    void flushDoctorTaskOutbox(pool, 1, outcome.result.event_id).catch((error) => {
      logger.warn('doctor_consultation_dispatch_deferred', { event_id: outcome.result.event_id, code: error.code });
    });
  }
  return res.status(202).json({ ok: true, data: outcome.result });
};

const submitDoctorRating = async (pool, req, res) => {
  const parsed = patientRatingRequestSchema.safeParse(req.body);
  const taskId = String(req.params.taskId || '').trim();
  if (!parsed.success || !taskId || taskId.length > 160) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.invalid_rating_request', getLang(req)),
      code: 'INVALID_PATIENT_RATING_REQUEST',
      details: parsed.success ? undefined : parsed.error.issues,
    });
  }
  const result = await submitPatientRating(pool, {
    userId: req.user.id,
    taskId,
    input: parsed.data,
  });
  return res.status(200).json({ ok: true, data: result });
};

const requestDoctorPrivacy = async (pool, req, res) => {
  const parsed = privacyRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.invalid_privacy_request', getLang(req)),
      code: 'INVALID_PRIVACY_REQUEST',
      details: parsed.error.issues,
    });
  }
  const result = await submitPrivacyRequest(pool, { userId: req.user.id, input: parsed.data });
  return res.status(200).json({ ok: true, data: result });
};

const getDoctorPrivacyReceipts = async (pool, req, res) => {
  const tenantId = req.query.tenant_id;
  if (
    tenantId !== undefined &&
    (typeof tenantId !== 'string' || !tenantId.trim() || tenantId.length > 120)
  ) {
    return res
      .status(400)
      .json({
        ok: false,
        error: t('doctor.tenant_required', getLang(req)),
        code: 'TENANT_REQUIRED',
      });
  }
  return res.json({
    ok: true,
    data: await listPrivacyReceipts(pool, req.user.id, tenantId?.trim()),
  });
};

const recommendDoctor = async (_pool, req, res) => {
  const parsed = doctorRecommendationRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.invalid_recommendation_request', getLang(req)),
      code: 'INVALID_DOCTOR_RECOMMENDATION_REQUEST',
      details: parsed.error.issues,
    });
  }
  const result = await requestDoctorRecommendations({ input: parsed.data });
  return res.status(200).json({ ok: true, data: result });
};

const listDoctorDirectory = async (_pool, req, res) => {
  const parsed = doctorDirectoryRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.invalid_recommendation_request', getLang(req)),
      code: 'INVALID_DOCTOR_DIRECTORY_REQUEST',
      details: parsed.error.issues,
    });
  }
  const result = await requestDoctorDirectory({ input: parsed.data });
  return res.status(200).json({ ok: true, data: result });
};

const listDoctorDirectorySpecialties = async (_pool, _req, res) =>
  res.json({ ok: true, data: await requestDoctorDirectorySpecialties() });

const listSpecialistProfiles = async (_pool, req, res) => {
  const parsed = z.object({
    limit: z.coerce.number().int().min(1).max(50).default(24),
    offset: z.coerce.number().int().min(0).default(0),
    search: z.string().trim().max(120).optional(),
    specialty: z.string().trim().min(1).max(120).optional(),
  }).strict().safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  const { data } = await deliverDoctorRequest('specialist-directory', { tenant_ids: configuredTenantIds(), ...parsed.data });
  return res.set('Cache-Control', 'private, no-store').json({ ok: true, data });
};

const listDoctorReviews = async (_pool, req, res) => {
  const parsed = doctorReviewsRequestSchema.safeParse({
    doctor_id: String(req.params.doctorId || '').trim(),
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('error.invalid_data', getLang(req)),
      code: 'INVALID_DOCTOR_REVIEWS_REQUEST',
      details: parsed.error.issues,
    });
  }
  return res.json({ ok: true, data: await requestDoctorReviews({ input: parsed.data }) });
};

const listDoctorSpecialties = async (_pool, req, res) => {
  const tenantId = String(req.body?.tenant_id || '').trim();
  if (!tenantId || tenantId.length > 120) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.tenant_required', getLang(req)),
      code: 'TENANT_REQUIRED',
    });
  }
  return res.json({ ok: true, data: await requestDoctorSpecialties({ tenantId }) });
};

const listDoctorClinics = async (_pool, _req, res) =>
  res.json({ ok: true, data: await requestDoctorClinics() });

const listDoctorTasks = async (pool, req, res) => {
  const tenantId = typeof req.query.tenant_id === 'string' ? req.query.tenant_id.trim() : '';
  if (!tenantId || tenantId.length > 120) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.tenant_required', getLang(req)),
      code: 'TENANT_REQUIRED',
    });
  }
  const filters = patientTaskHistoryFiltersSchema.safeParse(req.query);
  if (!filters.success) {
    return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  }
  return res.json({ ok: true, data: await listPatientTasks(pool, req.user.id, tenantId, filters.data) });
};

const getConsultationPayment = async (pool, req, res) => {
  const taskId = req.params.taskId?.trim();
  const tenantId = typeof req.query.tenant_id === 'string' ? req.query.tenant_id.trim() : '';
  res.set('Cache-Control', 'no-store');
  if (!taskId || taskId.length > 160 || !tenantId || tenantId.length > 120) {
    return res.status(400).json({ ok: false, error: t('doctor.task_tenant_required', getLang(req)) });
  }
  const payment = await readConsultationPayment(pool, req.user.id, tenantId, taskId);
  if (!payment) return res.status(404).json({ ok: false, error: t('error.payment_not_found', getLang(req)) });
  return res.json({ ok: true, data: payment });
};

const retryDoctorConsultation = async (pool, req, res) => {
  const taskId = req.params.taskId?.trim();
  const tenantId = typeof req.body?.tenant_id === 'string' ? req.body.tenant_id.trim() : '';
  res.set('Cache-Control', 'private, no-store');
  if (!taskId || taskId.length > 160 || !tenantId || tenantId.length > 120)
    return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });

  const outcome = await retryPaidConsultation(pool, req.user.id, tenantId, taskId);
  if (outcome.kind === 'UNPAID') return res.json({ ok: true, data: { unpaid: true } });
  if (outcome.kind !== 'RETRIED') {
    const missing = outcome.kind === 'DOCTOR_TASK_NOT_FOUND';
    return res.status(missing ? 404 : 409).json({
      ok: false,
      code: outcome.kind,
      error: t(missing ? 'error.resource_not_found' : 'doctor.consultation_retry_unavailable', getLang(req)),
    });
  }
  const { event_id: eventId, ...data } = outcome.data;
  if (eventId) {
    void flushDoctorTaskOutbox(pool, 1, eventId).catch((error) => {
      logger.warn('doctor_consultation_dispatch_deferred', { event_id: eventId, code: error.code });
    });
  }
  return res.status(202).json({ ok: true, data });
};

const listDoctorMessages = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const tenantId = String(req.query.tenant_id || '').trim();
  if (!taskId || taskId.length > 160 || !tenantId || tenantId.length > 120) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.task_tenant_required', getLang(req)),
      code: 'TASK_TENANT_REQUIRED',
    });
  }
  const data = await (req.query.view === 'messages'
    ? listMessages(pool, tenantId, taskId, req.user.id)
    : listPatientConversation(pool, tenantId, taskId, req.user.id));
  return res.json({ ok: true, data });
};

const closeConsultationFollowUp = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const parsed = z.object({ tenant_id: z.string().trim().min(1).max(120) }).strict().safeParse(req.body);
  if (!taskId || taskId.length > 160 || !parsed.success) {
    return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  }
  const { tenant_id } = parsed.data;
  const app_user_id = String(req.user.id);
  assertTenantAllowed(tenant_id);
  await loadOwnedTask(pool, tenant_id, taskId, app_user_id);
  const { data } = await deliverDoctorRequest('follow-up/close', { tenant_id, task_id: taskId, app_user_id });
  return res.set('Cache-Control', 'private, no-store').json({ ok: true, data });
};

const { issueVoiceAccess } = require('../services/integrations/doctor-voice-access.service');
const patientVoiceAccessSchema = z.object({
  tenant_id: z.string().trim().min(1).max(120),
  room_id: z.string().uuid(),
}).strict();
const doctorVoiceAccessSchema = z.object({
  operation: z.enum(['mint_doctor_consultation_audio', 'mint_doctor_consultation_video']),
  room_id: z.string().uuid(),
}).strict();

const currentCallRoom = async (tenantId, taskId, userId, roomId) => {
  const status = await requestDoctorTaskStatus({ input: { tenant_id: tenantId, task_id: taskId, app_user_id: userId } });
  return status?.call_available === true && status.video_room?.provider === 'livekit' && status.video_room.id === roomId
    ? status.video_room : null;
};

const patientVoiceAccess = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const parsed = patientVoiceAccessSchema.safeParse(req.body);
  if (!parsed.success || !taskId || taskId.length > 160)
    return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  const { tenant_id, room_id } = parsed.data;
  const app_user_id = String(req.user.id);
  assertTenantAllowed(tenant_id);
  await loadOwnedTask(pool, tenant_id, taskId, app_user_id);
  const room = await currentCallRoom(tenant_id, taskId, app_user_id, room_id);
  if (!room)
    return res.status(409).json({ ok: false, code: 'CONSULTATION_CALL_UNAVAILABLE' });
  return res.set('Cache-Control', 'no-store').json({ ok: true, data: await issueVoiceAccess(room_id, 'patient', room.mode === 'video' ? 'video' : 'voice') });
};

const doctorVoiceAccess = async (_pool, req, res) => {
  const parsed = doctorVoiceAccessSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  return res.set('Cache-Control', 'no-store').json({ ok: true, data: await issueVoiceAccess(parsed.data.room_id, 'doctor', parsed.data.operation === 'mint_doctor_consultation_video' ? 'video' : 'voice') });
};

const callRequestFields = {
  tenant_id: z.string().trim().min(1).max(120),
  request_id: z.string().uuid(),
};
const callRequestSchema = z.discriminatedUnion('action', [
  patientVoiceAccessSchema.extend({ action: z.literal('end-room') }),
  patientVoiceAccessSchema.extend({ action: z.literal('room-status') }),
  z.object({ ...callRequestFields, action: z.literal('request'), mode: z.enum(['voice', 'video']), direct_video: z.boolean().optional() }).strict(),
  z.object({ ...callRequestFields, action: z.literal('status') }).strict(),
  z.object({ ...callRequestFields, action: z.literal('cancel') }).strict(),
]);

const requestConsultationCall = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const parsed = callRequestSchema.safeParse(req.body);
  if (!taskId || taskId.length > 160 || !parsed.success) {
    return res.status(400).json({ ok: false, error: t('error.invalid_data', getLang(req)) });
  }
  const userId = String(req.user.id);
  assertTenantAllowed(parsed.data.tenant_id);
  await loadOwnedTask(pool, parsed.data.tenant_id, taskId, userId);
  if (parsed.data.action === 'room-status') {
    const active = await currentCallRoom(parsed.data.tenant_id, taskId, userId, parsed.data.room_id);
    return res.set('Cache-Control', 'no-store').json({ ok: true, data: { active: Boolean(active) } });
  }
  const { data } = await deliverDoctorRequest('call-requests', {
    ...parsed.data, task_id: taskId, app_user_id: userId,
  });
  return res.set('Cache-Control', 'no-store').json({ ok: true, data });
};

const sendTaskReadinessError = (error, req, res) => {
  if (error?.code !== 'DOCTOR_TASK_NOT_READY') return false;
  res.status(409).json({
    ok: false,
    error: t('doctor.task_not_ready', getLang(req)),
    code: error.code,
    retryable: true,
  });
  return true;
};

const createDoctorMessage = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const parsed = patientMessageRequestSchema.safeParse(req.body);
  if (!taskId || taskId.length > 160 || !parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.message_invalid', getLang(req)),
      code: 'INVALID_DOCTOR_MESSAGE',
      details: parsed.success ? undefined : parsed.error.issues,
    });
  }
  let data;
  try {
    data = await sendPatientConversationMessage(pool, {
      userId: req.user.id,
      taskId,
      input: parsed.data,
    });
  } catch (error) {
    if (sendTaskReadinessError(error, req, res)) return;
    throw error;
  }
  return res.status(data.duplicate ? 200 : 201).json({ ok: true, data });
};

const createDoctorAttachment = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const tenantId = String(req.query.tenant_id || req.body?.tenant_id || '').trim();
  const clientMessageId = String(req.headers['x-client-message-id'] || '').trim();
  const replyToMessageId = req.body?.reply_to_message_id;
  if (
    !taskId ||
    taskId.length > 160 ||
    !tenantId ||
    tenantId.length > 120 ||
    !req.file ||
    !UUID_PATTERN.test(clientMessageId) ||
    !validOptionalReply(replyToMessageId)
  ) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.attachment_required', getLang(req)),
      code: 'DOCTOR_ATTACHMENT_REQUIRED',
    });
  }
  let data;
  try {
    data = await sendPatientConversationAttachment(pool, {
      userId: req.user.id,
      taskId,
      tenantId,
      clientMessageId,
      replyToMessageId,
      file: req.file,
    });
  } catch (error) {
    if (sendTaskReadinessError(error, req, res)) return;
    throw error;
  }
  return res.status(data.duplicate ? 200 : 201).json({ ok: true, data });
};

const createDoctorVoice = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const tenantId = String(req.body?.tenant_id || req.query.tenant_id || '').trim();
  const clientMessageId = String(req.headers['x-client-message-id'] || '').trim();
  const durationMs = Number(req.body?.duration_ms || 0);
  const replyToMessageId = req.body?.reply_to_message_id;
  if (
    !taskId ||
    taskId.length > 160 ||
    !tenantId ||
    tenantId.length > 120 ||
    !req.file ||
    !UUID_PATTERN.test(clientMessageId) ||
    !validOptionalReply(replyToMessageId) ||
    !Number.isInteger(durationMs) ||
    durationMs < 0 ||
    durationMs > 10 * 60 * 1000
  ) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.voice_required', getLang(req)),
      code: 'DOCTOR_VOICE_REQUIRED',
    });
  }
  let data;
  try {
    data = await sendPatientConversationVoice(pool, {
      userId: req.user.id,
      taskId,
      tenantId,
      clientMessageId,
      replyToMessageId,
      file: req.file,
      durationMs,
    });
  } catch (error) {
    if (sendTaskReadinessError(error, req, res)) return;
    throw error;
  }
  return res.status(data.duplicate ? 200 : 201).json({ ok: true, data });
};

const createDoctorMessageAction = async (pool, req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const tenantId = String(req.body?.tenant_id || req.query.tenant_id || '').trim();
  if (!taskId || taskId.length > 160 || !tenantId || tenantId.length > 120) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.task_required', getLang(req)),
      code: 'TASK_REQUIRED',
    });
  }
  const parsed = messageActionSchema.safeParse({ ...req.body, tenant_id: tenantId });
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: t('doctor.action_invalid', getLang(req)),
      code: 'INVALID_MESSAGE_ACTION',
      details: parsed.error.issues,
    });
  }
  const data = await messageAction(pool, {
    tenantId,
    taskId,
    userId: req.user.id,
    actorType: 'patient',
    actorRef: String(req.user.id),
    action: parsed.data.action,
    messageId: parsed.data.message_id,
    messageIds: parsed.data.message_ids,
    content: parsed.data.content,
    isTyping: parsed.data.is_typing,
    reaction: parsed.data.reaction,
  });
  return res.json({ ok: true, data });
};

module.exports = {
  doctorVoiceAccess,
  patientVoiceAccess,
  screenDoctorConsultation,
  previewCheckinAttachment,
  requestDoctorTask,
  submitDoctorRating,
  requestDoctorPrivacy,
  recommendDoctor,
  listDoctorDirectory,
  listDoctorDirectorySpecialties,
  listSpecialistProfiles,
  listDoctorReviews,
  listDoctorSpecialties,
  listDoctorClinics,
  listDoctorTasks,
  getConsultationPayment,
  retryDoctorConsultation,
  listDoctorMessages,
  closeConsultationFollowUp,
  requestConsultationCall,
  createDoctorMessage,
  createDoctorAttachment,
  createDoctorVoice,
  createDoctorMessageAction,
  getDoctorPrivacyReceipts,
};
