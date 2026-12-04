'use strict';
jest.mock('../../src/security/openbao-keyring.cjs', () => ({ keyringEnabled: () => false, keyringReady: () => true }));
jest.mock('../../src/services/ai/ai.service', () => ({ callTextAi: jest.fn() }));
jest.mock('../../src/core/checkin/triage-ai-layer', () => ({
  ...jest.requireActual('../../src/core/checkin/triage-ai-layer'),
  classifySymptomSeverity: jest.fn().mockResolvedValue({ severity: 'mild' }),
  generateConclusion: jest.fn().mockResolvedValue({ summary: 'Recorded', recommendation: 'Monitor' }),
}));
const { callTextAi } = require('../../src/services/ai/ai.service');
const { withCheckinAiWait } = require('../../src/services/ai/checkin-wait-policy.service');
const { classifySymptomSeverity, generateConclusion } = require('../../src/core/checkin/triage-ai-layer');
const { getNextTriageQuestion } = require('../../src/services/checkin/checkin.triage.v2');
const { getCompactNextStep } = require('../../src/services/checkin/compact-interview.service');
const { validateExtraction } = require('../../src/services/checkin/compact-coverage.service');
const { reportedMeasurements } = require('../../src/core/checkin/triage-reported-measurements');
const { BODY_LOCATIONS } = require('../../src/services/checkin/body-location');
const { fallbackRegions } = require('../../src/services/checkin/regional-symptom-questions');
const { providerResponse, options } = require('../fixtures/compact-interview');

const headReplies = [
  { id: 'headache', label: 'Đau đầu', region: 'head' },
  { id: 'dizziness', label: 'Chóng mặt', region: 'head' },
  { id: 'blurred_vision', label: 'Mờ mắt', region: 'head' },
  { id: 'tinnitus', label: 'Ù tai', region: 'head' },
];
const mentalReplies = [
  { id: 'sleep', label: 'Khó ngủ', region: 'mental' },
  { id: 'sadness', label: 'Buồn bã', region: 'mental' },
  { id: 'stress', label: 'Căng thẳng', region: 'mental' },
  { id: 'focusing', label: 'Khó tập trung', region: 'mental' },
];

let extractExtra;
let details;
beforeEach(() => {
  jest.clearAllMocks();
  details = ['character'];
  extractExtra = () => ({});
  callTextAi.mockImplementation(async (params) => {
    const c = JSON.parse(params.prompt).CONTEXT;
    if (params.system.startsWith('Review one')) return require('../fixtures/compact-interview').approvedQuestionReview(params);
    if (params.system.startsWith('Review')) return { content: '{"valid":true,"errors":[]}' };
    if (params.system.startsWith('Extract explicitly')) {
      const facts = c.field === 'character' ? c.concerns.flatMap(concern => {
        const quote = c.answer.split('; ').find(part => part.includes(concern.label));
        return quote ? [{ concern_id: concern.id, field: 'character', value: quote, quote, answer_index: c.answer_index }] : [];
      }) : [];
      return { content: JSON.stringify({ new_concerns: [], facts,
        ...(c.field === 'symptoms' ? { requested_details: c.concerns.map(concern => ({ concern_id: concern.id, fields: details })) } : {}),
        global_answer: { relevant: true, quote: c.answer }, ...extractExtra(c) }) };
    }
    if (c.field === 'timeline') return { content: JSON.stringify({ field: c.field,
      question: `Những khó chịu này của ${c.addressing.honorific} bắt đầu từ khi nào và đến giờ thay đổi thế nào?`,
      options: c.required_options,
    }) };
    if (c.field === 'clinical_context') return { content: JSON.stringify({ field: c.field,
      question: `Hôm nay ${c.addressing.honorific} dùng thuốc và đo các chỉ số như thế nào?`,
      options: c.required_options?.length ? c.required_options : c.required_option_ids.map(id => {
        const typed = /^(huyet_ap|duong_huyet)_(reading_available|not_measured)$/u.exec(id);
        return { id, label: typed ? `${typed[2] === 'reading_available' ? 'Có đo' : 'Chưa có đo'} ${typed[1] === 'huyet_ap' ? 'huyết áp' : 'đường huyết'} hôm nay`
          : options.clinical_context.find(([code]) => code === id)[1] };
      }),
    }) };
    if (c.field === 'character') return { content: JSON.stringify({ field: c.field,
      question: 'Chỗ khó chịu có cảm giác thế nào, cụ thể ở đâu vậy?',
      options: [{ id: 'aching', label: 'Âm ỉ ở khớp gối' }, { id: 'sharp', label: 'Nhói ở khớp gối' }],
    }) };
    return providerResponse(params);
  });
});

function flow(extra = {}) {
  let adaptiveState = { version: 1, sources: [], questions: [] }, next;
  const previousAnswers = [], seen = [];
  const input = { assessmentVersion: 3, interviewLayout: 'eight_groups', adaptiveEnabled: true,
    phase: 'initial', status: 'tired', lang: 'vi', profile: { age: 56, gender: 'Nam' },
    healthContext: { medical_conditions: ['Tăng huyết áp', 'Tiểu đường'] }, bodyLocations: ['limbs'], ...extra };
  async function advance(answer) {
    if (answer !== undefined) previousAnswers.push({ step: next.step, question: next.question, answer });
    next = await getNextTriageQuestion({ ...input, previousAnswers, adaptiveState });
    // Resume from serialized state after every answer, as the HTTP/database
    // path does; counters and question ownership must survive that round trip.
    adaptiveState = JSON.parse(JSON.stringify(next._adaptiveState || adaptiveState));
    if (!next.isDone) seen.push(next);
    return next;
  }
  const offered = () => adaptiveState.compact.questions[previousAnswers.length];
  const label = id => offered().choices.find(c => c.id === id)?.label;
  const reply = () => ({
    symptoms: 'Sưng khớp', red_flags: 'Không có', impact: label('normal'),
    timeline: [label('under_week'), label('same')].filter(Boolean).join(', '),
    character: 'Sưng khớp ở gối phải, cảm giác căng tức',
    clinical_context: ['medication_as_planned', 'huyet_ap_not_measured', 'duong_huyet_not_measured'].map(label).filter(Boolean).join(', '),
    source: label('activity'), associated: 'Không có',
  })[offered().field];
  async function finish(choose = () => undefined) {
    if (!next) await advance();
    for (let i = 0; i < 20 && !next.isDone; i++) {
      const answer = choose(offered(), next) ?? reply();
      if (!answer) throw new Error(`Unexpected extra question: ${offered().field}`);
      await advance(answer);
    }
    expect(next.isDone).toBe(true);
    return generateConclusion.mock.calls.at(-1)[0].compactAssessment;
  }
  return { advance, finish, seen, previousAnswers, offered, label,
    get state() { return adaptiveState; }, get next() { return next; }, input };
}

test('mental wellbeing offers useful fallback replies and accepts an exact choice during an AI outage', async () => {
  callTextAi.mockRejectedValue(new Error('Synthetic reviewer unavailable'));
  const f = flow({ bodyLocations: ['mental'], healthContext: {} });

  const question = await f.advance();
  expect(question.questionSource).toBe('fallback');
  expect(question.question).toMatch(/tinh thần và giấc ngủ/u);
  expect(question.options).toEqual([
    'Lo âu', 'Buồn bã', 'Khó ngủ', 'Căng thẳng', 'Mệt mỏi tinh thần',
    'Không rõ', 'Khác, nhập hoặc nói câu trả lời',
  ]);

  const next = await f.advance('Khó ngủ');
  expect(next.step).toBe('compact_red_flags');
  expect(f.state.compact.coverage.concerns).toContainEqual(expect.objectContaining({ label: 'Khó ngủ', region: 'mental' }));
  expect(callTextAi.mock.calls.some(([request]) => request.system.startsWith('Extract explicitly'))).toBe(false);
});

