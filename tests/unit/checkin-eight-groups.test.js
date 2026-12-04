'use strict';
jest.mock('../../src/security/openbao-keyring.cjs', () => ({ keyringEnabled: () => false, keyringReady: () => true }));
jest.mock('../../src/services/ai/ai.service', () => ({ callTextAi: jest.fn() }));
jest.mock('../../src/core/checkin/triage-ai-layer', () => ({
  ...jest.requireActual('../../src/core/checkin/triage-ai-layer'),
  classifySymptomSeverity: jest.fn().mockResolvedValue({ severity: 'mild' }),
  generateConclusion: jest.fn().mockResolvedValue({ summary: 'Recorded', recommendation: 'Monitor' }),
}));
const { callTextAi } = require('../../src/services/ai/ai.service');
const { generateConclusion } = require('../../src/core/checkin/triage-ai-layer');
const { getNextTriageQuestion } = require('../../src/services/checkin/checkin.triage.v2');
const { getCompactNextStep } = require('../../src/services/checkin/compact-interview.service');
const { validateExtraction } = require('../../src/services/checkin/compact-coverage.service');
const { reportedMeasurements } = require('../../src/core/checkin/triage-reported-measurements');
const { providerResponse, options } = require('../fixtures/compact-interview');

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
      options: [{ id: 'poor_sleep', label: 'Nằm lâu mới ngủ được', region: 'mental' },
        { id: 'headache', label: 'Đau đầu', region: 'head' }],
    }) };
  });
  const f = flow({ bodyLocations: ['mental', 'head'], healthContext: {}, useSystemQuestions: true });
  const first = await f.advance();
  expect(first.questionSource).toBe('ai');
  expect(first.optionsGrouped).toEqual([
    { key: 'mental', label: 'Giấc ngủ của chú dạo này thế nào?', icon: '', items: ['Nằm lâu mới ngủ được'] },
    { key: 'head', label: 'Chú thấy khó chịu thế nào ở đầu?', icon: '', items: ['Đau đầu'] },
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

test('the batch prepares more than four symptom branches within one shared five-minute budget', async () => {
  const firstOptions = [
    ['headache', 'Đau đầu', 'head'], ['dizziness', 'Chóng mặt', 'head'], ['ringing', 'Ù tai', 'head'],
    ['sleep', 'Khó ngủ', 'mental'], ['sadness', 'Buồn bã', 'mental'], ['stress', 'Căng thẳng', 'mental'],
  ].map(([id, label, region]) => ({ id, label, region }));
  const choices = (items) => items.map(([id, label]) => ({ id, label }));
  const details = [
    ['Đau âm ỉ', 'Đau nhói'], ['Mọi vật quay tròn', 'Đi đứng không vững'], ['Nghe tiếng vo vo', 'Nghe tiếng rít cao'],
    ['Nằm lâu mới ngủ được', 'Hay thức giấc giữa đêm'], ['Dễ muốn khóc', 'Cảm thấy trống rỗng'],
    ['Đầu óc khó thư giãn', 'Cảm thấy bồn chồn'],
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
    expect(f.state.compact.preparedFollowups).toHaveLength(9);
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
    options: [{ id: 'headache', label: 'Đau đầu' }, { id: 'dizziness', label: 'Chóng mặt' }],
  }) }).mockResolvedValueOnce({ content: JSON.stringify({ valid: true, followups: [] }) });
  const f = flow({
    pool, bodyLocations: ['head'], bodyLocationOther: 'private-spot-marker', healthContext: {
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
  const other = flow({ pool, bodyLocations: ['head'], bodyLocationOther: 'a different note', useSystemQuestions: true });
  expect(await other.advance()).toMatchObject({ question: first.question, options: first.options });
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
    options: choices([['headache', 'Đau đầu'], ['dizziness', 'Chóng mặt']]), followups,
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
    options: [
      { id: 'headache', label: 'Đau đầu', region: 'head' },
      { id: 'sleep', label: 'Khó ngủ', region: 'mental' },
    ],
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
  const assessment = await f.finish();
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
  expect(warningQuestions.every(q => q.choices.length <= 12)).toBe(true);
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
  await f.advance('Không có'); await f.advance(f.label('normal'));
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
