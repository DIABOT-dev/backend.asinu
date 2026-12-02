'use strict';

const { TokenVerifier } = require('livekit-server-sdk');
const { issueVoiceAccess } = require('../../src/services/integrations/doctor-voice-access.service');
const { patientVoiceAccess, doctorVoiceAccess } = require('../../src/controllers/doctor-task.controller');
const { requestDoctorTaskStatus } = require('../../src/services/integrations/doctor-task.service');
const { loadOwnedTask } = require('../../src/services/integrations/doctor-messaging.service');
jest.mock('../../src/services/integrations/doctor-task.service', () => ({
  assertTenantAllowed: jest.fn(), requestDoctorTaskStatus: jest.fn(),
}));
jest.mock('../../src/services/integrations/doctor-messaging.service', () => ({ loadOwnedTask: jest.fn() }));

const roomId = '01b16762-363c-4e1a-9ef7-7a289cf435bf';
const res = () => ({ set: jest.fn().mockReturnThis(), status: jest.fn().mockReturnThis(), json: jest.fn() });
const req = { user: { id: 12 }, params: { taskId: 'source-task' }, body: { tenant_id: 'clinic', room_id: roomId } };
const key = 'test-local', secret = 'test-only-voice-grants-32-characters';
beforeAll(() => {
  Object.assign(process.env, { LIVEKIT_URL: 'wss://example.invalid', LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret });
});

test.each(['patient', 'doctor'])('grants %s microphone access only in the current two-person room', async role => {
  const { token } = await issueVoiceAccess(roomId, role);
  const claims = await new TokenVerifier(key, secret).verify(token);
  expect(claims.sub).toBe(role);
  expect(claims.video).toEqual({ roomJoin: true, room: 'asinu-voice-' + roomId, canPublish: true,
    canPublishSources: ['microphone'], canSubscribe: true, canPublishData: false });
  expect(claims.roomConfig.maxParticipants).toBe(2);
});

test('the patient grant requires the current authorized task and exact live room', async () => {
  const response = res();
  for (const [call_available, provider, id] of [[false, 'livekit', roomId], [true, 'jitsi', roomId], [true, 'livekit', 'old-room']]) {
    requestDoctorTaskStatus.mockResolvedValueOnce({ call_available, video_room: { provider, id } });
    await patientVoiceAccess({}, req, response);
    expect(response.status).toHaveBeenLastCalledWith(409);
    expect(response.json).toHaveBeenLastCalledWith({ ok: false, code: 'CONSULTATION_CALL_UNAVAILABLE' });
  }
  requestDoctorTaskStatus.mockResolvedValueOnce({ call_available: true, video_room: { provider: 'livekit', id: roomId } });
  await patientVoiceAccess({}, req, response);
  expect(loadOwnedTask).toHaveBeenCalledWith({}, 'clinic', 'source-task', '12');
  expect(requestDoctorTaskStatus).toHaveBeenCalledWith({ input: { tenant_id: 'clinic', task_id: 'source-task', app_user_id: '12' } });
  expect(response.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(response.json).toHaveBeenLastCalledWith({ ok: true, data: { url: 'wss://example.invalid', token: expect.any(String) } });
});

test('a signed payload for another operation cannot request a doctor grant', async () => {
  const response = res();
  await doctorVoiceAccess({}, { ...req, body: { room_id: roomId } }, response);
  expect(response.status).toHaveBeenCalledWith(400);
});

test('the authenticated patient and signed doctor receive camera and mic in the same video room', async () => {
  requestDoctorTaskStatus.mockResolvedValueOnce({ call_available: true, video_room: { provider: 'livekit', id: roomId, mode: 'video' } });
  const patient = res(), doctor = res();
  await patientVoiceAccess({}, req, patient);
  await doctorVoiceAccess({}, { ...req, body: { room_id: roomId, operation: 'mint_doctor_consultation_video' } }, doctor);
  for (const [response, role] of [[patient, 'patient'], [doctor, 'doctor']]) {
    const { token } = response.json.mock.calls[0][0].data;
    const claims = await new TokenVerifier(key, secret).verify(token);
    expect(claims.sub).toBe(role);
    expect(claims.video.room).toBe('asinu-video-' + roomId);
    expect(claims.video.canPublishSources).toEqual(['microphone', 'camera']);
    expect(claims.roomConfig.maxParticipants).toBe(2);
  }
});
