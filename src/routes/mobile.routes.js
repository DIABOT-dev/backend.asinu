const { bindController } = require('../middleware/controller-handler.middleware');
const { getGuidance, updateGuidance, replayGuidance } = require('../controllers/guidance.controller');
const express = require('express');
const { requireAuth } = require('../middleware/auth.middleware');
const { requireAiConsent } = require('../middleware/ai-consent.middleware');
const aiConsentController = require('../controllers/ai-consent.controller');
const { chatbotGate } = require('../middleware/chatbot.gate.middleware');
const appAssistant = require('../controllers/app-assistant.controller');
const rateLimit = require('express-rate-limit');
const {
  audioUpload,
  imageUpload,
  handleUpload,
  verifyAudioMagicBytes,
  verifyImageMagicBytes,
} = require('../middleware/upload.middleware');
const { logoutHandler } = require('../controllers/auth.controller');
const {
  createMobileLog,
  getRecentLogs,
  getTodayLogs,
} = require('../controllers/mobile.controller');
const {
  postChat,
  getChatHistoryHandler,
  transcribeAudio,
  postChatFeedback,
  getChatNotes,
  deleteChatNote,
  getChatFeedbacks,
  getChatNotedIds,
} = require('../controllers/chat.controller');
const {
  getMissionsHandler,
} = require('../controllers/missions.controller');
const {
  onboardingProfileV2,
  onboardingCompleteV2,
} = require('../controllers/onboarding.controller');
const {
  getProfile,
  getBasicProfile,
  updateProfile,
  updateNationalIdentifier,
  uploadAvatarHandler,
  deleteAccount,
  updatePushToken,
  clearPushToken,
  featureFlagsHandler,
  mobileAppearanceHandler,
  changePassword,
} = require('../controllers/profile.controller');
const { getTreeSummary, getTreeHistory } = require('../controllers/tree.controller');
const {
  startCheckinHandler,
  cancelCheckinHandler,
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
} = require('../controllers/checkin.controller');
const {
  getCaregiverLogs,
  getCaregiverCheckins,
  getMemberHealthSummary,
} = require('../controllers/careCircle.controller');
const { testNotificationHandler } = require('../controllers/notification.controller');
const { trackScreenViewHandler } = require('../controllers/engagement.controller');
const {
  getScriptHandler,
  startScriptHandler,
  answerScriptHandler,
  getSessionHandler,
  createClustersHandler,
} = require('../controllers/script-checkin.controller');

