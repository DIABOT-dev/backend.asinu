const {
  doctorMessageQuerySchema,
  doctorMessageSearchSchema,
  doctorMessagePreviewsSchema,
  doctorPresenceSchema,
  doctorPortalPresenceSchema,
  doctorMessageSendSchema,
  doctorMessageActionSchema,
  doctorVoiceSendSchema,
  doctorAiAssistSchema,
} = require('./doctor-task.policy');
const {
  queryDoctorMessages,
  searchDoctorMessages,
  queryDoctorMessagePreviews,
  setDoctorChatPresence,
  setDoctorPortalPresence,
  sendDoctorMessage,
  doctorMessageAction,
  sendDoctorVoice,
} = require('./doctor-messaging.service');
const { createDoctorAiAssist, getDoctorAiContextVersion } = require('./doctor-ai.service');

function validatedDoctorRequest(schema, errorKey, execute) {
  return async (pool, req) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return { ok: false, errorKey, details: parsed.error.issues };
    }
    const data = await execute(pool, req, parsed.data);
    return { ok: true, data };
  };
}

const queryDoctorMessagesRequest = validatedDoctorRequest(
  doctorMessageQuerySchema,
  'error.invalid_message_query',
  queryDoctorMessages
);
const searchDoctorMessagesRequest = validatedDoctorRequest(
  doctorMessageSearchSchema,
  'error.invalid_message_query',
  searchDoctorMessages
);
const queryDoctorMessagePreviewsRequest = validatedDoctorRequest(
  doctorMessagePreviewsSchema,
  'error.invalid_message_query',
  queryDoctorMessagePreviews
);
const setDoctorChatPresenceRequest = validatedDoctorRequest(
  doctorPresenceSchema,
  'error.invalid_doctor_action',
  setDoctorChatPresence
);
const setDoctorPortalPresenceRequest = validatedDoctorRequest(
  doctorPortalPresenceSchema,
  'error.invalid_doctor_action',
  setDoctorPortalPresence
);
const sendDoctorMessageRequest = validatedDoctorRequest(
  doctorMessageSendSchema,
  'error.invalid_doctor_message',
  sendDoctorMessage
);
const doctorMessageActionRequest = validatedDoctorRequest(
  doctorMessageActionSchema,
  'error.invalid_doctor_action',
  doctorMessageAction
);
const sendDoctorVoiceRequest = validatedDoctorRequest(
  doctorVoiceSendSchema,
  'error.invalid_voice_message',
  sendDoctorVoice
);
const createDoctorAiAssistRequest = validatedDoctorRequest(
  doctorAiAssistSchema,
  'error.invalid_ai_request',
  (pool, _req, input) => createDoctorAiAssist(pool, input)
);
const getDoctorAiContextVersionRequest = validatedDoctorRequest(
  doctorAiAssistSchema,
  'error.invalid_ai_context',
  (pool, _req, input) => getDoctorAiContextVersion(pool, input)
);

module.exports = {
  queryDoctorMessagesRequest,
  searchDoctorMessagesRequest,
  queryDoctorMessagePreviewsRequest,
  setDoctorChatPresenceRequest,
  setDoctorPortalPresenceRequest,
  sendDoctorMessageRequest,
  doctorMessageActionRequest,
  sendDoctorVoiceRequest,
  createDoctorAiAssistRequest,
  getDoctorAiContextVersionRequest,
};