test('choosing the chest area alone opens symptom intake before considering emergency severity', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Question generation unavailable'));
  const f = flow({ bodyLocations: ['chest'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();
  expect(first.step).toBe('compact_symptoms');
  expect(first.options.length).toBeGreaterThan(2);
  expect(first.isDone).not.toBe(true);
  expect(classifySymptomSeverity).not.toHaveBeenCalled();
  expect(generateConclusion).not.toHaveBeenCalled();
});

test.each([true, false])('replaces an irrelevant pending warning and only shares a reviewed set (%s)', async approved => {
  const intake = {
    step: 'compact_symptoms', field: 'symptoms', question: 'Hiện giờ bạn có biểu hiện gì?',
    symptomGroups: [{ key: 'limbs', label: 'Tay chân' }, { key: 'skin', label: 'Da' }],
    choices: [
      { id: 'limbs_pain', label: 'Đau nhức', region: 'limbs' },
      { id: 'limbs_swelling', label: 'Sưng hoặc phù', region: 'limbs' },
      { id: 'skin_redness', label: 'Đỏ hơn bình thường', region: 'skin' },
      { id: 'skin_burning', label: 'Nóng rát', region: 'skin' },
    ],
  };
  const formerWarnings = ['Khó thở dữ dội', 'Đau ngực kèm vã mồ hôi', 'Ngất hoặc lơ mơ'];
  const messages = [{ step: intake.step, question: intake.question, answer: intake.choices.map(c => c.label).join(', ') }];
  const state = {
    version: 1, sources: [], questions: [],
    compact: { version: 2, layout: 'eight_groups', lang: 'vi', questions: [intake, {
      step: 'compact_red_flags', field: 'red_flags', question: 'Bạn có dấu hiệu nào ngay lúc này không?',
      choices: formerWarnings.map((label, index) => ({ id: `warning_${index}`, label })),
      warningKeys: formerWarnings,
    }] },
  };
  const compiled = {
    limb_swelling: 'Ở chỗ tay hoặc chân bị sưng, bạn có gặp dấu hiệu nào dưới đây không?',
    skin_red_or_burning: 'Vùng da đỏ hoặc nóng rát của bạn có dấu hiệu nào dưới đây không?',
  };
  const generate = jest.fn(() => ({ content: JSON.stringify(compiled) }));
  const review = jest.fn(() => ({ content: JSON.stringify({ approved_screen_ids: approved ? Object.keys(compiled) : [] }) }));
  const baseAi = callTextAi.getMockImplementation();
  callTextAi.mockImplementation(request => {
    if (request.system.startsWith('Generate a reusable Asinu')) return generate(request);
    if (request.system.startsWith('Review this reusable Asinu')) return review(request);
    return baseAi(request);
  });
  const library = new Map();
  const pool = { query: jest.fn(async (sql, [value]) => {
    if (sql.startsWith('INSERT INTO checkin_screening_sets')) {
      for (const [key, questions] of Object.entries(JSON.parse(value))) library.set(key, questions);
      return { rows: [] };
    }
    return { rows: value.filter(key => library.has(key)).map(key =>
      ({ template_key: key, questions: library.get(key) })) };
  }) };
  const run = (adaptiveState, previousAnswers, bodyLocations = ['limbs', 'skin']) => getNextTriageQuestion({
    assessmentVersion: 3, interviewLayout: 'eight_groups', adaptiveEnabled: true, useSystemQuestions: true,
    phase: 'initial', status: 'tired', lang: 'vi', profile: {}, healthContext: {},
    bodyLocations, bodyLocationOther: 'Da cẳng chân bên phải', pool,
    adaptiveState, previousAnswers,
  });

  const first = await run(state, messages);
  expect(first.question).toMatch(/tay hoặc chân bị sưng/iu);
  expect(first.options).toContain('Một bên tay hoặc chân vừa sưng vừa đau');
  expect(first.options.some(label => formerWarnings.includes(label))).toBe(false);
  expect(first.questionSource).toBe(approved ? 'ai' : 'system');
  expect(first._adaptiveState.compact.questions[0]).toEqual(intake);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0].prompt).not.toContain('Da cẳng chân bên phải');
  expect(library.size).toBe(approved ? 2 : 0);

  const next = await run(JSON.parse(JSON.stringify(first._adaptiveState)),
    [...messages, { step: first.step, question: first.question, answer: 'Không có' }]);
  expect(next.question).toMatch(/vùng da đỏ hoặc nóng rát/iu);
  expect(next.options).toContain('Cùng một vùng da sưng, đau và nóng khi chạm vào');
  expect(generate).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledTimes(1);

  const secondVisit = await run(state, messages);
  expect(secondVisit.question).toBe(first.question);
  expect(generate).toHaveBeenCalledTimes(approved ? 1 : 2);

  if (approved) {
    const confirmed = await run(first._adaptiveState, [...messages, {
      step: first.step, question: first.question, answer: 'Tay hoặc chân sưng đau kèm khó thở cùng lúc',
    }]);
    expect(confirmed.isDone).toBe(true);
    expect(confirmed.severity).toBe('emergency');

    const skinIntake = { ...intake, choices: intake.choices.filter(c => c.region === 'skin') };
    delete skinIntake.symptomGroups;
    const skinState = { ...state, compact: { ...state.compact, questions: [skinIntake] } };
    const skinMessage = { ...messages[0], answer: skinIntake.choices.map(c => c.label).join(', ') };
    const skinOnly = await run(skinState, [skinMessage], ['skin']);
    expect(skinOnly.question).toBe(next.question);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
  }
});

test.each([
  ['vi', 'Đau hoặc tức ngực', 'Không có'],
  ['vi', 'Khó thở', 'Không có'],
  ['en', 'Shortness of breath', 'None'],
])('the %s intake answer %s reaches a safety question before AI classification', async (lang, symptom, none) => {
  const f = flow({ lang, bodyLocations: ['chest'], healthContext: {}, useSystemQuestions: true });
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify({
    field: 'symptoms', question: lang === 'en' ? 'What are you experiencing?' : 'Ở vùng ngực, chú đang khó chịu thế nào?',
    options: [
      { id: 'reported_symptom', label: symptom },
      { id: 'palpitations', label: lang === 'en' ? 'Palpitations' : 'Hồi hộp' },
      { id: 'wheeze', label: lang === 'en' ? 'Wheezing' : 'Thở khò khè' },
      { id: 'cough', label: lang === 'en' ? 'Cough' : 'Ho' },
    ],
  }) }).mockResolvedValueOnce({ content: JSON.stringify({ valid: true, followups: [] }) });
  classifySymptomSeverity.mockResolvedValue({ severity: 'emergency' });
  try {
    const first = await f.advance();
    expect(first.options).toContain(symptom);
    const warnings = await f.advance(symptom);
    expect(warnings.step).toBe('compact_red_flags');
    expect(warnings.questionSource).toBe('system');
    expect(warnings.safetyNotice).toBeUndefined();
    const priority = symptom === 'Đau hoặc tức ngực' ? 'cardiorespiratory_chest_pressure' : 'cardiorespiratory_hard_to_breathe';
    expect(f.label(priority)).toBeTruthy();
    expect(classifySymptomSeverity).not.toHaveBeenCalled();
    expect(generateConclusion).not.toHaveBeenCalled();
  } finally {
    classifySymptomSeverity.mockResolvedValue({ severity: 'mild' });
  }
  await expect(f.advance(none)).resolves.toMatchObject({ isDone: false });
  expect(classifySymptomSeverity).toHaveBeenCalledWith(
    expect.stringMatching(lang === 'vi' ? /trả lời không có/u : /reported none/u),
    expect.any(Object), { bounded: true }
  );
});

test('a positive priority warning stops the interview without waiting for model output', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Question generation unavailable'));
  const f = flow({ bodyLocations: ['chest'], healthContext: {}, useSystemQuestions: true });
  await f.advance();
  const warnings = await f.advance('Khó thở');
  const difficulty = f.label('cardiorespiratory_hard_to_breathe');
  expect(warnings.options).toContain(difficulty);
  await expect(f.advance(difficulty)).resolves.toMatchObject({
    isDone: true, severity: 'emergency', needsFamilyAlert: true, recommendation: expect.stringContaining('115'),
  });
  expect(classifySymptomSeverity).not.toHaveBeenCalled();
  expect(generateConclusion).not.toHaveBeenCalled();
});