function mobileRoutes(pool) {
  const router = express.Router();

  const assistantLimit = rateLimit({ windowMs: 5 * 60 * 1000, max: 15,
    keyGenerator: req => `app-assistant:${req.user.id}`, standardHeaders: true, legacyHeaders: false,
    message: { ok: false, code: 'APP_ASSISTANT_RATE_LIMITED' } });
  const assistantApplyLimit = rateLimit({ windowMs: 5 * 60 * 1000, max: 30,
    keyGenerator: req => `app-assistant-apply:${req.user.id}`, standardHeaders: true, legacyHeaders: false,
    message: { ok: false, code: 'APP_ASSISTANT_RATE_LIMITED' } });
  const assistantConsent = (req, res, next) => appAssistant.consent(pool, req, res, next);
  router.post('/assistant/plan', requireAuth, assistantConsent, assistantLimit,
    bindController(appAssistant.plan, pool));
  router.post('/assistant/read-cache', requireAuth, assistantConsent, assistantLimit,
    bindController(appAssistant.replayReadCache, pool));
  router.post('/assistant/medication/apply', requireAuth, assistantConsent, assistantApplyLimit,
    bindController(appAssistant.applyMedication, pool));
  router.post('/assistant/profile/apply', requireAuth, assistantConsent, assistantApplyLimit,
    bindController(appAssistant.applyProfile, pool));
  router.post('/assistant/tool/apply', requireAuth, assistantConsent, assistantApplyLimit,
    bindController(appAssistant.applyTool, pool));
  router.post('/assistant/transcribe', requireAuth, assistantConsent, assistantLimit,
    handleUpload(audioUpload.single('audio')), verifyAudioMagicBytes, bindController(transcribeAudio, pool));

  // Logs
  router.post('/logs', requireAuth, bindController(createMobileLog, pool));
  router.get('/logs', requireAuth, bindController(getRecentLogs, pool));
  router.get('/logs/today', requireAuth, bindController(getTodayLogs, pool));

  // Caregiver view patient logs (requires can_view_logs permission)
  router.get('/caregiver/logs/:patientId', requireAuth, bindController(getCaregiverLogs, pool));
  router.get(
    '/caregiver/checkins/:patientId',
    requireAuth,
    bindController(getCaregiverCheckins, pool)
  );

  // Dictating a check-in is independent of opening a chatbot conversation.
  // Keep the same authenticated, consented upload validation and usage accounting.
  router.post(
    '/checkin/transcribe',
    requireAuth,
    requireAiConsent(pool),
    handleUpload(audioUpload.single('audio')),
    verifyAudioMagicBytes,
    bindController(transcribeAudio, pool)
  );

  // Chat — retains its operational chatbot kill switch.
  router.post(
    '/chat/transcribe',
    requireAuth,
    requireAiConsent(pool),
    chatbotGate(pool),
    handleUpload(audioUpload.single('audio')),
    verifyAudioMagicBytes,
    bindController(transcribeAudio, pool)
  );

  router.get('/ai-consent', requireAuth, bindController(aiConsentController.getAiConsent, pool));
  router.put('/ai-consent', requireAuth, bindController(aiConsentController.grantAiConsent, pool));
  router.delete('/ai-consent', requireAuth, bindController(aiConsentController.revokeAiConsent, pool));
  router.post('/chat', requireAuth, requireAiConsent(pool), chatbotGate(pool), bindController(postChat, pool));
  router.get('/chat/history', requireAuth, bindController(getChatHistoryHandler, pool));

  // Chat feedback (like / dislike / note)
  router.post('/chat/feedback', requireAuth, bindController(postChatFeedback, pool));
  router.get('/chat/notes', requireAuth, bindController(getChatNotes, pool));
  router.get('/chat/feedbacks', requireAuth, bindController(getChatFeedbacks, pool));
  router.get('/chat/noted-ids', requireAuth, bindController(getChatNotedIds, pool));
  router.delete('/chat/notes/:id', requireAuth, bindController(deleteChatNote, pool));

  // Missions
  router.get('/missions', requireAuth, bindController(getMissionsHandler, pool));

  // Onboarding — V2 fixed 5-page wizard
  router.get('/onboarding/profile-v2', requireAuth, bindController(onboardingProfileV2, pool));
  router.post('/onboarding/complete-v2', requireAuth, bindController(onboardingCompleteV2, pool));

  // Profile
  router.get('/guidance', requireAuth, bindController(getGuidance, pool));
  router.put('/guidance', requireAuth, bindController(updateGuidance, pool));
  router.post('/guidance/replay', requireAuth, bindController(replayGuidance, pool));
  router.get('/profile/basic', requireAuth, bindController(getBasicProfile, pool));
  router.get('/profile', requireAuth, bindController(getProfile, pool));
  router.put('/profile', requireAuth, bindController(updateProfile, pool));
  router.put('/profile/national-identifier', requireAuth, bindController(updateNationalIdentifier, pool));
  router.post(
    '/profile/avatar',
    requireAuth,
    handleUpload(imageUpload.single('avatar')),
    verifyImageMagicBytes,
    bindController(uploadAvatarHandler, pool)
  );
  router.delete('/profile', requireAuth, bindController(deleteAccount, pool));
  router.post('/auth/change-password', requireAuth, bindController(changePassword, pool));
  router.post('/profile/push-token', requireAuth, bindController(updatePushToken, pool));
  router.delete('/profile/push-token', requireAuth, bindController(clearPushToken, pool));

  // Health Check-in
  router.get('/checkin/today', requireAuth, bindController(todayCheckinHandler, pool));
  router.post('/checkin/start', requireAuth, bindController(startCheckinHandler, pool));
  router.post('/checkin/cancel', requireAuth, bindController(cancelCheckinHandler, pool));
  router.post('/checkin/followup', requireAuth, bindController(followUpHandler, pool));
  router.post('/checkin/triage', requireAuth, bindController(triageHandler, pool));
  router.post('/checkin/emergency', requireAuth, bindController(emergencyHandler, pool));
  router.get('/checkin/pending-alerts', requireAuth, bindController(pendingAlertsHandler, pool));
  router.post('/checkin/confirm-alert', requireAuth, bindController(confirmAlertHandler, pool));
  router.get('/checkin/report', requireAuth, bindController(healthReportHandler, pool));
  if (['development', 'test'].includes(process.env.NODE_ENV)) {
    router.post('/checkin/reset-today', requireAuth, bindController(resetTodayHandler, pool));
  }
  // DEV-ONLY — blocked in production
  if (process.env.NODE_ENV !== 'production') {
    router.post(
      '/checkin/simulate-time',
      requireAuth,
      bindController(simulateTimePassHandler, pool)
    );
    router.post('/test-notification', requireAuth, bindController(testNotificationHandler, pool));
  }

  // Script-driven Check-in (new system — 0 AI calls per check-in)
  router.get('/checkin/script', requireAuth, bindController(getScriptHandler, pool));
  router.post('/checkin/script/start', requireAuth, bindController(startScriptHandler, pool));
  router.post('/checkin/script/answer', requireAuth, bindController(answerScriptHandler, pool));
  router.get('/checkin/script/session', requireAuth, bindController(getSessionHandler, pool));
  router.post('/checkin/script/clusters', requireAuth, bindController(createClustersHandler, pool));

  // Health Score
  router.get('/health-score', requireAuth, bindController(healthScoreHandler, pool));

  // Engagement patterns
  router.post('/engagement/screen-view', requireAuth, bindController(trackScreenViewHandler, pool));

  // Care Circle Dashboard — caregiver views member's health summary
  router.get(
    '/care-circle/member/:memberId/health-summary',
    requireAuth,
    bindController(getMemberHealthSummary, pool)
  );

  // Tree (Health Score)
  router.get('/tree', requireAuth, bindController(getTreeSummary, pool));
  router.get('/tree/history', requireAuth, bindController(getTreeHistory, pool));

  // The startup screen can read the global appearance before restoring a session.
  router.get('/appearance', mobileAppearanceHandler);
  router.get('/flags', requireAuth, bindController(featureFlagsHandler, pool));

  // Auth shortcuts
  router.post('/auth/logout', requireAuth, bindController(logoutHandler, pool));

  return router;
}

module.exports = mobileRoutes;
