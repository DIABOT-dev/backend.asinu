'use strict';

const { getSymptomOptionsForLocation } = require('./body-location');
const { matchOfferedAnswer } = require('./adaptive-question.service');
const { detectEmergency } = require('./emergency-detector');

const broadTypes = new Map();
for (const lang of ['vi', 'en']) {
  for (const { key, label } of getSymptomOptionsForLocation('chest', lang)) {
    if (key === 'shortness_of_breath') broadTypes.set(label, 'breathing');
    if (key === 'chest_pain' || key === 'chest_tightness') broadTypes.set(label, 'chest');
  }
}
broadTypes.set('Đau hoặc tức ngực', 'chest');
broadTypes.set('Đau và tức ngực', 'chest');
broadTypes.set('Đau ngực hoặc tức ngực', 'chest');
broadTypes.set('Chest pain or tightness', 'chest');
broadTypes.set('Hụt hơi', 'breathing');
broadTypes.set('Thở khó', 'breathing');
broadTypes.set('Breathlessness', 'breathing');

// Current danger signs for an already reported chest or breathing complaint.
// https://www.nhs.uk/symptoms/chest-pain/
// https://www.nhs.uk/symptoms/shortness-of-breath/
const signs = [
  ['chest_pressure', 'chest', 'Đau tức ngực như bị đè nặng hoặc bóp nghẹt', 'Chest pressure, heaviness or squeezing'],
  ['persistent_pain', 'chest', 'Đau ngực đột ngột dữ dội hoặc đau mới xuất hiện mà chưa hết', 'Sudden severe chest pain or new chest pain that has not gone away'],
  ['spreading_pain', 'chest', 'Đau ngực lan ra tay, vai, lưng, cổ hoặc hàm', 'Chest pain spreading to the arm, shoulder, back, neck or jaw'],
  ['pain_other_signs', 'chest', 'Đau ngực kèm vã mồ hôi, buồn nôn, choáng hoặc ngất', 'Chest pain with sweating, nausea or fainting'],
  ['pain_with_breathing', 'breathing', 'Đau hoặc tức ngực và khó thở đang xảy ra cùng lúc', 'Chest discomfort and shortness of breath happening at the same time'],
  ['hard_to_breathe', 'breathing', 'Thở rất khó, thở hổn hển hoặc không nói hết câu được', 'Very difficult breathing, gasping or unable to finish a sentence'],
  ['blue_or_confused', 'breathing', 'Môi hoặc đầu ngón tay tím tái, hoặc đột ngột lú lẫn', 'Blue lips or fingertips, or sudden confusion'],
];
const ids = new Set(signs.map(([id]) => `cardiorespiratory_${id}`));

// These entries from the older checklists already have a matching question above.
const coveredWarnings = new Set([
  'đau ngực đột ngột dữ dội',
  'đau thắt ngực lan ra cánh tay trái, vai, hàm, lưng',
  'đau ngực kèm vã mồ hôi lạnh',
  'đau ngực kèm choáng váng, ngất',
  'đau ngực kèm khó thở',
  'đau ngực kèm khó thở dữ dội',
  'khó thở dữ dội đột ngột',
  'không nói được hết câu vì khó thở',
  'tím môi, tím đầu ngón tay',
]);

function broadCardiorespiratoryTypes(answer) {
  return (matchOfferedAnswer(answer, [...broadTypes.keys()]) || []).map((label) => broadTypes.get(label));
}

function cardiorespiratoryIntake(answer, choices) {
  const selections = matchOfferedAnswer(answer, choices.map(({ label }) => label)) ||
    matchOfferedAnswer(answer, [...broadTypes.keys()]) || [];
  return selections.some((label) => broadCardiorespiratoryTypes(label).length) ? selections : [];
}

function detectWithSeparateIntake(selections, laterReports, profile) {
  // The intake is a multi-select of complaint types. A combination should
  // come from one selected description or from a later, explicit report.
  const candidates = selections.map((selection) => detectEmergency([selection, ...laterReports], profile));
  const ranks = { low: 0, medium: 1, high: 2, critical: 3 };
  return candidates.reduce((strongest, candidate) =>
    ranks[candidate.severity] > ranks[strongest.severity] ? candidate : strongest);
}

function priorityWarningChoices(symptoms, lang) {
  const types = symptoms.flatMap(broadCardiorespiratoryTypes);
  if (!types.length) return [];
  const firstGroup = types.includes('breathing') ? 'breathing' : 'chest';
  return signs.map(([id, warningGroup, vi, en]) => ({
    id: `cardiorespiratory_${id}`, warningGroup, label: lang === 'en' ? en : vi,
  })).sort((a, b) => Number(b.warningGroup === firstGroup) - Number(a.warningGroup === firstGroup));
}

function isPriorityWarning(id) {
  return ids.has(id);
}

function isCoveredPriorityWarning(label) {
  return coveredWarnings.has(label.trim().toLowerCase());
}

module.exports = {
  broadCardiorespiratoryTypes, cardiorespiratoryIntake, detectWithSeparateIntake,
  priorityWarningChoices, isPriorityWarning, isCoveredPriorityWarning,
};