test.each([
  [{}, false],
  [{ evidenceQuote: 'Tôi không nuốt nổi nước bọt', evidenceTiming: 'historical' }, false],
  [{ evidenceQuote: 'Tôi không nuốt nổi nước bọt', evidenceTiming: 'current' }, true],
])('an AI emergency label requires a grounded current or recent report (%j)', async (evidence, supported) => {
  const f = flow({ bodyLocations: ['whole_body'], healthContext: {}, useSystemQuestions: true });
  const answer = 'Tôi không nuốt nổi nước bọt';
  expect(await f.advance()).toMatchObject({ step: 'compact_symptoms' });
  classifySymptomSeverity.mockResolvedValueOnce({ severity: 'emergency', ...evidence });
  const next = await f.advance(answer);
  expect(next.isDone).toBe(supported);
  if (supported) expect(next.severity).toBe('emergency');
  else expect(next.step).toMatch(/^compact_red_flags/u);
});

test('an uncertain reply receives one focused clarification before the interview moves on', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Question generation unavailable'));
  const f = flow({ bodyLocations: ['chest'], healthContext: {}, useSystemQuestions: true });
  await f.advance();
  const first = await f.advance('Khó thở');
  const clarify = await f.advance('Không rõ');
  expect(clarify.isDone).toBe(false);
  expect(clarify.step).toMatch(/^compact_red_flags_q/u);
  expect(clarify.question).not.toBe(first.question);
  expect(clarify.options).toEqual(first.options);

  const next = await f.advance('Không rõ');
  expect(next.isDone).toBe(false);
  expect(next.options).not.toEqual(clarify.options);
  expect(f.state.compact.coverage.warningAnswers).toContainEqual(expect.objectContaining({
    status: 'unknown', clarified: true,
  }));
});

test('separate chest, headache and breathing choices are screened before co-occurrence is confirmed', async () => {
  const options = ['Đau hoặc tức ngực', 'Đau đầu', 'Khó thở'];
  const firstQuestion = {
    step: 'compact_symptoms', field: 'symptoms', question: 'Bạn đang khó chịu như thế nào?',
    choices: options.map((label, i) => ({ id: `symptom_${i}`, label, region: i === 1 ? 'head' : 'chest' })),
    origin: 'system', preparedIntake: true, layout: 'eight_groups',
  };
  const input = {
    assessmentVersion: 3, interviewLayout: 'eight_groups', useSystemQuestions: true,
    phase: 'initial', status: 'tired', profile: {}, healthContext: {}, lang: 'vi',
    bodyLocations: ['head', 'chest'],
    adaptiveState: { version: 1, sources: [], questions: [], compact: {
      version: 2, layout: 'eight_groups', questions: [firstQuestion],
    } },
    previousAnswers: [{ step: firstQuestion.step, question: firstQuestion.question, answer: options.join(', ') }],
  };
  let next = await getNextTriageQuestion(input);
  expect(next).toMatchObject({ isDone: false, step: 'compact_red_flags', questionSource: 'system' });
  expect(classifySymptomSeverity).not.toHaveBeenCalled();
  const coexist = next._adaptiveState.compact.questions.at(-1).choices
    .find((choice) => choice.id === 'cardiorespiratory_pain_with_breathing');
  expect(coexist.label).toContain('cùng lúc');
  const danger = await getNextTriageQuestion({
    ...input, adaptiveState: next._adaptiveState,
    previousAnswers: [...input.previousAnswers, { step: next.step, question: next.question, answer: coexist.label }],
  });
  expect(danger).toMatchObject({ isDone: true, severity: 'emergency' });

  const seenWarnings = [];
  const history = [...input.previousAnswers];
  const groups = [];
  for (let batch = 0; batch < 10 && next.step.startsWith('compact_red_flags'); batch++) {
    const offered = next._adaptiveState.compact.questions.at(-1);
    expect(offered.choices.length).toBeLessThanOrEqual(6);
    expect(new Set(offered.choices.map(choice => choice.warningGroup)).size).toBe(1);
    groups.push(offered.warningGroup);
    seenWarnings.push(...offered.choices.map((choice) => choice.label));
    history.push({ step: next.step, question: next.question, answer: 'Không có' });
    next = await getNextTriageQuestion({ ...input, adaptiveState: next._adaptiveState, previousAnswers: history });
  }
  expect(next).toMatchObject({ isDone: false, step: 'compact_impact' });
  expect(groups.slice(0, 2)).toEqual(['breathing', 'chest']);
  expect(seenWarnings.filter((label) => /đau .*khó thở/iu.test(label))).toEqual([coexist.label]);
  expect(new Set(seenWarnings).size).toBe(seenWarnings.length);
  history.push({ step: next.step, question: next.question, answer: next.options[0] });
  await expect(getNextTriageQuestion({ ...input, adaptiveState: next._adaptiveState, previousAnswers: history }))
    .resolves.toMatchObject({ isDone: false, step: 'compact_timeline' });

  const explicit = await getNextTriageQuestion({
    ...input,
    previousAnswers: [{ ...input.previousAnswers[0], answer: 'Tôi đang tức ngực kèm khó thở' }],
  });
  expect(explicit).toMatchObject({ severity: 'emergency', isDone: true });
});

test('a short typed chest complaint opens the safety screen when AI is unavailable', async () => {
  callTextAi.mockRejectedValue(new Error('Provider offline'));
  const f = flow({ bodyLocations: ['chest'], healthContext: {}, useSystemQuestions: true });
  const symptom = 'Đau và tức ngực';
  expect((await f.advance()).options).not.toContain(symptom);
  const calls = callTextAi.mock.calls.length;
  await expect(f.advance(symptom)).resolves.toMatchObject({
    isDone: false, step: 'compact_red_flags', questionSource: 'system',
  });
  expect(callTextAi).toHaveBeenCalledTimes(calls);
  expect(classifySymptomSeverity).not.toHaveBeenCalled();
});

test.each([['mental and head', ['mental', 'head']], ['all areas', BODY_LOCATIONS]])(
  'an empty library waits for the reviewed %s intake with four choices for every area', async (_name, areas) => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const f = flow({ bodyLocations: areas, healthContext: {}, useSystemQuestions: true, pool });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const menu = fallbackRegions(areas, 'vi', { honorific: 'chú', Honorific: 'Chú', selfRef: 'cháu' });
    callTextAi.mockImplementation(async params => {
      if (params.system.startsWith('Review')) return { content: '{"valid":true,"followups":[]}' };
      await pending;
      return { content: JSON.stringify({
        field: 'symptoms', question: 'Hôm nay chú thấy khó chịu như thế nào?', options: menu.choices,
        region_questions: Object.fromEntries(menu.symptomGroups.map(({ key, label }) => [key, label])),
      }) };
    });
    let finished = false;
    const firstPromise = f.advance().then(result => { finished = true; return result; });
    await new Promise(resolve => setImmediate(resolve));
    try {
      expect(finished).toBe(false);
      expect(callTextAi).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
    const first = await firstPromise;
    expect(first.questionSource).toBe('ai');
    expect(first.optionsGrouped.map(({ key, items }) => [key, items.length]))
      .toEqual([...areas.map(area => [area, 4]), ['other', 2]]);
    expect(callTextAi).toHaveBeenCalledTimes(2);
  }
);

test('an older empty mental fallback restores its choices without changing the already-offered question', async () => {
  const f = flow({ bodyLocations: ['mental'], healthContext: {} });
  callTextAi.mockRejectedValue(new Error('Synthetic reviewer unavailable'));
  const first = await f.advance();
  const adaptiveState = f.state;
  adaptiveState.compact.questions[0].question = 'Chú đang thấy khó chịu như thế nào?';
  adaptiveState.compact.questions[0].choices = [];
  callTextAi.mockClear();

  const resumed = await getNextTriageQuestion({ ...f.input, previousAnswers: [], adaptiveState });
  expect(resumed.question).toBe('Chú đang thấy khó chịu như thế nào?');
  expect(resumed.options).toEqual(first.options);
  expect(callTextAi).not.toHaveBeenCalled();
});

