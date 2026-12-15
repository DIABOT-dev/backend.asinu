'use strict';

const { z } = require('zod');
const { t } = require('../../i18n');
const {
  buildState,
  buildQuestion,
  calculateConclusion,
} = require('../../core/checkin/triage-engine');
const { normalizeProfile, isNone, isUnknown } = require('../../core/checkin/triage-facts');
const { detectEmergency } = require('../checkin/emergency-detector');

const STEPS = ['red_flags', 'associated', 'onset', 'progression', 'impact'];
const screeningAnswerSchema = z
  .object({
    step: z.enum(STEPS),
    values: z.array(z.string().trim().min(1).max(100)).max(12),
    text: z.string().trim().max(500).default(''),
  })
  .strict();
const screeningRequestSchema = z
  .object({
    summary: z.string().trim().min(1).max(3000),
    answers: z.array(screeningAnswerSchema).max(STEPS.length).default([]),
    locale: z.enum(['vi', 'en']).default('vi'),
  })
  .strict();

const copy = (key, lang) => t(`doctor.screening.${key}`, lang);
const option = (value, label) => ({ value, label });

const REMOTE_CARE_EMERGENCY_PATTERNS = [
  /\b(đau ngực dữ dội|khó thở dữ dội|ngất|co giật|liệt nửa người|chảy máu không cầm|tự tử|cấp cứu|chấn thương nặng)\b/i,
  /\b(severe chest pain|severe shortness of breath|unconscious|seizure|stroke|suicid|emergency|major trauma)\b/i,
];

function hasRemoteCareEmergency(summary) {
  const affirmative = summary
    .replace(
      /\b(không|chưa)\s+(?:có\s+)?(?:bất kỳ\s+)?(?:dấu hiệu\s+)?(đau ngực dữ dội|khó thở dữ dội|ngất|co giật|liệt nửa người|chảy máu không cầm|tự tử|cấp cứu|chấn thương nặng)\b/gi,
      ''
    )
    .replace(
      /\b(no|without)\s+(?:signs?\s+of\s+)?(severe chest pain|severe shortness of breath|unconsciousness|seizure|stroke|suicidal ideation|emergency|major trauma)\b/gi,
      ''
    );
  return REMOTE_CARE_EMERGENCY_PATTERNS.some((pattern) => pattern.test(affirmative));
}

function questionFor(step, state, lang) {
  const question = {
    step,
    title: copy(`question.${step}`, lang),
    multiSelect: false,
    allowFreeText: false,
  };
  if (['red_flags', 'associated'].includes(step)) {
    const built = buildQuestion(step, state, lang);
    const generic = step === 'red_flags' ? buildQuestion(step, buildState([]), lang).options : [];
    const labels = [...new Set([...built.options, ...generic])]
      .filter((label) => !isNone(label) && !isUnknown(label))
      .slice(0, 9);
    return {
      ...question,
      multiSelect: true,
      allowFreeText: true,
      options: [
        ...labels.map((label, index) => option(`option:${index}`, label)),
        option('none', copy('none', lang)),
        ...(step === 'red_flags' ? [option('unsure', copy('unsure', lang))] : []),
      ],
    };
  }
  const values = {
    onset: ['today', 'two_to_seven_days', 'over_one_week', 'ongoing'],
    progression: ['improving', 'stable', 'worsening'],
    impact: ['mild', 'moderate', 'severe'],
  }[step];
  return {
    ...question,
    options: values.map((value) => option(value, copy(`option.${value}`, lang))),
  };
}

function invalidAnswer() {
  const error = new Error('Invalid or out-of-order screening answer.');
  error.statusCode = 400;
  error.code = 'INVALID_SCREENING_ANSWER';
  throw error;
}

