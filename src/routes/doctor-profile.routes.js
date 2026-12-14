const express = require('express');
const controller = require('../controllers/doctor-profile.controller');
const { bindController } = require('../middleware/controller-handler.middleware');
const { requireDoctorSignature } = require('../middleware/doctor-signature.middleware');
const { careEvent } = require('../controllers/doctor-care.controller');

const { doctorVoiceAccess } = require('../controllers/doctor-task.controller');

function doctorProfileRoutes(pool) {
  const router = express.Router();
  router.post('/voice-access', requireDoctorSignature, bindController(doctorVoiceAccess, pool));
  router.post('/care/events', bindController(careEvent, pool));
  router.post('/profile', bindController(controller.getDoctorPatientProfile, pool));
  router.post('/patient-files', bindController(controller.createDoctorPatientFile, pool));
  router.post('/lifecycle', bindController(controller.ingestDoctorPatientLifecycle, pool));
  router.post(
    '/messages/query',
    requireDoctorSignature,
    bindController(controller.queryDoctorMessages, pool)
  );
  router.post(
    '/messages/search',
    requireDoctorSignature,
    bindController(controller.searchDoctorMessages, pool)
  );
  router.post(
    '/messages/previews',
    requireDoctorSignature,
    bindController(controller.queryDoctorMessagePreviews, pool)
  );
  router.post(
    '/messages/presence',
    requireDoctorSignature,
    bindController(controller.setDoctorChatPresence, pool)
  );
  router.post(
    '/portal/presence',
    requireDoctorSignature,
    bindController(controller.setDoctorPortalPresence, pool)
  );
  router.post(
    '/messages/send',
    requireDoctorSignature,
    bindController(controller.sendDoctorMessage, pool)
  );
  router.post(
    '/messages/action',
    requireDoctorSignature,
    bindController(controller.doctorMessageAction, pool)
  );
  router.post(
    '/messages/voice',
    requireDoctorSignature,
    bindController(controller.sendDoctorVoice, pool)
  );
  router.post(
    '/ai-assist',
    requireDoctorSignature,
    bindController(controller.createDoctorAiAssist, pool)
  );
  router.post(
    '/ai-context-version',
    requireDoctorSignature,
    bindController(controller.getDoctorAiContextVersion, pool)
  );
  return router;
}

module.exports = doctorProfileRoutes;
