const express = require('express');
const { requireAuth } = require('../middleware/auth.middleware');
const { bindController } = require('../middleware/controller-handler.middleware');
const {
  patientCare,
  patientCredits,
  reconsultationContext,
  cancelPatientTask,
} = require('../controllers/doctor-care.controller');
const {
  doctorAttachmentUpload,
  audioUpload,
  handleUpload,
  verifyDoctorAttachment,
  verifyAudioMagicBytes,
} = require('../middleware/upload.middleware');
const {
  requestDoctorTask,
  screenDoctorConsultation,
  previewCheckinAttachment,
  submitDoctorRating,
  requestDoctorPrivacy,
  listDoctorDirectory,
  listDoctorDirectorySpecialties,
  listSpecialistProfiles,
  listDoctorReviews,
  listDoctorClinics,
  listDoctorTasks,
  getConsultationPayment,
  retryDoctorConsultation,
  listDoctorMessages,
  closeConsultationFollowUp,
  requestConsultationCall,
  patientVoiceAccess,
  createDoctorMessage,
  createDoctorAttachment,
  createDoctorVoice,
  createDoctorMessageAction,
  getDoctorPrivacyReceipts,
} = require('../controllers/doctor-task.controller');

function doctorTaskRoutes(pool) {
  const router = express.Router();
  router.get('/care', requireAuth, bindController(patientCare, pool));
  router.post('/care', requireAuth, bindController(patientCare, pool));
  router.get(
    '/tasks/:taskId/reconsultation',
    requireAuth,
    bindController(reconsultationContext, pool)
  );
  router.post('/tasks/:taskId/cancel', requireAuth, bindController(cancelPatientTask, pool));
  router.get('/credits', requireAuth, bindController(patientCredits, pool));
  router.post('/checkin-preview', requireAuth, bindController(previewCheckinAttachment, pool));
  router.post('/screening', requireAuth, bindController(screenDoctorConsultation, pool));
  router.post('/tasks', requireAuth, bindController(requestDoctorTask, pool));
  router.get('/tasks', requireAuth, bindController(listDoctorTasks, pool));
  router.get('/tasks/:taskId/payment', requireAuth, bindController(getConsultationPayment, pool));
  router.post('/tasks/:taskId/retry', requireAuth, bindController(retryDoctorConsultation, pool));
  router.get('/tasks/:taskId/messages', requireAuth, bindController(listDoctorMessages, pool));
  router.post('/tasks/:taskId/follow-up/close', requireAuth, bindController(closeConsultationFollowUp, pool));
  router.post('/tasks/:taskId/voice-access', requireAuth, bindController(patientVoiceAccess, pool));
  router.post('/tasks/:taskId/call-requests', requireAuth, bindController(requestConsultationCall, pool));
  router.post('/tasks/:taskId/messages', requireAuth, bindController(createDoctorMessage, pool));
  router.post(
    '/tasks/:taskId/messages/action',
    requireAuth,
    bindController(createDoctorMessageAction, pool)
  );
  router.post(
    '/tasks/:taskId/attachments',
    requireAuth,
    handleUpload(doctorAttachmentUpload.single('file')),
    verifyDoctorAttachment,
    bindController(createDoctorAttachment, pool)
  );
  router.post(
    '/tasks/:taskId/voice',
    requireAuth,
    handleUpload(audioUpload.single('file')),
    verifyAudioMagicBytes,
    bindController(createDoctorVoice, pool)
  );
  router.post('/tasks/:taskId/rating', requireAuth, bindController(submitDoctorRating, pool));
  router.post('/privacy', requireAuth, bindController(requestDoctorPrivacy, pool));
  router.get('/privacy', requireAuth, bindController(getDoctorPrivacyReceipts, pool));
  router.get('/specialists', requireAuth, bindController(listSpecialistProfiles, pool));
  router.post('/specialists', requireAuth, bindController(listDoctorDirectory, pool));
  router.get(
    '/specialty-options',
    requireAuth,
    bindController(listDoctorDirectorySpecialties, pool)
  );
  router.get(
    '/specialists/:doctorId/reviews',
    requireAuth,
    bindController(listDoctorReviews, pool)
  );
  router.post('/clinics', requireAuth, bindController(listDoctorClinics, pool));
  return router;
}

module.exports = doctorTaskRoutes;
