'use strict';

const { AccessToken, RoomConfiguration, TrackSource } = require('livekit-server-sdk');

async function issueVoiceAccess(roomId, role, mode = 'voice') {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
  if (!url || !key || !secret) {
    throw Object.assign(new Error('Consultation audio is unavailable.'), {
      statusCode: 503, code: 'CONSULTATION_AUDIO_UNAVAILABLE',
    });
  }
  const token = new AccessToken(key, secret, { identity: role, ttl: '2m' });
  token.addGrant({
    room: `asinu-${mode}-${roomId}`,
    roomJoin: true,
    canPublish: true,
    canPublishSources: mode === 'video' ? [TrackSource.MICROPHONE, TrackSource.CAMERA] : [TrackSource.MICROPHONE],
    canSubscribe: true,
    canPublishData: false,
  });
  token.roomConfig = new RoomConfiguration({ maxParticipants: 2, emptyTimeout: 60, departureTimeout: 15 });
  return { url, token: await token.toJwt() };
}

module.exports = { issueVoiceAccess };
