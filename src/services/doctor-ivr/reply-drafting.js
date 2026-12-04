'use strict';

const { callTextAi } = require('../ai/ai.service');
const { profileAge } = require('../integrations/doctor-communication-style');
const { asksForMoreInformation } = require('./content-quality');
const logger = require('../../lib/logger');

const replySystem =
  'Giúp bác sĩ soạn câu trả lời tư vấn sức khoẻ và cách xử lý cho người bệnh dùng những ngôn từ dễ nghe dễ hiểu thân thiện có trích dẫn từ các triệu chứng của bệnh nhân';

const retryInstructions = {
  invalid_format: 'Trả trực tiếp lời nhắn cho người bệnh dưới dạng văn bản thuần, không bọc trong JSON.',
  empty_reply: 'Viết toàn bộ bản nháp thành lời nhắn cho người bệnh.',
  truncated_reply:
    'Viết một bản nháp hoàn chỉnh trong phạm vi độ dài cho phép, giữ đủ các ý chính và thông tin an toàn.',
  asks_for_information:
    'Viết lại thành bản nháp hoàn chỉnh. Loại bỏ mọi câu hỏi, dấu hỏi và yêu cầu người bệnh trả lời trong cuộc hội thoại.',
  formulaic_assessment:
    'Sửa câu có cụm “khá phù hợp” trong draft_to_fix. Giải thích bằng dữ kiện cụ thể và giữ mức độ chắc chắn. Trả về toàn bộ lời nhắn sau khi đã bỏ cụm đó.',
};

function parseReplyDraft({ content, finishReason }) {
  if (finishReason === 'length') return { reason: 'truncated_reply' };
  if (typeof content !== 'string' || !content.trim()) return { reason: 'empty_reply' };
  let text = content.trim();
  if (text.startsWith('```')) {
    const fenced = /^```(?:json|text|plaintext)?\s*([\s\S]*?)\s*```$/iu.exec(text);
    if (!fenced) return { reason: 'invalid_format' };
    text = fenced[1];
  }
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      // Some providers can still return the previous { reply } shape.
      const parsed = JSON.parse(text);
      text = typeof parsed?.reply === 'string' ? parsed.reply : '';
    } catch {
      return { reason: 'invalid_format' };
    }
  }
  const reply = text.replace(/\*\*([^]*?)\*\*/gu, '$1').trim();
  if (!reply) return { reason: 'empty_reply' };
  if (asksForMoreInformation(reply)) return { reason: 'asks_for_information' };
  if (/(?<![\p{L}\p{M}])khá\s+phù\s+hợp(?![\p{L}\p{M}])/iu.test(reply))
    return { reason: 'formulaic_assessment', draftToFix: reply };
  return { reply };
}

function intakeAnswers(session) {
  return session.answers.map((answer) => {
    const question = session.content.questions.find((item) => item.id === answer.question_id);
    const choice = question?.options.find((item) => item.id === answer.option_id);
    return {
      question: question?.text,
      answer: ['voice', 'text'].includes(answer.answer_type) ? answer.transcript : (choice?.label ?? null),
      answer_type: answer.answer_type,
      skipped: answer.answer_type === 'skip',
      answered_at: answer.answered_at,
      needs_review: answer.needs_review,
      stt_status: answer.stt_status,
      is_red_flag: answer.is_red_flag,
    };
  });
}

async function draftPatientReply(
  context,
  sessions,
  { address, addressProfile, doctorOpinion, revision }
) {
  const { birth_year: _birthYear, ...profile } = context.profile || {};
  const input = {
    request: revision
      ? 'Viết lại revision.current_reply cho dễ hiểu, áp dụng revision.feedback nếu có.'
      : 'Soạn bản nháp trả lời người bệnh để bác sĩ duyệt.',
    guidance:
      'Xưng hô theo address và tham khảo doctor_opinion nếu có. Dùng lời khai và hồ sơ làm dữ liệu của ca. Diễn đạt nhận định từ triệu chứng cụ thể và tránh cụm “khá phù hợp”. Giữ đúng mức độ chắc chắn, dấu hiệu cần xử trí và tránh tự kê thuốc. Trả lời bằng văn bản thuần, không đặt câu hỏi mới.',
    address,
    doctor_opinion: doctorOpinion?.trim() || undefined,
    ...(revision ? { revision } : {}),
    task: context.initial_patient_statement,
    screening: { answers: context.clinical_intake, result: context.legal_screening },
    conversation: (context.conversation || []).filter((turn) => turn.source !== 'intake'),
    ivr_rounds: sessions.map((session) => ({
      is_supplement: session.is_supplement,
      completed_at: session.completed_at,
      completion: session.report?.completion ?? session.status,
      answers: intakeAnswers(session),
      red_flags: session.report?.red_flags?.map(({ question_id, label }) => ({
        question: session.content.questions.find((question) => question.id === question_id)?.text,
        label,
      })),
    })),
    patient_profile: { ...profile, age: profileAge(addressProfile) },
    health_records: {
      blood_pressure: context.blood_pressure,
      glucose: context.glucose,
      medications: context.medications,
      symptoms: context.symptoms,
      checkins: context.checkins,
      medical_records: context.medical_records,
      conflicts: context.conflicts,
    },
  };
  const deadline = Date.now() + 120_000;
  let retryInstruction;
  let draftToFix;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) break;
    const result = await callTextAi({
      system: replySystem,
      prompt: JSON.stringify({
        retry_instruction: retryInstruction,
        draft_to_fix: draftToFix,
        ...input,
      }),
      temperature: 0.1,
      maxTokens: 12000,
      timeoutMs,
      maxRetries: 0,
    });
    const { reply, reason, draftToFix: rejectedDraft } = parseReplyDraft(result);
    if (reply) return reply;
    logger.warn('doctor_ivr.reply_draft_invalid', { reason, attempt, finishReason: result.finishReason });
    retryInstruction = retryInstructions[reason];
    draftToFix = rejectedDraft;
  }
  throw Object.assign(new Error('Invalid IVR reply draft'), { code: 'IVR_INVALID_REPLY_DRAFT' });
}

module.exports = { draftPatientReply, intakeAnswers };