test('a polling client loads all selected area questions with one generation and one review', async () => {
  const defaultAi = callTextAi.getMockImplementation();
  callTextAi.mockImplementation(params => {
    const context = JSON.parse(params.prompt).CONTEXT;
    if (!params.system.startsWith('You generate ONE') || !context.symptom_regions) return defaultAi(params);
    expect(context.symptom_regions).toEqual(['mental', 'head']);
    return { content: JSON.stringify({ field: 'symptoms', question: 'Hôm nay chú thấy khó chịu như thế nào?',
      region_questions: { mental: 'Giấc ngủ của chú dạo này thế nào?', head: 'Chú thấy khó chịu thế nào ở đầu?' },
      options: [{ ...mentalReplies[0], label: 'Nằm lâu mới ngủ được' }, ...mentalReplies.slice(1), ...headReplies],
    }) };
  });
  const f = flow({ bodyLocations: ['mental', 'head'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();
  expect(first.questionSource).toBe('ai');
  expect(first.optionsGrouped).toEqual([
    { key: 'mental', label: 'Giấc ngủ của chú dạo này thế nào?', icon: '', regionLabel: 'Tinh thần', items: ['Nằm lâu mới ngủ được', 'Buồn bã', 'Căng thẳng', 'Khó tập trung'] },
    { key: 'head', label: 'Chú thấy khó chịu thế nào ở đầu?', icon: '', regionLabel: 'Đầu', items: headReplies.map(c => c.label) },
    { key: 'other', label: '', icon: '', items: ['Không rõ', 'Khác, nhập hoặc nói câu trả lời'] },
  ]);
  expect(first.requiredOptionGroups).toEqual([]);
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(callTextAi.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
  expect(callTextAi.mock.calls[0][0].signal).toBe(callTextAi.mock.calls[1][0].signal);

  const second = await f.advance('Nằm lâu mới ngủ được, Đau đầu');
  expect(second).toMatchObject({ step: 'compact_red_flags', questionSource: 'system' });
  const concerns = f.state.compact.coverage.concerns.map(({ label, region }) => [label, region]);
  expect(concerns).toEqual([['Nằm lâu mới ngủ được', 'mental'], ['Đau đầu', 'head']]);
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('a failed regional batch returns the same groups with backend suggestions', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Synthetic group generation failure'));
  const f = flow({ bodyLocations: ['head', 'mental'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();
  expect(first.questionSource).toBe('fallback');
  expect(first.optionsGrouped[0]).toMatchObject({ key: 'head', items: expect.arrayContaining(['Đau đầu']) });
  expect(first.optionsGrouped[1]).toMatchObject({ key: 'mental', items: expect.arrayContaining(['Khó ngủ']) });
  expect(first.options.at(-1)).toBe(first.freeTextOption);
  expect(callTextAi).toHaveBeenCalledTimes(1);
});

test('uncertainty about the head keeps the exact chest choices and their safety screen', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Synthetic provider outage'));
  const f = flow({ bodyLocations: ['head', 'chest'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();
  expect(first.optionsGrouped.find(group => group.key === 'head').regionLabel).toBe('Đầu');
  expect(first.optionsGrouped.find(group => group.key === 'chest').items)
    .toEqual(expect.arrayContaining(['Đau ngực', 'Khó thở']));

  const safety = await f.advance('Đau ngực, Khó thở\nĐầu: Không rõ');
  expect(safety).toMatchObject({ step: 'compact_red_flags', isDone: false, questionSource: 'system' });
  expect(f.state.compact.coverage.concerns.map(({ label, region }) => [label, region]))
    .toEqual([['Khó thở', 'chest'], ['Đau ngực', 'chest']]);
  expect(callTextAi).toHaveBeenCalledTimes(1);
  expect(classifySymptomSeverity).not.toHaveBeenCalled();
});

test('a sparse pack cannot skip generation and escape choices cannot make up the minimum', async () => {
  const regionQuestions = { head: 'Ở đầu chú thấy thế nào?', chest: 'Ở ngực chú thấy thế nào?' };
  const chest = [
    { id: 'chest_pain', label: 'Đau hoặc tức ngực', region: 'chest' },
    { id: 'shortness_of_breath', label: 'Khó thở', region: 'chest' },
    { id: 'cough', label: 'Ho', region: 'chest' },
    { id: 'palpitations', label: 'Hồi hộp', region: 'chest' },
  ];
  const row = {
    area_keys: ['head', 'chest'],
    pack: {
      first: { field: 'symptoms', question: 'Hôm nay chú đang thấy thế nào?', origin: 'ai',
        choices: [...headReplies.slice(0, 2), ...chest.slice(0, 2)],
        symptomGroups: Object.entries(regionQuestions).map(([key, label]) => ({ key, label })) },
      preparedFollowups: [],
    },
  };
  const pool = { query: jest.fn(async sql => ({ rows: sql.startsWith('SELECT') ? [row] : [] })) };
  const payload = options => ({ content: JSON.stringify({
    field: 'symptoms', question: 'Hôm nay chú thấy khó chịu gì?', region_questions: regionQuestions, options,
  }) });
  callTextAi.mockResolvedValueOnce(payload([...headReplies, ...chest.slice(0, 2),
    { id: 'unknown', label: 'Không rõ', region: 'chest' }, { id: 'other', label: 'Khác', region: 'chest' }]))
    .mockResolvedValueOnce(payload([...headReplies, ...chest]))
    .mockResolvedValueOnce({ content: '{"valid":true,"followups":[]}' });

  const f = flow({ pool, bodyLocations: ['head', 'chest'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();

  expect(first.questionSource).toBe('ai');
  expect(first.optionsGrouped.map(({ key, items }) => [key, items])).toEqual([
    ['head', headReplies.map(c => c.label)],
    ['chest', chest.map(c => c.label)],
    ['other', ['Không rõ', 'Khác, nhập hoặc nói câu trả lời']],
  ]);
  expect(pool.query.mock.calls[0][0]).toContain('area_keys = $5');
  expect(pool.query.mock.calls[1][0]).toMatch(/cardinality\(area_keys\) = 1/u);
  expect(pool.query.mock.calls[2][0]).toMatch(/^INSERT/u);
  expect(row.pack.first.choices).toHaveLength(4);
  expect(callTextAi).toHaveBeenCalledTimes(3);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).CORRECTION).toContain('4 distinct');

  await f.advance('Mờ mắt, Hồi hộp');
  expect(f.state.compact.coverage.concerns.map(({ label, region }) => [label, region]))
    .toEqual([['Mờ mắt', 'head'], ['Hồi hộp', 'chest']]);
});

test('the batch prepares more than four symptom branches within one shared five-minute budget', async () => {
  const firstOptions = [...headReplies, ...mentalReplies];
  const choices = (items) => items.map(([id, label]) => ({ id, label }));
  const details = [
    ['Đau âm ỉ', 'Đau nhói'], ['Mọi vật quay tròn', 'Đi đứng không vững'], ['Mờ khi nhìn xa', 'Mờ khi nhìn gần'], ['Nghe tiếng vo vo', 'Nghe tiếng rít cao'],
    ['Nằm lâu mới ngủ được', 'Hay thức giấc giữa đêm'], ['Dễ muốn khóc', 'Cảm thấy trống rỗng'],
    ['Đầu óc khó thư giãn', 'Cảm thấy bồn chồn'], ['Dễ bị phân tâm', 'Khó theo dõi cuộc trò chuyện'],
  ];
  const followups = [
    { field: 'impact', question: 'Sinh hoạt trong ngày của chú thay đổi thế nào?', options: choices(options.impact) },
    { field: 'source', question: 'Trước khi thấy khó chịu, chú nhớ việc gì đã thay đổi?', options: choices(options.source) },
    { field: 'associated', question: 'Chú còn nhận thấy thay đổi nào khác?', options: choices(options.associated) },
    ...firstOptions.map((symptom, i) => ({
      field: 'character', symptom_id: symptom.id,
      question: `Chú thấy biểu hiện ${symptom.label.toLowerCase()} giống mô tả nào dưới đây?`,
      options: choices(details[i].map((label, index) => [`detail_${index + 1}`, label])),
    })),
  ];
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify({
    field: 'symptoms', question: 'Hôm nay chú thấy khó chịu thế nào?',
    region_questions: { head: 'Vùng đầu của chú khó chịu thế nào?', mental: 'Tinh thần hoặc giấc ngủ của chú ra sao?' },
    options: firstOptions, followups,
  }) }).mockResolvedValueOnce({ content: JSON.stringify({
    valid: true,
    followups: followups.map(item => ({ key: item.symptom_id ? `character:${item.symptom_id}` : item.field, valid: true })),
  }) });
  const timeout = jest.spyOn(AbortSignal, 'timeout');
  try {
    const f = flow({ bodyLocations: ['head', 'mental'], healthContext: {}, useSystemQuestions: true });
    await f.advance();
    expect(timeout).toHaveBeenCalledWith(300_000);
    expect(f.state.compact.preparedFollowups).toHaveLength(11);
    expect(f.offered().preparedDetailIds).toEqual(firstOptions.map(choice => choice.id));
    const [generation, review] = callTextAi.mock.calls.map(([request]) => request);
    expect(generation.timeoutMs).toBe(300_000);
    expect(review.timeoutMs).toBe(300_000);
    expect(generation.signal).toBe(review.signal);
  } finally {
    timeout.mockRestore();
  }
});

test('the live interview entry point learns a reusable set without putting private context into it', async () => {
  let row;
  const pool = { query: jest.fn(async (sql, params) => {
    if (sql.startsWith('INSERT')) {
      row = { area_keys: params[4], pack: JSON.parse(params[5]) };
      return { rows: [] };
    }
    return { rows: row ? [row] : [] };
  }) };
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify({
    field: 'symptoms', question: 'Ở vùng đầu, chú đang khó chịu thế nào?',
    options: headReplies,
  }) }).mockResolvedValueOnce({ content: JSON.stringify({ valid: true, followups: [] }) });
  const f = flow({
    pool, bodyLocations: ['head'], healthContext: {
      patientContext: { markdown: 'private-memory-marker' },
      medical_conditions: ['private-condition-marker'],
    }, useSystemQuestions: true,
  });
  const first = await f.advance();
  expect(first.questionSource).toBe('ai');
  expect(row.area_keys).toEqual(['head']);
  const prompt = JSON.parse(callTextAi.mock.calls[0][0].prompt).CONTEXT;
  expect(prompt.addressing).toEqual({ honorific: 'chú', selfRef: 'cháu' });
  expect(prompt).not.toHaveProperty('age');
  expect(JSON.stringify(callTextAi.mock.calls.map(([request]) => request.prompt))).not.toContain('private-');
  const other = flow({ pool, bodyLocations: ['head'], useSystemQuestions: true });
  expect(await other.advance()).toMatchObject({
    questionSource: 'ai', question: row.pack.first.question, options: expect.arrayContaining(['Đau đầu', 'Chóng mặt']),
  });
  expect((await getNextTriageQuestion({ ...f.input, adaptiveState: f.state, previousAnswers: [] })).question).toBe(first.question);
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('a batch outage still offers symptom-specific detail questions without another AI call', async () => {
  callTextAi.mockRejectedValueOnce(new Error('Synthetic question generation outage'));
  const f = flow({ bodyLocations: ['head', 'mental'], healthContext: {}, useSystemQuestions: true });
  const assessment = await f.finish(q => ({
    symptoms: 'Đau đầu, Khó ngủ',
    character: 'Đau đầu: Đau âm ỉ, Khó ngủ: Hay thức giấc giữa đêm',
    source: 'Không có',
  })[q.field]);

  const detailsQuestion = f.seen.find(q => q.step === 'compact_character');
  expect(detailsQuestion).toMatchObject({
    questionSource: 'system',
    options: expect.arrayContaining(['Đau đầu: Đau âm ỉ', 'Khó ngủ: Hay thức giấc giữa đêm']),
  });
  expect(assessment.concerns.find(c => c.label === 'Khó ngủ').facts.character.value).toBe('Hay thức giấc giữa đêm');
  expect(callTextAi).toHaveBeenCalledTimes(1);
});

test.each([
  ['Buồn, chán hoặc mất hứng thú, Căng thẳng hoặc lo lắng', false],
  ['Buồn, chán hoặc mất hứng thú, Có nôn', true],
])('warning choices follow affirmative reports: %s', async (answer, vomiting) => {
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify({
    field: 'symptoms',
    question: 'Về tinh thần, chú đang thấy khó chịu thế nào?',
    options: [
      { id: 'low_mood', label: 'Buồn, chán hoặc mất hứng thú' },
      { id: 'stress', label: 'Căng thẳng hoặc lo lắng' },
      { id: 'vomiting', label: 'Có nôn' },
      { id: 'sleep', label: 'Khó ngủ' },
    ],
  }) });
  const f = flow({ bodyLocations: ['mental'], healthContext: {}, useSystemQuestions: true });
  await f.advance();
  const warnings = await f.advance(answer);
  expect(warnings.step).toBe('compact_red_flags');
  expect(warnings.options).toContain('Có ý nghĩ tự làm hại bản thân hoặc tự tử');
  expect(warnings.options.some(option => /nôn ra máu/iu.test(option))).toBe(vomiting);
  expect(warnings.options.some(option => /ho ra máu/iu.test(option))).toBe(false);
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('one reviewed batch supplies the later questions across serialized requests', async () => {
  const content = (value) => ({ content: JSON.stringify(value) });
  const choices = (items) => items.map(([id, label]) => ({ id, label }));
  const followups = [
    { field: 'impact', question: 'Đau đầu ảnh hưởng đến sinh hoạt của chú thế nào?',
      options: choices(options.impact.slice(0, 2)) },
    { field: 'character', symptom_id: 'headache', question: 'Cơn đau đầu của chú có cảm giác thế nào?',
      options: choices([['dull', 'Đau âm ỉ'], ['throbbing', 'Đau theo nhịp đập']]) },
    { field: 'source', question: 'Trước lúc đau đầu, chú có để ý thay đổi nào sau đây không?',
      options: choices(options.source) },
    { field: 'associated', question: 'Ngoài đau đầu, chú còn cảm thấy gì khác?',
      options: choices([['light', 'Khó chịu khi nhìn ánh sáng'], ['nausea', 'Buồn nôn']]) },
  ];
  callTextAi.mockResolvedValueOnce(content({
    field: 'symptoms', question: 'Ở vùng đầu, chú thấy khó chịu thế nào?',
    options: headReplies, followups,
  })).mockResolvedValueOnce(content({
    valid: true,
    followups: [
      { key: 'impact', valid: true },
      { key: 'character:headache', valid: true },
      { key: 'source', valid: true },
      { key: 'associated', valid: true },
    ],
  }));
  const f = flow({ bodyLocations: ['head'], healthContext: {}, useSystemQuestions: true });
  await f.advance();
  expect(f.state.compact.questions).toHaveLength(1);
  expect(f.state.compact.preparedFollowups).toHaveLength(4);
  await f.finish(q => ({ symptoms: 'Đau đầu', character: 'Đau âm ỉ' })[q.field]);
  for (const item of followups)
    expect(f.seen).toContainEqual(expect.objectContaining({ question: item.question, questionSource: 'ai' }));
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test.each([false, true])('prepared answers depend on the symptoms actually selected, headache=%s', async (headache) => {
  const asReply = value => ({ content: JSON.stringify(value) });
  const choice = (id, label, symptomId) => ({
    id, label, ...(symptomId ? { symptom_ids: [symptomId] } : {}),
  });
  callTextAi.mockResolvedValueOnce(asReply({
    field: 'symptoms', question: 'Chú đang thấy khó chịu thế nào?',
    region_questions: { head: 'Ở vùng đầu, chú thấy có biểu hiện nào?', mental: 'Giấc ngủ và tinh thần của chú thế nào?' },
    options: [...headReplies, ...mentalReplies],
    followups: [
      { field: 'impact', question: 'Việc sinh hoạt của chú có thay đổi gì?',
        options: [
          choice('normal', 'Vẫn sinh hoạt bình thường'),
          choice('head_pause', 'Phải dừng việc đang làm', 'headache'),
          choice('sleep_focus', 'Khó tập trung vào ban ngày', 'sleep'),
        ].map(c => ({ ...c, impact_code: c.id === 'normal' ? 'normal' : 'slowed' })) },
      { field: 'character', symptom_id: 'headache', question: 'Cơn đau đầu của chú có cảm giác thế nào?',
        options: [choice('dull', 'Đau âm ỉ'), choice('pulsing', 'Đau theo nhịp đập')] },
      { field: 'character', symptom_id: 'sleep', question: 'Chú khó ngủ theo kiểu nào?',
        options: [choice('fall_asleep', 'Nằm lâu mới ngủ được'), choice('wake', 'Hay thức giấc giữa đêm')] },
      { field: 'source', question: 'Trước khi thấy khó chịu, chú có nhớ thay đổi nào gần đây?',
        options: [
          choice('environment', 'Giờ đi ngủ thay đổi', 'sleep'),
          choice('nutrition', 'Gần đây uống cà phê muộn hơn', 'sleep'),
          choice('activity', 'Mới va đầu vào vật gì đó', 'headache'),
        ] },
    ],
  })).mockResolvedValueOnce(asReply({
    valid: true, followups: [
      { key: 'impact', valid: true, impact_codes: [
        { id: 'normal', code: 'normal' }, { id: 'head_pause', code: 'slowed' }, { id: 'sleep_focus', code: 'slowed' },
      ] },
      { key: 'character:headache', valid: true },
      { key: 'character:sleep', valid: true },
      { key: 'source', valid: true },
    ],
  }));
  const f = flow({ bodyLocations: ['head', 'mental'], healthContext: {}, useSystemQuestions: true });
  await f.advance();
  const detailReply = headache ? 'Đau đầu: Đau theo nhịp đập, Khó ngủ: Nằm lâu mới ngủ được' : 'Nằm lâu mới ngủ được';
  const assessment = await f.finish(q => ({
    symptoms: headache ? 'Đau đầu, Khó ngủ' : 'Khó ngủ',
    character: detailReply,
    source: 'Không có',
  })[q.field]);
  const impact = f.seen.find(q => q.step === 'compact_impact');
  expect(impact.options).toContain('Khó tập trung vào ban ngày');
  expect(impact.options.includes('Phải dừng việc đang làm')).toBe(headache);
  const source = f.seen.find(q => q.step === 'compact_source');
  expect(source.questionSource).toBe('ai');
  expect(source.options).toContain('Giờ đi ngủ thay đổi');
  expect(source.options.includes('Mới va đầu vào vật gì đó')).toBe(headache);
  expect(f.seen.filter(q => q.step.startsWith('compact_character'))).toHaveLength(1);
  expect(assessment.concerns.find(c => c.label === 'Khó ngủ').facts.character.value).toBe('Nằm lâu mới ngủ được');
  if (headache) expect(assessment.concerns.find(c => c.label === 'Đau đầu').facts.character.value).toBe('Đau theo nhịp đập');
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('eight primary groups complete a clear chronic-condition check-in without losing source screening', async () => {
  const f = flow();
  const stages = [];
  generateConclusion.mockImplementationOnce(async () => {
    expect(stages.at(-1)).toBe('generating_conclusion');
    return { summary: 'Recorded', recommendation: 'Monitor' };
  });
  const assessment = await withCheckinAiWait(() => f.finish(), async () => {}, stage => stages.push(stage));
  expect(stages.filter(stage => stage === 'generating_conclusion')).toHaveLength(1);
  expect(f.previousAnswers.map(a => a.step)).toEqual(['compact_symptoms', 'compact_red_flags', 'compact_impact', 'compact_timeline', 'compact_character', 'compact_clinical_context', 'compact_source', 'compact_associated']);
  expect(assessment).toMatchObject({ complete: true, causeIsUnconfirmed: true });
  expect(assessment.missing).toEqual([]);
  expect(assessment.concerns[0].facts).toMatchObject({ onset: { value: 'Từ 3 đến dưới 7 ngày' }, progression: { code: 'same' } });
  expect(f.seen.map(q => q.questionGroup.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(f.seen.every(q => q.questionProgress.total === 8)).toBe(true);
  const timeline = f.seen.find(q => q.step === 'compact_timeline');
  expect(timeline.requiredOptionGroups.map(g => g.length)).toEqual([4, 3]);
  expect(timeline.multiSelect).toBe(true);
});

test('generic measurement statuses have a different group key from the free-answer escape group',async()=>{
 const f=flow({healthContext:{medical_conditions:['Suy giáp']}});
 await f.finish(q=>q.field==='clinical_context'
  ? [f.label('medication_as_planned'),f.label('other_not_measured')].filter(Boolean).join(', ') : undefined);
 const clinical=f.seen.find(q=>q.step==='compact_clinical_context');
 expect(clinical.optionsGrouped.map(g=>g.key)).toEqual(['medication_today','other_measurements','other']);
 const readings=clinical.optionsGrouped.find(g=>g.key==='other_measurements');
 expect(readings.items.length).toBe(3);
 expect(clinical.requiredOptionGroups).toContainEqual(readings.items);
});

test('a positive associated-context choice does not reopen every primary-question group', async () => {
  const f = flow();
  const assessment = await f.finish(q => q.field === 'associated' ? q.choices.find(c => c.id === 'sleep').label : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(assessment.concerns).toHaveLength(1);
  expect(assessment.global.associated.value).toContain('Khó ngủ');
});

test('confirmed blood pressure and glucose are captured in the same clinical question with exact evidence', async () => {
  const f = flow();
  const assessment = await f.finish(q => q.field === 'clinical_context'
    ? [f.label('medication_as_planned'), f.label('huyet_ap_reading_available'), f.label('duong_huyet_reading_available'),
      'Huyết áp hôm nay 123/78 mmHg', 'Đường huyết hôm nay 108 mg/dL'].join(', ') : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(f.seen.some(q => q.step.startsWith('compact_measurements'))).toBe(false);
  expect(reportedMeasurements(assessment)).toEqual(expect.arrayContaining([
    expect.objectContaining({ loai: 'huyet_ap', gia_tri: '123/78', don_vi: 'mmHg', source: 'user_report' }),
    expect.objectContaining({ loai: 'duong_huyet', gia_tri: '108', don_vi: 'mg/dL', source: 'user_report' }),
  ]));
  expect(assessment.measurementReplies.duong_huyet.parts[0].evidence.quote).toBe('Đường huyết hôm nay 108 mg/dL');
});

test('explicit mmol/L remains mmol/L and is never relabelled mg/dL', async () => {
  const f = flow();
  const assessment = await f.finish(q => q.field === 'clinical_context'
    ? [f.label('medication_as_planned'), f.label('huyet_ap_not_measured'), f.label('duong_huyet_reading_available'), 'Đường huyết hôm nay 6.2 mmol/L'].join(', ') : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(reportedMeasurements(assessment)).toEqual([expect.objectContaining({ loai: 'duong_huyet', gia_tri: '6.2', don_vi: 'mmol/L' })]);
  expect(assessment.measurements.huyet_ap.code).toBe('not_measured');
});

test('an older patient can report forgotten readings without guessing numbers or losing medication status', async () => {
  const f = flow();
  const assessment = await f.finish(q => q.field === 'clinical_context'
    ? ['medication_as_planned', 'huyet_ap_reading_unknown', 'duong_huyet_reading_unknown'].map(f.label).join(', ') : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(assessment.measurements.huyet_ap).toMatchObject({ status: 'unknown', code: 'reading_unknown' });
  expect(assessment.measurements.duong_huyet).toMatchObject({ status: 'unknown', code: 'reading_unknown' });
  expect(assessment.global.medication_today.code).toBe('medication_as_planned');
  expect(reportedMeasurements(assessment)).toEqual([]);
  expect(f.seen.some(q => q.step.startsWith('compact_measurements'))).toBe(false);
});

test('forgotten medication status does not discard remembered readings or become a missed dose', async () => {
  const f = flow();
  const assessment = await f.finish(q => q.field === 'clinical_context'
    ? ['medication_unknown', 'huyet_ap_reading_available', 'duong_huyet_reading_available'].map(f.label).concat([
      'Huyết áp hôm nay 123/78 mmHg', 'Đường huyết hôm nay 108 mg/dL']).join(', ') : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(assessment.global.medication_today).toMatchObject({ status: 'unknown', code: 'medication_unknown' });
  expect(reportedMeasurements(assessment)).toHaveLength(2);
});

test('today’s logged readings are reused and only the medication subsection remains', async () => {
  const f = flow({ healthContext: { medical_conditions: ['Tăng huyết áp', 'Tiểu đường'],
    recentBP: [{ systolic: 121, diastolic: 79, occurred_at: new Date().toISOString() }],
    recentGlucose: [{ value: 104, unit: 'mg/dL', occurred_at: new Date().toISOString() }],
  } });
  await f.finish();
  const clinical = f.seen.find(q => q.step === 'compact_clinical_context');
  expect(clinical.optionsGrouped.map(g => g.key)).toEqual(['medication_today', 'other']);
  expect(clinical.measurementInputs).toBeUndefined();
  expect(f.previousAnswers).toHaveLength(8);
});

test('multiple complaints share core groups while different timelines remain attributed', async () => {
  extractExtra = c => c.field === 'timeline' ? { facts: c.concerns.flatMap((concern, i) => [
    { concern_id: concern.id, field: 'onset', value: i ? 'từ hôm qua' : 'từ sáng nay', quote: i ? 'từ hôm qua' : 'từ sáng nay', answer_index: c.answer_index },
    { concern_id: concern.id, field: 'progression', value: i ? 'đỡ dần' : 'vẫn như cũ', quote: i ? 'đỡ dần' : 'vẫn như cũ', code: i ? 'better' : 'same', answer_index: c.answer_index },
  ]) } : {};
  const f = flow();
  const assessment = await f.finish(q => q.field === 'symptoms' ? 'Sưng khớp, Tê tay chân'
    : q.field === 'timeline' ? 'Sưng khớp từ sáng nay vẫn như cũ; Tê tay chân từ hôm qua đỡ dần'
      : q.field === 'character' ? 'Sưng khớp ở gối phải căng tức; Tê tay chân ở ngón tay trái châm chích' : undefined);
  expect(f.previousAnswers.length).toBeLessThanOrEqual(9);
  expect(assessment.concerns.map(c => c.facts.onset.value)).toEqual(['từ sáng nay', 'từ hôm qua']);
  expect(assessment.concerns.map(c => c.facts.progression.code)).toEqual(['same', 'better']);
  expect(assessment.concerns[0].facts.character.value).not.toContain('ngón tay trái');
  expect(assessment.concerns[1].facts.character.value).not.toContain('gối phải');
  const warning = f.seen.find(q => q.step === 'compact_red_flags');
  expect(warning.options.length).toBeGreaterThan(6);
  const warningQuestions = f.state.compact.questions.filter(q => q.field === 'red_flags');
  expect(warningQuestions.every(q => q.choices.length <= 6)).toBe(true);
  expect(new Set(warningQuestions.flatMap(q => q.warningKeys)).size).toBe(assessment.warnings.flatMap(w => w.keys).length);
  expect(f.seen.find(q => q.step === 'compact_timeline').freeTextOption).toContain('mỗi triệu chứng khác nhau');
});

test('an unclear timeline triggers a focused clarification rather than pretending eight answers are sufficient', async () => {
  const f = flow();
  await f.advance(); await f.advance('Sưng khớp'); await f.advance('Không có'); await f.advance(f.label('normal'));
  const q = await f.advance('Tôi đang cầm điện thoại');
  expect(q.step).toMatch(/^compact_timeline_q/u);
  expect(f.state.compact.coverage.concerns[0].facts.onset.status).toBe('unresolved');
  expect(generateConclusion).not.toHaveBeenCalled();
});

test('uncertain sensation is not re-asked and does not erase an answerable location in the complete eight-group flow', async () => {
  details = ['character', 'location'];
  const provider = callTextAi.getMockImplementation();
  callTextAi.mockImplementation(async params => {
    const c = JSON.parse(params.prompt).CONTEXT;
    if (params.system.startsWith('You generate ONE') && c.field === 'character' && c.answer_contract?.focus === 'location')
      return { content: JSON.stringify({ field: 'character', question: 'Chỗ khớp sưng cụ thể nằm ở đâu vậy?',
        options: [{ id: 'right_knee', label: 'Ở gối phải' }, { id: 'left_knee', label: 'Ở gối trái' }] }) };
    return provider(params);
  });
  extractExtra = c => c.field === 'character' ? {
    facts: [{ concern_id: c.concerns[0].id, field: 'location', value: 'ở gối phải', quote: 'ở gối phải', answer_index: c.answer_index }],
    global_answer: { relevant: true, quote: c.answer },
  } : {};
  let characterAnswers = 0;
  const f = flow();
  const assessment = await f.finish(q => q.field === 'character'
    ? ++characterAnswers === 1 ? 'Không rõ' : 'Sưng khớp ở gối phải' : undefined);
  expect(characterAnswers).toBe(2);
  expect(f.previousAnswers).toHaveLength(9);
  expect(assessment.concerns[0].facts).toMatchObject({
    character: { status: 'unknown', value: 'Không rõ' },
    location: { status: 'reported', value: 'ở gối phải' },
  });
  expect(assessment.missing).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'character', status: 'unknown' })]));
});

test.each(['sensation', 'location'])('off-topic %s replies preserve the other detail and the full interview still finishes', async offTopic => {
  details = ['character', 'location'];
  const provider = callTextAi.getMockImplementation();
  callTextAi.mockImplementation(async params => {
    const c = JSON.parse(params.prompt).CONTEXT;
    if (params.system.startsWith('You generate ONE') && c.field === 'character') {
      const location = c.answer_contract.focus === 'location';
      const asked = c.previous_questions.filter(q => location ? /ở đâu/iu.test(q) : /cảm giác/iu.test(q)).length;
      return { content: JSON.stringify({ field: 'character', question: location
        ? asked ? 'Vị trí khớp sưng cụ thể ở đâu vậy?' : 'Chỗ khớp sưng nằm ở đâu vậy?'
        : asked ? 'Cảm giác ở chỗ khớp sưng giống thế nào?' : 'Khớp sưng có cảm giác thế nào vậy?',
      options: location ? [{ id: 'right_knee', label: 'Ở gối phải' }, { id: 'left_knee', label: 'Ở gối trái' }]
        : [{ id: 'tight', label: 'Căng tức' }, { id: 'stiff', label: 'Căng cứng' }] }) };
    }
    return provider(params);
  });
  extractExtra = c => c.field === 'character' ? {
    facts: c.answer === 'Khớp sưng căng tức' ? [{ concern_id: c.concerns[0].id, field: 'character', value: 'căng tức', quote: 'căng tức', answer_index: c.answer_index }]
      : c.answer === 'Sưng khớp ở gối phải' ? [{ concern_id: c.concerns[0].id, field: 'location', value: 'ở gối phải', quote: 'ở gối phải', answer_index: c.answer_index }] : [],
    global_answer: { relevant: !c.answer.includes('điện thoại'), quote: c.answer },
  } : {};
  const f = flow(), attempts = { character: 0, location: 0 };
  const assessment = await f.finish(q => {
    if (q.field !== 'character') return undefined;
    const field = q.answerDetailField;
    attempts[field]++;
    if (field === 'location') expect(f.state.compact.coverage.concerns[0].facts.location?.status).not.toBe('unknown');
    if (offTopic === 'sensation' && field === 'character') return 'Tôi đang cầm điện thoại';
    if (offTopic === 'location' && field === 'location' && attempts.location === 1) return 'Tôi đang cầm điện thoại';
    return field === 'location' ? 'Sưng khớp ở gối phải' : 'Khớp sưng căng tức';
  });
  expect(f.previousAnswers).toHaveLength(10);
  expect(attempts).toEqual(offTopic === 'sensation' ? { character: 2, location: 1 } : { character: 1, location: 2 });
  expect(assessment.concerns[0].facts.location).toMatchObject({ status: 'reported', value: 'ở gối phải' });
  expect(assessment.concerns[0].facts.character.status).toBe(offTopic === 'sensation' ? 'unknown' : 'reported');
});

test('a partially completed clinical answer does not mark the other measurement as answered', async () => {
  const f = flow(); await f.advance();
  while (f.offered().field !== 'clinical_context') {
    const q = f.offered();
    await f.advance(({ symptoms: 'Sưng khớp', red_flags: 'Không có', impact: f.label('normal'),
      timeline: [f.label('under_week'), f.label('same')].filter(Boolean).join(', '), character: 'Sưng khớp ở gối phải căng tức' })[q.field]);
  }
  await f.advance([f.label('medication_as_planned'), f.label('huyet_ap_not_measured')].join(', '));
  expect(f.next.step).toMatch(/^compact_clinical_context_q/u);
  expect(f.state.compact.coverage.measurementReports.duong_huyet).toBeUndefined();
  expect(f.next.optionsGrouped.map(g => g.key)).toEqual(['duong_huyet', 'other']);
});

test('old offered questions keep their layout and exact wording when a new client resumes', async () => {
  const f = flow({ interviewLayout: undefined }); await f.advance();
  const prior = f.next;
  const next = await getNextTriageQuestion({ ...f.input, interviewLayout: 'eight_groups', adaptiveState: f.state, previousAnswers: [] });
  expect(next).toEqual(prior);
  expect(next._adaptiveState.compact.layout).toBeUndefined();
});

test('crossed missing timeline facts label the relevant symptom in each section and preserve already known facts', async () => {
  const f = flow(); await f.advance(); await f.advance('Sưng khớp, Tê tay chân');
  const concerns = f.state.compact.coverage.concerns;
  concerns[0].facts.onset = { value: 'từ sáng nay', status: 'reported', evidence: { answerIndex: 0, quote: 'Sưng khớp' } };
  concerns[1].facts.progression = { value: 'đỡ dần', status: 'reported', code: 'better', evidence: { answerIndex: 0, quote: 'Tê tay chân' } };
  while (f.next.step.startsWith('compact_red_flags')) await f.advance('Không có');
  await f.advance(f.label('normal'));
  expect(f.next.optionsGrouped[0].label).toContain('Tê tay chân');
  expect(f.next.optionsGrouped[1].label).toContain('Sưng khớp');
  await f.advance([f.label('under_week'), f.label('same')].join(', '));
  expect(f.state.compact.coverage.concerns[0].facts.onset.value).toBe('từ sáng nay');
  expect(f.state.compact.coverage.concerns[1].facts.progression.code).toBe('better');
});

test('useful episode details are retained in the combined detail group rather than silently removed', async () => {
  details = ['pattern', 'episode_duration'];
  extractExtra = c => c.field === 'character' ? { facts: c.concerns.flatMap(concern => [
    { concern_id: concern.id, field: 'pattern', value: 'từng đợt', quote: 'từng đợt', answer_index: c.answer_index },
    { concern_id: concern.id, field: 'episode_duration', value: 'khoảng 5 phút', quote: 'khoảng 5 phút', answer_index: c.answer_index },
  ]) } : {};
  const f = flow();
  const assessment = await f.finish(q => q.field === 'character' ? 'Sưng khớp xuất hiện từng đợt, mỗi đợt khoảng 5 phút' : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(assessment.concerns[0].facts.episode_duration.value).toBe('khoảng 5 phút');
  const generation = callTextAi.mock.calls.map(([p]) => p).find(p => !p.system.startsWith('Extract') && !p.system.startsWith('Review') && JSON.parse(p.prompt).CONTEXT.field === 'character');
  expect(generation.system).not.toContain('Never ask frequency');
  expect(generation.system).not.toContain('Do not combine other dimensions');
});

test('unobserved optional aggravation cannot trap an otherwise clear interview before clinical context and source', async () => {
  details = ['character', 'pattern', 'episode_duration', 'aggravating', 'actions'];
  extractExtra = c => c.field === 'character' ? { facts: c.concerns.flatMap(concern => [
    { concern_id: concern.id, field: 'character', value: 'căng tức', quote: 'căng tức', answer_index: c.answer_index },
    { concern_id: concern.id, field: 'pattern', value: 'từng đợt', quote: 'từng đợt', answer_index: c.answer_index },
    { concern_id: concern.id, field: 'episode_duration', value: 'khoảng 10 phút', quote: 'khoảng 10 phút', answer_index: c.answer_index },
    { concern_id: concern.id, field: 'actions', value: 'Nghỉ ngơi thì đỡ', quote: 'Nghỉ ngơi thì đỡ', answer_index: c.answer_index },
  ]) } : {};
  const f = flow();
  const assessment = await f.finish(q => q.field === 'character'
    ? 'Sưng khớp ở gối phải căng tức từng đợt, mỗi đợt khoảng 10 phút. Nghỉ ngơi thì đỡ.' : undefined);
  expect(f.previousAnswers).toHaveLength(8);
  expect(f.seen.filter(q => q.step.startsWith('compact_character'))).toHaveLength(1);
  expect(f.previousAnswers.some(a => a.step === 'compact_clinical_context')).toBe(true);
  expect(f.previousAnswers.some(a => a.step === 'compact_source')).toBe(true);
  expect(assessment.concerns[0].facts.aggravating).toBeUndefined();
  expect(assessment.missing_required).toEqual([]);
  expect(assessment.missing_optional).toContainEqual(expect.objectContaining({ field: 'aggravating', required: false, status: 'not_collected' }));
  expect(assessment.concerns[0].facts.episode_duration.value).toBe('khoảng 10 phút');
});

test.each(['next_action', 'personalization'])('supplemental details block only a reviewed grounded decision, purpose=%s', async purpose => {
  details = ['character', 'aggravating'];
  extractExtra = c => c.field === 'symptoms' ? { requested_details: c.concerns.map(concern => ({ concern_id: concern.id, fields: details,
    required_details: [{ field: 'aggravating', purpose, quote: 'Sưng khớp', reason: 'Câu trả lời phân biệt nhánh cần đánh giá trực tiếp ngay với theo dõi tại nhà.' }],
  })) } : {};
  const f = flow(); await f.advance();
  await f.advance('Sưng khớp'); await f.advance('Không có'); await f.advance(f.label('normal'));
  await f.advance([f.label('under_week'), f.label('same')].join(', '));
  await f.advance('Sưng khớp ở gối phải căng tức');
  expect(f.offered().field).toBe(purpose === 'next_action' ? 'character' : 'clinical_context');
  expect(f.state.compact.coverage.concerns[0].blockingDetails.length).toBe(purpose === 'next_action' ? 1 : 0);
});

test('natural remembered dates survive unused model codes while risk-bearing course codes remain strict', () => {
  const context = { answer_index: 0, answer: 'Từ hôm qua, vẫn như cũ', concerns: [{ id: 'c1', label: 'Sưng khớp' }], locations: [], exact_location: '', lang: 'vi' };
  const validate = facts => validateExtraction(JSON.stringify({ new_concerns: [], facts }), context);
  const parsed = validate([{ concern_id: 'c1', field: 'onset', value: 'Từ hôm qua', quote: 'Từ hôm qua', answer_index: 0, code: 'under_three_days' }]);
  expect(parsed.facts[0]).toMatchObject({ field: 'onset', value: 'Từ hôm qua', quote: 'Từ hôm qua' });
  expect(parsed.facts[0].code).toBeUndefined();
  expect(validate([{ concern_id: 'c1', field: 'progression', value: 'vẫn như cũ', quote: 'vẫn như cũ', answer_index: 0, code: 'worse' }])).toBeNull();
});