// Replay only server-defined questions. Client-supplied verdicts and priorities
// never participate in the assessment. No check-in session or alert is created.
function evaluateConsultationScreening(input, profile = {}) {
  const parsed = screeningRequestSchema.safeParse(input);
  if (!parsed.success) invalidAnswer();
  const { summary, answers, locale: lang } = parsed.data;
  const normalizedProfile = normalizeProfile(profile);
  const reportedEmergency = hasRemoteCareEmergency(summary);
  const engineAnswers = [{ step: 'symptoms', answer: summary }];
  const recorded = [];
  let impact = null;
  let dangerUnknown = false;
  let associatedDanger = [];
  const fields = {};

  const assess = () => {
    const state = buildState(engineAnswers, normalizedProfile);
    state.redFlagsFound.push(...associatedDanger);
    const emergency = detectEmergency(
      engineAnswers.map((answer) => answer.answer).flat(),
      normalizedProfile
    );
    const conclusion = calculateConclusion(
      state,
      impact === 'severe' ? 'very_tired' : 'specific_concern'
    );
    const urgent = reportedEmergency || emergency.isEmergency || emergency.type === 'POSSIBLE_SAH';
    const detectedRisk = urgent ? 'emergency' : emergency.severity;
    const rank = { low: 0, medium: 1, high: 2, emergency: 3 };
    if (rank[detectedRisk] > rank[conclusion.severity]) conclusion.severity = detectedRisk;
    if (dangerUnknown && conclusion.severity === 'low') conclusion.severity = 'medium';
    const advisory = conclusion.severity === 'emergency'
      ? 'emergency'
      : state.redFlagsFound.length
        ? 'needs_in_person'
        : dangerUnknown
          ? 'incomplete'
          : null;
    return { state, conclusion, advisory };
  };
  const resultFor = ({ conclusion, advisory }, complete = false) => ({
    status: complete ? 'ready' : 'question',
    isDone: complete,
    // The released app uses this flag to open the specialist step.
    // The signed request records advisory cases separately for expert review.
    suitable_for_remote_care: complete,
    risk_level: conclusion.severity,
    advisory,
    message: complete ? copy('result.ready', lang) : null,
    recorded_answers: recorded,
    screening_version: 'consultation-v2',
    ...(complete ? { screened_at: new Date().toISOString() } : {}),
    intake: fields,
  });

  for (let index = 0; index <= answers.length; index++) {
    const assessment = assess();
    const step = STEPS[index];
    if (!step) return resultFor(assessment, true);
    const question = questionFor(step, assessment.state, lang);
    const answer = answers[index];
    if (!answer) return { ...resultFor(assessment), question };
    const values = [...new Set(answer.values)];
    const exclusive = values.some((value) => ['none', 'unsure'].includes(value));
    if (
      answer.step !== step ||
      (!values.length && !answer.text) ||
      values.some((value) => !question.options.some((item) => item.value === value)) ||
      (!question.multiSelect && values.length !== 1) ||
      (!question.allowFreeText && answer.text) ||
      (exclusive && (values.length !== 1 || answer.text))
    )
      invalidAnswer();
    const labels = values.map(
      (value) => question.options.find((item) => item.value === value).label
    );
    recorded.push({
      step,
      question: question.title,
      answers: [...labels, ...(answer.text ? [answer.text] : [])],
    });
    if (step === 'red_flags') {
      dangerUnknown =
        values.includes('unsure') ||
        isUnknown(answer.text) ||
        /(?:không chắc|not sure)/i.test(answer.text);
      engineAnswers.push({
        step,
        answer: values.includes('none') ? 'không có' : [...labels, answer.text].filter(Boolean),
      });
    } else if (step === 'associated') {
      const positive = values.includes('none') ? [] : [...labels, answer.text].filter(Boolean);
      engineAnswers.push({ step, answer: positive.length ? positive : 'không có' });
      associatedDanger = assessment.state.mappings
        .flatMap((mapping) => mapping.associatedSymptoms || [])
        .filter((item) => item.dangerLevel === 'danger' && positive.includes(item.text))
        .map((item) => item.text);
    } else if (step === 'impact') {
      impact = values[0];
      fields.severity = impact;
    } else {
      fields[step === 'onset' ? 'symptom_onset' : step] = values[0];
      const engineValue =
        step === 'progression'
          ? { improving: 'better', stable: 'same', worsening: 'worse' }[values[0]]
          : labels[0];
      engineAnswers.push({ step, answer: engineValue });
    }
  }
  return invalidAnswer();
}

function presentConsultationScreening(result, lang) {
  if (!result.advisory) return result;
  const message = copy(`result.${result.advisory}`, lang);
  // Existing app builds render question titles even on the completed screen.
  // Decorate only the API display copy so submitted records stay canonical.
  const displayTitle = (title) => `${message}\n\n${title}`;
  if (result.question) {
    return { ...result, message, question: { ...result.question, title: displayTitle(result.question.title) } };
  }
  const [first, ...rest] = result.recorded_answers;
  return {
    ...result,
    message,
    recorded_answers: [{ ...first, question: displayTitle(first.question) }, ...rest],
  };
}

function readConsultationInitialRequest(summary) {
  if (!summary) return null;
  const text = summary.replace(/\r\n/g, '\n');
  for (const lang of ['vi', 'en']) {
    const marker = `\n\n${copy('result.ready', lang)}\n`;
    const start = text.lastIndexOf(marker);
    const description = text.slice(0, start).trim();
    if (start < 0 || !description) continue;

    const content = text.slice(start + marker.length);
    const riskStart = content.lastIndexOf('\n');
    if (riskStart < 0) continue;
    const riskLabel = content.slice(riskStart + 1).trim();
    if (!['low', 'medium', 'high', 'emergency'].some((risk) => riskLabel === copy(`risk.${risk}`, lang))) continue;

    let remaining = `\n${content.slice(0, riskStart)}`;
    const answers = [];
    for (const step of [...STEPS].reverse()) {
      const question = copy(`question.${step}`, lang);
      const prefix = `\n${question}: `;
      const boundary = remaining.lastIndexOf(prefix);
      if (boundary < 0) break;
      const answer = remaining.slice(boundary + prefix.length).trim();
      if (!answer) break;
      answers.unshift({ step, question, answer });
      remaining = remaining.slice(0, boundary);
    }
    if (answers.length === STEPS.length && !remaining) return { description, answers, risk_label: riskLabel };
  }
  return null;
}

module.exports = {
  screeningAnswerSchema,
  screeningRequestSchema,
  evaluateConsultationScreening,
  hasRemoteCareEmergency,
  presentConsultationScreening,
  readConsultationInitialRequest,
};
