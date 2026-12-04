'use strict';

const vietnameseAiNotice = /(?<![\p{L}\p{N}_])Asinu là (?:(?:trợ lý )?trí tuệ nhân tạo|AI) và có thể sai(?=\s*(?:[.,!?…]|$))\s*(?:[.,!?…]\s*)?(?:Nội dung chỉ là cung cấp kiến thức y tế không thay thế bác sĩ khám chữa bệnh và kê khai thuốc[.!?…]*)?/giu;
const englishAiNotice = /(?<![\p{L}\p{N}_])Asinu is (?:an AI assistant|AI) and can make mistakes(?=\s*(?:[.,!?…]|$))\s*(?:[.,!?…]\s*)?(?:This content provides medical knowledge only and does not replace a doctor['’]s examination, treatment or prescriptions[.!?…]*)?/giu;

function plainSpeech(value) {
  return String(value || '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function omitAiNoticeFromSpeech(text) {
  return text
    .replace(vietnameseAiNotice, ' ')
    .replace(englishAiNotice, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Speech follows the health advice in order. The AI notice is display-only.
function conclusionSpeech(result) {
  const body =
    result.conclusionFormat === 'narrative'
      ? [result.narrative]
      : [
          result.personalMessage,
          result.explanation,
          ...(result.todo || []),
          ...(result.seeDoctorWhen || []),
        ];
  const notice = plainSpeech(result.aiNotice);
  const parts = body
    .map(plainSpeech)
    .map((text) => (notice ? text.replaceAll(notice, '').trim() : text))
    .filter(Boolean);
  for (const value of [result.disclaimer, result.closeMessage]) {
    const text = plainSpeech(value);
    if (text && !parts.some((part) => part === text || part.endsWith(' ' + text))) parts.push(text);
  }
  return omitAiNoticeFromSpeech(parts.join(' '));
}

module.exports = { plainSpeech, conclusionSpeech, omitAiNoticeFromSpeech };
