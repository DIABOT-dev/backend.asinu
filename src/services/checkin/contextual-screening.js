'use strict';

// The safety choices are owned by the backend. A reusable AI template can
// change the wording of the question, never the meaning of a selected sign.
const SCREENS = [
  {
    id: 'limb_swelling',
    region: 'limbs',
    symptom: /sưng|phù|\bswell\w*/iu,
    topic: { vi: 'chỗ tay hoặc chân bị sưng', en: 'swelling in an arm or leg' },
    // https://www.nhs.uk/conditions/deep-vein-thrombosis-dvt/
    signs: [
      ['limb_one_sided_swelling_pain', 'Một bên tay hoặc chân vừa sưng vừa đau', 'One arm or leg is both swollen and painful'],
      ['limb_swelling_pain_with_breathlessness', 'Tay hoặc chân sưng đau kèm khó thở cùng lúc', 'A swollen, painful arm or leg with shortness of breath at the same time'],
      ['limb_swelling_pain_with_chest_pain', 'Tay hoặc chân sưng đau kèm đau ngực cùng lúc', 'A swollen, painful arm or leg with chest pain at the same time'],
    ],
  },
  {
    id: 'skin_red_or_burning',
    region: 'skin',
    symptom: /đỏ|nóng rát|\b(?:red|redness|burning)\b/iu,
    topic: { vi: 'vùng da đỏ hoặc nóng rát', en: 'the red or burning patch of skin' },
    // https://www.nhs.uk/conditions/cellulitis/
    signs: [
      ['skin_pain_heat_swelling', 'Cùng một vùng da sưng, đau và nóng khi chạm vào', 'The same patch of skin is swollen, painful and hot to touch'],
      ['skin_change_with_fever', 'Sốt hoặc rét run cùng lúc vùng da thay đổi', 'Fever or chills at the same time as the skin changes'],
      ['skin_change_with_blisters', 'Vùng da đau, nóng và bắt đầu nổi bóng nước', 'The painful, hot patch of skin is starting to blister'],
    ],
  },
];

// These selections explicitly establish co-occurring symptoms. Selecting
// limb swelling on its own only opens the screening question.
const IMMEDIATE_SIGNS = new Set([
  'limb_swelling_pain_with_breathlessness', 'limb_swelling_pain_with_chest_pain',
]);

function isImmediateScreeningSign(id) {
  return IMMEDIATE_SIGNS.has(id);
}

function contextualScreens(concerns, lang) {
  const language = lang === 'en' ? 'en' : 'vi';
  return SCREENS.filter(screen => concerns.some(concern =>
    concern.region === screen.region && !concern.unparsed && screen.symptom.test(concern.label)
  )).map(({ id: screenId, region, topic, signs }) => ({
    id: screenId,
    topic: topic[language],
    choices: signs.map(([id, vi, en]) => ({ id, label: language === 'en' ? en : vi, warningGroup: region, screenId })),
  }));
}

module.exports = { contextualScreens, isImmediateScreeningSign };
