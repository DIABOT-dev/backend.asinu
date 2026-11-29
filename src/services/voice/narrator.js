'use strict';

const TUAN_ANH_VOICE = 'clone_b935a451-7d65-4b73-a083-d46e56c47d4f';
const voices = Object.freeze({
  'tuan-anh': TUAN_ANH_VOICE,
  'anh-khoi': 'Anh Khôi',
  'ngoc-lan': 'Ngọc Lan',
});

function requestedNarrator(req) {
  const id = req.get('X-Asinu-Narrator');
  if (!id) return undefined;
  return Object.hasOwn(voices, id) ? voices[id] : TUAN_ANH_VOICE;
}

module.exports = { TUAN_ANH_VOICE, requestedNarrator };
