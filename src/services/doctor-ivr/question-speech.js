'use strict';

const spokenKeys = ['Một', 'Hai', 'Ba', 'Bốn', 'Năm', 'Sáu'];

function spokenOption(option) {
  const key = spokenKeys[option.key - 1];
  const label = option.label.trim().replace(/[.!?]+$/u, '');
  return /^(có|không)$/iu.test(label)
    ? `Chọn ${key.toLowerCase()} nếu câu trả lời là ${label.toLowerCase()}.`
    : `${key}: ${label}.`;
}

function spokenSelection(label) {
  const answer = label.trim().replace(/[.!?]+$/u, '');
  return /^(có|không)$/iu.test(answer)
    ? `Bạn đã chọn ${answer.toLowerCase()}. Đã ghi nhận câu trả lời.`
    : `Bạn đã chọn: ${answer}.`;
}

function spokenQuestion(question, introduction) {
  return [
    introduction,
    question.text,
    ...question.options.map(spokenOption),
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

// One script for cached TTS and the app fallback. Keep the question and its
// choices in one utterance, with a greeting only on the first question.
function questionSpeech(content, questionId) {
  const index = content.questions.findIndex((q) => q.id === questionId);
  if (index < 0) return null;
  const question = content.questions[index];
  const introduction = index === 0 ? content.greeting : question.fixed ? 'Cuối cùng,' : '';
  return spokenQuestion(question, introduction);
}

module.exports = { questionSpeech, spokenQuestion, spokenSelection };
