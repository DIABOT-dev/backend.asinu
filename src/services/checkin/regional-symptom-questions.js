'use strict';

const { BODY_LOCATIONS, LOCATION_LABELS, getSymptomOptionsForLocation } = require('./body-location');
const { t } = require('../../i18n');
const { textOf } = require('../../core/checkin/triage-facts');

const MIN_INTAKE_CHOICES = 4;

function regionLabel(region, lang) {
  return LOCATION_LABELS[lang === 'en' ? 'en' : 'vi'][region]?.label;
}

function regionalIntakeAnswer(question, answer, lang) {
  if (!question?.symptomGroups?.length || typeof answer !== 'string') return answer;
  const unknown = t('checkin.adaptive.unknown', lang);
  const marks = new Set(question.symptomGroups.map(group => `${regionLabel(group.key, lang)}: ${unknown}`));
  const lines = textOf(answer).split(/\r?\n/u);
  const reports = lines.filter(line => !marks.has(line.trim()));
  if (reports.length === lines.length) return answer;
  return reports.join('\n').trim() || unknown;
}

function symptomRegions(base) {
  if (base.field !== 'symptoms' || base.compactAdaptive.compact.layout !== 'eight_groups' ||
    base.compactAdaptive.compact.questions.length) return [];
  const locations = [...new Set(base.state.bodyLocations || [])].filter(region => BODY_LOCATIONS.includes(region));
  return locations.length > 1 ? locations : [];
}

function regionQuestion(region, lang, addressing) {
  const key = region === 'mental' ? 'symptoms_mental'
    : region === 'whole_body' ? 'symptoms_selected' : 'symptoms_with_location';
  return t(`checkin.triage.question.${key}`, lang, {
    ...addressing,
    locations: regionLabel(region, lang)?.toLocaleLowerCase(),
  });
}

function fallbackRegions(regions, lang, addressing) {
  const seen = new Set();
  const choices = [];
  for (const region of regions) {
    const relevant = getSymptomOptionsForLocation(region, lang)
      .filter(({ key, label }) => key !== 'insomnia' && !seen.has(label));
    for (const { key, label } of relevant.slice(0, MIN_INTAKE_CHOICES)) {
      seen.add(label);
      choices.push({ id: `${region}_${key}`, label, region });
    }
  }
  return {
    choices,
    symptomGroups: regions.map(key => ({ key, label: regionQuestion(key, lang, addressing) })),
  };
}

function validateRegions(regions, groupQuestions, choices, validateGroup) {
  if (!groupQuestions || typeof groupQuestions !== 'object' || Array.isArray(groupQuestions) ||
    Object.keys(groupQuestions).length !== regions.length || choices.some(option => !regions.includes(option.region))) return null;
  const groups = [];
  for (const key of regions) {
    if (!Object.hasOwn(groupQuestions, key)) return null;
    const options = choices.filter(option => option.region === key);
    if (options.length > 8) return null;
    const question = validateGroup(groupQuestions[key], options);
    if (!question) return null;
    groups.push({ key, label: question.question });
  }
  return groups;
}

const detailQuestions = [
  {
    match: /^(?:đau đầu|nhức đầu|headache)$/iu,
    vi: ['Cơn đau đầu có cảm giác thế nào?', 'Đau âm ỉ', 'Đau như bị siết chặt', 'Đau giật theo nhịp đập'],
    en: ['What does the headache feel like?', 'A dull ache', 'A tight, squeezing feeling', 'A throbbing pain'],
  },
  {
    match: /^(?:khó ngủ|mất ngủ|trouble sleeping|insomnia)$/iu,
    vi: ['Giấc ngủ đang gặp khó khăn gì?', 'Nằm lâu mới ngủ được', 'Hay thức giấc giữa đêm', 'Tỉnh sớm rồi khó ngủ lại'],
    en: ['What difficulty have you had with sleep?', 'Taking a long time to fall asleep', 'Waking during the night', 'Waking too early and struggling to get back to sleep'],
  },
  {
    match: /^(?:chóng mặt|dizziness)$/iu,
    vi: ['Lúc chóng mặt, cảm giác giống mô tả nào dưới đây?', 'Mọi vật xung quanh quay tròn', 'Choáng váng như sắp ngất', 'Đi đứng không vững'],
    en: ['What does the dizziness feel like?', 'The surroundings are spinning', 'Feeling faint', 'Feeling unsteady on my feet'],
  },
];

function fallbackDetail(label, lang) {
  const detail = detailQuestions.find(item => item.match.test(label));
  if (!detail) return null;
  const [question, ...options] = detail[lang === 'en' ? 'en' : 'vi'];
  return {
    field: 'character', question, origin: 'system',
    choices: options.map((label, index) => ({ id: `description_${index + 1}`, label })),
  };
}

module.exports = { MIN_INTAKE_CHOICES, symptomRegions, regionLabel, regionalIntakeAnswer, regionQuestion, fallbackRegions, validateRegions, fallbackDetail };
