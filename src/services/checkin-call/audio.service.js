const { withPublicAiTemplate } = require('../ai/ai-consent.service');
const { createHash } = require('crypto');
const { t } = require('../../i18n');
const { synthesizeSpeech, voiceMimeType } = require('../voice/vieneu.service');
const { encodeMp3 } = require('../voice/mp3.service');
const { TUAN_ANH_VOICE: DEFAULT_ASINU_VOICE } = require('../voice/narrator');
const { VI_SPEECH_REVISION, normalizeCheckinSpeech } = require('./speech-text');

const MAX_DYNAMIC_TEXT_LENGTH = 1600;

const AUDIO_KEYS = Object.freeze([
  'user_prompt',
  'triage_prompt',
  'triage_location_prompt',
  'triage_symptom_prompt',
  'triage_intensity_prompt',
  'user_ok',
  'user_mild',
  'user_urgent',
  'user_retry',
  'family_mild',
  'family_urgent',
  'family_unknown',
]);

const PHRASES = Object.freeze(
  Object.fromEntries(
    AUDIO_KEYS.map((key) => [
      key,
      Object.freeze({
        vi: t('checkinCall.audio.' + key, 'vi'),
        en: t('checkinCall.audio.' + key, 'en'),
      }),
    ])
  )
);

function normalizeLanguage(value) {
  return String(value || '')
    .toLowerCase()
    .startsWith('en')
    ? 'en'
    : 'vi';
}

function audioError(message, statusCode, i18nKey) {
  return Object.assign(new Error(message), { statusCode, i18nKey });
}

function synthesisTimeoutMs() {
  const configured = Number(process.env.VIENEU_TIMEOUT_MS || 20000);
  return Number.isFinite(configured) ? Math.max(1000, Math.min(configured, 60000)) : 20000;
}

function voiceForLanguage() {
  // Requests without a saved narrator keep the configured Asinu default.
  return process.env.VIENEU_VOICE?.trim() || DEFAULT_ASINU_VOICE;
}

function deliveryMimeType(voice) {
  return process.env.CHECKIN_CALL_AUDIO_FORMAT === 'mp3' && voiceMimeType(voice) === 'audio/wav'
    ? 'audio/mpeg'
    : voiceMimeType(voice);
}

// Opaque public revision: never include API keys or user data in this hash.
// The optional revision also lets operators invalidate changed provider voices
// that keep the same name, without rebuilding the mobile app.
function audioVersion(requestedLanguage = 'vi', selectedVoice) {
  const language = normalizeLanguage(requestedLanguage);
  const voice = selectedVoice ?? voiceForLanguage(language) ?? '';
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'checkin-call-audio-v3',
        provider: 'vieneu',
        format: deliveryMimeType(voice),
        language,
        ...(language === 'vi' ? { speech_revision: VI_SPEECH_REVISION } : {}),
        voice,
        revision: process.env.CHECKIN_CALL_AUDIO_REVISION || '1',
        phrases: AUDIO_KEYS.map((key) => PHRASES[key][language]),
      })
    )
    .digest('hex');
}

function audioMimeType(requestedLanguage = 'vi', voice) {
  return deliveryMimeType(voice ?? voiceForLanguage(normalizeLanguage(requestedLanguage)));
}

async function requestSpeech(phrase, voice, version, timeoutMs = synthesisTimeoutMs()) {
  const compress = deliveryMimeType(voice) === 'audio/mpeg' && voiceMimeType(voice) === 'audio/wav';
  try {
    const data = await synthesizeSpeech({
      text: phrase,
      voice,
      apiKey: process.env.VIENEU_API_KEY,
      timeoutMs,
    });
    const delivered = compress ? await encodeMp3(data.audio_data) : data;
    return { ...delivered, audio_version: version };
  } catch (error) {
    throw audioError(error.message, 503, 'checkinCall.error.audio_unavailable');
  }
}

async function synthesizeText(input, requestedLanguage = 'vi', options = {}) {
  const language = normalizeLanguage(requestedLanguage);
  const phrase = normalizeCheckinSpeech(input, language).replace(/\s+/g, ' ').trim();
  if (!phrase)
    throw audioError('Conclusion text is required', 400, 'checkinCall.error.conclusion_required');
  if (phrase.length > MAX_DYNAMIC_TEXT_LENGTH) {
    throw audioError('Conclusion text is too long', 400, 'checkinCall.error.conclusion_too_long');
  }
  const voice = options.voice ?? voiceForLanguage(language);
  if (!voice) {
    throw audioError(
      'TTS voice is not configured for this language',
      503,
      'checkinCall.error.audio_unavailable'
    );
  }
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.floor(Math.min(synthesisTimeoutMs(), options.timeoutMs)))
    : synthesisTimeoutMs();
  return requestSpeech(phrase, voice, audioVersion(language, voice), timeoutMs);
}

async function getAudio(pool, key, requestedLanguage = 'vi', selectedVoice) {
  const language = normalizeLanguage(requestedLanguage);
  const phrase = normalizeCheckinSpeech(PHRASES[key]?.[language], language);
  if (!phrase) throw audioError('Unknown audio key', 404, 'checkinCall.error.unknown_audio');
  const defaultVoice = voiceForLanguage(language);
  const voice = selectedVoice ?? defaultVoice;
  const localizedAudioKey = voice === defaultVoice ? language + ':' + key : language + ':' + key + ':' + voice;
  const version = audioVersion(language, voice);
  const hash = createHash('sha256')
    .update(version + '\n' + phrase)
    .digest('hex');
  const stored = await pool.query(
    'SELECT audio_data, mime_type FROM checkin_call_audio WHERE audio_key = $1 AND text_hash = $2',
    [localizedAudioKey, hash]
  );
  if (stored.rows.length) return { ...stored.rows[0], audio_version: version };
  const generated = await withPublicAiTemplate(() => requestSpeech(phrase, voice, version));
  const saved = await pool.query(
    'INSERT INTO checkin_call_audio (audio_key, text_hash, mime_type, audio_data) VALUES ($1,$2,$3,$4) ON CONFLICT (audio_key) DO UPDATE SET text_hash = EXCLUDED.text_hash, mime_type = EXCLUDED.mime_type, audio_data = EXCLUDED.audio_data, created_at = now() RETURNING audio_data, mime_type',
    [localizedAudioKey, hash, generated.mime_type, generated.audio_data]
  );
  return { ...saved.rows[0], audio_version: version };
}

async function prewarm(pool) {
  if (!process.env.VIENEU_API_KEY) return;
  for (const language of ['vi', 'en']) {
    for (const key of AUDIO_KEYS) {
      try {
        await getAudio(pool, key, language);
      } catch (error) {
        console.error('[checkin-call] audio prewarm failed', language, key, error.message);
      }
    }
  }
}

module.exports = {
  AUDIO_KEYS,
  DEFAULT_ASINU_VOICE,
  MAX_DYNAMIC_TEXT_LENGTH,
  PHRASES,
  audioVersion,
  audioMimeType,
  getAudio,
  normalizeLanguage,
  prewarm,
  synthesizeText,
  synthesisTimeoutMs,
};
