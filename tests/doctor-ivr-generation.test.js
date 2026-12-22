jest.mock('../src/services/integrations/doctor-task.service', () => ({
  assertTenantAllowed: jest.fn(),
}));
jest.mock('../src/services/integrations/doctor-messaging.service', () => ({
  loadOwnedTask: jest.fn().mockResolvedValue({ lifecycle_status: 'in_progress' }),
}));
jest.mock('../src/services/integrations/doctor-context.service', () => ({
  loadDoctorClinicalContext: jest.fn(),
}));
jest.mock('../src/services/ai/ai-consent.service', () => ({
  assertAiConsent: jest.fn().mockResolvedValue(undefined),
  hasAiConsent: jest.fn().mockResolvedValue(true),
  withAiUser: jest.fn((_pool, _user, work) => work()),
}));
jest.mock('../src/services/ai/ai.service', () => ({ callTextAi: jest.fn() }));
jest.mock('../src/services/ai/providers/openai', () => ({ getWhisperTranscription: jest.fn() }));
jest.mock('../src/services/checkin-call/audio.service', () => ({ synthesizeText: jest.fn() }));

const {
  loadDoctorClinicalContext,
} = require('../src/services/integrations/doctor-context.service');
const { callTextAi } = require('../src/services/ai/ai.service');
const { getWhisperTranscription } = require('../src/services/ai/providers/openai');
const { hasAiConsent } = require('../src/services/ai/ai-consent.service');
const { synthesizeText } = require('../src/services/checkin-call/audio.service');
const { doctorOperation, seal } = require('../src/services/doctor-ivr/ivr.service');
const { fixedFinal, validateQuestionSet } = require('../src/services/doctor-ivr/question-set.schema');
const { applyQuestionTextRepairs } = require('../src/services/doctor-ivr/question-generation');
const { draftPatientReply, draftReplyVersions } = require('../src/services/doctor-ivr/reply-drafting');

beforeEach(() => {
  jest.clearAllMocks();
  callTextAi.mockReset();
  process.env.DOCTOR_IVR_ENABLED = 'true';
  process.env.DOCTOR_IVR_ENCRYPTION_KEY = 'ab'.repeat(32);
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi khó ngủ hai tuần nay.' },
    conversation: [],
    profile: { birth_year: new Date().getUTCFullYear() - 68, daily_medication: 'yes' },
    medications: [],
  });
});

test('read-aloud previews use the app TTS and do not save or deliver a question set', async () => {
  const pool = poolFixture();
  const audio = { audio_data: Buffer.from('fixture'), mime_type: 'audio/wav' };
  synthesizeText.mockResolvedValueOnce(audio);
  const preview = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'generation-test',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'preview',
    data: {
      greeting: 'Chào anh/chị.',
      text: 'Anh/chị có khó ngủ không?',
      options: [
        { key: 1, label: 'Có' },
        { key: 2, label: 'Không' },
      ],
    },
  });
  expect(preview).toBe(audio);
  expect(synthesizeText).toHaveBeenCalledWith(
    'Chào anh/chị. Anh/chị có khó ngủ không? Chọn một nếu câu trả lời là có. Chọn hai nếu câu trả lời là không.',
    'vi',
    { timeoutMs: 25000 }
  );
  expect(pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
});

test('does not synthesize interview audio when the patient has not consented', async () => {
  hasAiConsent.mockResolvedValueOnce(false);
  await expect(
    doctorOperation(poolFixture(), {
      tenant_id: 'clinic-demo',
      task_id: 'generation-test',
      app_user_id: '1',
      doctor_id: 'doctor-test',
      operation: 'preview',
    })
  ).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
  expect(synthesizeText).not.toHaveBeenCalled();
});

test('does not load the consultation profile for question generation without AI consent', async () => {
  hasAiConsent.mockResolvedValueOnce(false);
  await expect(generate(poolFixture())).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
  expect(loadDoctorClinicalContext).not.toHaveBeenCalled();
  expect(callTextAi).not.toHaveBeenCalled();
});

test('question generation receives authorized intake, profile, dated health records and earlier answered questions', async () => {
  process.env.DOCTOR_IVR_ENABLED = 'true';
  process.env.DOCTOR_IVR_ENCRYPTION_KEY = 'ab'.repeat(32);
  const year = new Date().getUTCFullYear();
  const clinicalIntake = { symptom_onset: 'today', progression: 'stable', severity: 'moderate' };
  const screening = { screened_at: '2026-10-20T09:00:00Z', screening_version: 'consultation-v2' };
  const bloodPressure = {
    systolic: 120,
    diastolic: 79,
    unit: 'mmHg',
    occurred_at: '2026-10-15T07:00:00Z',
  };
  const glucose = {
    value: 120,
    unit: 'mg/dL',
    context: 'before_meal',
    occurred_at: '2026-10-16T05:00:00Z',
  };
  const checkin = { session_date: '2026-10-19', triage_summary: 'Người bệnh báo khó ngủ' };
  const medicine = {
    med_name: 'Thuốc đã khai báo',
    dose_text: '1 viên',
    occurred_at: '2026-10-17T12:00:00Z',
    source: 'reminder',
  };
  const symptom = { symptom_name: 'Khó ngủ', occurred_date: '2026-10-19' };
  const medicalRecord = {
    record_type: 'consultation_summary',
    summary: 'Lần khám đã ghi nhận tăng huyết áp',
    recorded_at: '2026-10-13T08:00:00Z',
  };
  const initialStatement = {
    message: 'Tôi khó ngủ gần đây.\n\nVấn đề này bắt đầu từ khi nào?: Hôm nay',
  };
  const previousQuestion = 'Bác đo huyết áp được bao nhiêu?';
  const previousAnswer = '128/80 mmHg';
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: initialStatement,
    clinical_intake: clinicalIntake,
    legal_screening: screening,
    conversation: [
      { ...initialStatement, role: 'patient', source: 'intake' },
      { role: 'doctor', message: previousQuestion },
      { role: 'patient', message: previousAnswer },
      ...Array.from({ length: 12 }, () => ({ role: 'patient', message: 'Tình trạng vẫn vậy.' })),
    ],
    profile: {
      birth_year: year - 68,
      gender: 'female',
      conditions: ['Tăng huyết áp'],
      chronic_symptoms: ['Khó ngủ'],
      daily_medication: true,
      allergies: ['Dị ứng đã khai báo'],
    },
    blood_pressure: [bloodPressure],
    glucose: [glucose],
    checkins: [{ ...checkin, id: 'fixture-checkin' }],
    symptoms: [symptom],
    medications: [medicine],
    medical_records: [medicalRecord],
  });
  const content = {
    title: 'Hỏi thêm tình trạng',
    est_duration_s: 100,
    greeting: 'Chào bác.',
    closing: 'Cảm ơn bác.',
    questions: [1, 2, 3]
      .map((n) => ({
        id: `q${n}`,
        text: [
          'Bác khó ngủ vào lúc nào?',
          'Giấc ngủ ảnh hưởng sinh hoạt ra sao?',
          'Bác dùng điện thoại trước khi ngủ không?',
        ][n - 1],
        options: [
          { id: `q${n}_a`, key: 1, label: 'Có', type: 'option' },
          { id: `q${n}_b`, key: 2, label: 'Không', type: 'option' },
          {
            id: `q${n}_x`,
            key: 3,
            label: 'Khác, nói câu trả lời',
            type: 'voice',
            max_record_s: 30,
          },
        ],
      }))
      .concat(fixedFinal('Bác')),
  };
  callTextAi.mockResolvedValue({ content: JSON.stringify(content) });
  const pool = poolFixture();
  await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'generation-test',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'generate',
  });
  const prompt = JSON.parse(callTextAi.mock.calls[0][0].prompt);
  expect(callTextAi.mock.calls[0][0]).toMatchObject({
    provider: 'openai',
    jsonMode: true,
    strictProvider: true,
  });
  expect(prompt.profile).toMatchObject({
    age: 68,
    medical_conditions: ['Tăng huyết áp'],
    chronic_symptoms: ['Khó ngủ'],
    daily_medication: true,
    allergies: ['Dị ứng đã khai báo'],
  });
  expect(prompt).toMatchObject({
    task: initialStatement,
    consultation_intake: { answers: clinicalIntake, screening },
    observations: { blood_pressure: [bloodPressure], glucose: [glucose], symptoms: [symptom] },
    medications: [medicine],
    medical_records: [medicalRecord],
  });
  expect(prompt.observations.checkins).toEqual([checkin]);
  expect(prompt.conversation).toHaveLength(12);
  expect(prompt.answered_questions).toContainEqual({
    question: previousQuestion,
    patient_answer: previousAnswer,
    topics: ['blood_pressure'],
  });
});

test.each([
  [{ age: 22, gender: 'Nam' }, 'anh'],
  [{ age: 32, gender: 'nữ' }, 'chị'],
  [{ age: 67, gender: 'male' }, 'bác'],
  [{ age: 14, gender: 'female' }, 'em'],
  [{ age: 32 }, 'bạn'],
])('uses the IVR patient profile address consistently for %j', async (profile, expected) => {
  const fixture = poolFixture();
  const query = fixture.query.getMockImplementation();
  fixture.query.mockImplementation(async (sql) =>
    sql.includes('SELECT birth_year, age, gender') ? { rows: [profile] } : query(sql)
  );
  const input = {
    tenant_id: 'clinic-demo',
    task_id: 'address-test',
    app_user_id: '1',
    doctor_id: 'doctor-test',
  };
  const capitalized = expected[0].toLocaleUpperCase('vi') + expected.slice(1);
  const draft = failedDraft();
  draft.questions[0].text = 'Anh/chị có khó ngủ suốt đêm không?';
  draft.questions[2].text = 'Anh/chị có uống trà trước giờ ngủ không?';
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify(draft) });
  const listed = await doctorOperation(fixture, { ...input, operation: 'list' });
  const generated = await doctorOperation(fixture, { ...input, operation: 'generate' });
  expect(listed.patient_address).toBe(expected);
  expect(JSON.parse(callTextAi.mock.calls[0][0].prompt).address).toBe(capitalized);
  expect(generated.content.questions[0].text).toBe(capitalized + ' có khó ngủ suốt đêm không?');
  expect(generated.content.greeting).toContain('Chào ' + expected + '.');
  expect(generated.content.questions.at(-1).text).toBe(
    capitalized + ' có muốn hỏi bác sĩ điều gì không?'
  );
});

test('accepts seven distinct unanswered topics plus the fixed final question', async () => {
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi bị khó ngủ.' },
    conversation: [],
    profile: { age: 68 },
    medications: [],
  });
  const questions = [
    ['symptom', 'Bác có thức giấc giữa đêm không?'],
    ['onset', 'Bác bắt đầu khó ngủ từ tuần này phải không?'],
    ['course', 'Gần đây bác có khó ngủ hơn không?'],
    ['impact', 'Tình trạng này ảnh hưởng sinh hoạt của bác thế nào?'],
    ['context', 'Bác có uống trà trước giờ ngủ không?'],
    ['safety', 'Bác có bị khó thở lúc nằm không?'],
    ['medication', 'Bác có mới đổi thuốc gần đây không?'],
  ].map(([focus, text]) => ({
    focus,
    text,
    answer_kind: focus === 'impact' ? 'impact' : 'yes_no',
  }));
  callTextAi.mockResolvedValueOnce({
    content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions }),
  });
  const result = await generate(poolFixture());
  expect(callTextAi).toHaveBeenCalledTimes(1);
  expect(callTextAi.mock.calls[0][0].system).toContain('Tạo từ 5 đến 8 câu nội dung');
  expect(result.content.questions).toHaveLength(8);
  expect(result.content.questions.at(-1)).toMatchObject({ id: 'q_final', fixed: true });
});

test('can ask about how pain began, measurements and separate medication details in one first session', async () => {
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi đau đầu từ sáng nay, đã dùng thuốc giảm đau.' },
    profile: { age: 31, gender: 'male', conditions: ['Tăng huyết áp', 'Tiểu đường'] },
    clinical_intake: { symptom_onset: 'today', progression: 'stable', severity: 'moderate' },
    conversation: [],
  });
  const question = (focus, text, options) => ({
    focus,
    text,
    answer_kind: options ? 'single_choice' : 'yes_no',
    ...(options ? { options: options.map((label) => ({ label })) } : {}),
  });
  const numeric = (focus, text, unit, thresholds) => ({
    focus,
    text,
    unit,
    thresholds,
    answer_kind: 'numeric',
  });
  const questions = [
    question('onset_pattern', 'Cơn đau có dữ dội ngay khi bắt đầu không?'),
    question('safety', 'Lúc đau đầu, anh có thấy khó nói không?'),
    question('symptom', 'Cơn đau tập trung chủ yếu ở đâu?', ['Một bên đầu', 'Cả đầu']),
    numeric(
      'blood_pressure_systolic',
      'Số trên của huyết áp lúc đau đầu nằm trong khoảng nào?',
      'mmHg',
      [120, 140]
    ),
    numeric('glucose', 'Đường huyết lúc đau đầu nằm trong khoảng nào?', 'mg/dL', [100, 150]),
    numeric('medication_time', 'Anh uống thuốc giảm đau cách đây bao lâu?', 'giờ', [1, 3]),
    question('medication_dose', 'Anh đã uống bao nhiêu viên thuốc giảm đau?', [
      'Một viên',
      'Hai viên',
    ]),
  ];
  const title = 'Hỏi thêm về đau đầu';
  callTextAi
    .mockResolvedValueOnce({
      content: JSON.stringify({
        title,
        questions: [
          questions[0],
          questions[1],
          question('blood_pressure_systolic', 'Anh đã đo huyết áp chưa?'),
        ],
      }),
    })
    .mockResolvedValueOnce({ content: JSON.stringify({ title, questions }) });
  const result = await generate(poolFixture());
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).previous_error).toContain(
    'Hỏi trị số hoặc lượng thuốc'
  );
  expect(result.content.questions.map((q) => q.text).slice(0, -1)).toEqual(
    questions.map((q) => q.text)
  );
  expect(result.content.questions[3].options.at(-1)).toMatchObject({ type: 'voice' });
  expect(result.content.questions.at(-1)).toMatchObject({ id: 'q_final', fixed: true });
});

test('repairs AI questions that ask patients to score pain on a numerical scale', async () => {
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà trước giờ ngủ không?';
  const painScore = {
    focus: 'symptom',
    text: 'Mức đau đầu hiện tại của bác là bao nhiêu điểm trên thang 0 đến 10?',
    answer_kind: 'numeric',
    unit: 'điểm',
    thresholds: [3, 6],
  };
  const simplerPainQuestion = {
    focus: 'symptom',
    text: 'Bây giờ cơn đau đầu thế nào?',
    answer_kind: 'single_choice',
    options: [{ label: 'Đau nhẹ' }, { label: 'Đau vừa' }, { label: 'Đau nhiều' }],
  };
  callTextAi
    .mockResolvedValueOnce({
      content: JSON.stringify({ ...draft, questions: [painScore, ...draft.questions.slice(1)] }),
    })
    .mockResolvedValueOnce({
      content: JSON.stringify({
        ...draft,
        questions: [simplerPainQuestion, ...draft.questions.slice(1)],
      }),
    });
  const result = await generate(poolFixture());
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).previous_error).toContain(
    'Không hỏi tự chấm điểm'
  );
  expect(result.content.questions[0].text).toBe(simplerPainQuestion.text);
});

test('repairs a schema-valid but ambiguous single-choice question before returning an AI draft', async () => {
  callTextAi.mockClear();
  const valid = {
    title: 'Hỏi thêm về giấc ngủ',
    questions: [
      {
        text: 'Bác có trằn trọc lúc mới lên giường không?',
        options: [{ label: 'Có' }, { label: 'Không' }],
      },
      {
        text: 'Buổi sáng bác có làm việc thường ngày được không?',
        options: [{ label: 'Vẫn làm như thường' }, { label: 'Cần nghỉ mới làm tiếp' }],
      },
      {
        text: 'Bác có uống trà trước giờ ngủ không?',
        options: [{ label: 'Có' }, { label: 'Không' }],
      },
    ],
  };
  const invalid = JSON.parse(JSON.stringify(valid));
  invalid.questions[0] = {
    text: 'Bác có gặp các triệu chứng sau không?',
    options: [{ label: 'Đau đầu' }, { label: 'Chóng mặt' }],
  };
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify(invalid) })
    .mockResolvedValueOnce({ content: JSON.stringify(valid) });
  const pool = poolFixture();
  const result = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'quality-generation',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'generate',
  });
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).previous_error).toContain(
    'các biểu hiện có thể cùng xảy ra'
  );
  expect(result.content.questions[0].text).toBe(valid.questions[0].text);
});

test('does not ask onset again when the patient already gave a concrete duration', async () => {
  callTextAi.mockClear();
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi khó ngủ hai tuần nay.' },
    conversation: [],
    profile: { birth_year: new Date().getUTCFullYear() - 68, daily_medication: 'yes' },
    medications: [],
  });
  const valid = {
    title: 'Hỏi thêm về giấc ngủ',
    questions: [
      {
        focus: 'symptom',
        text: 'Bác có thường trằn trọc khi mới lên giường không?',
        answer_kind: 'frequency',
      },
      {
        focus: 'impact',
        text: 'Tình trạng này ảnh hưởng sinh hoạt của bác thế nào?',
        answer_kind: 'impact',
      },
      { focus: 'context', text: 'Bác có uống trà trước giờ ngủ không?', answer_kind: 'yes_no' },
    ],
  };
  const invalid = JSON.parse(JSON.stringify(valid));
  invalid.questions[0] = {
    focus: 'onset',
    text: 'Bác khó ngủ bao lâu rồi?',
    answer_kind: 'numeric',
    unit: 'ngày',
    thresholds: [7, 14],
  };
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify(invalid) })
    .mockResolvedValueOnce({ content: JSON.stringify(valid) });
  const pool = poolFixture();
  const result = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'known-onset',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'generate',
  });
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt)).toMatchObject({
    known_facts: { onset_known: true, daily_medication_known: true },
    previous_draft: invalid,
  });
  expect(result.content.questions[0].text).toBe(valid.questions[0].text);
});

const failedDraft = () => ({
  title: 'Khó ngủ',
  questions: [
    {
      focus: 'symptom',
      text: 'Bác có cảm thấy khó ngủ suốt đêm không?',
      answer_kind: 'yes_no',
    },
    {
      focus: 'impact',
      text: 'Tình trạng này ảnh hưởng đến sinh hoạt của bác thế nào?',
      answer_kind: 'impact',
    },
    {
      focus: 'context',
      text: 'Bác có uống cà phê hoặc trà vào buổi chiều không?',
      answer_kind: 'yes_no',
      suggested_red_flag_keys: [1],
    },
  ],
});
const poolFixture = ({ supplement = false, sessions } = {}) => {
  const history = sessions ?? (supplement ? [{
    id: 'first-session', status: 'reported', is_supplement: false,
  }] : []);
  const query = jest.fn(async (sql, params) => ({
    rows: sql.includes('FROM users WHERE id=$1 AND deleted_at IS NULL')
      ? [{ id: 1, language_preference: 'vi' }]
      : sql.includes('MAX(version)')
        ? [{ n: 1 }]
        : sql.includes('SELECT id, is_supplement, status')
          ? history
          : sql.includes('SELECT s.*,q.content_enc')
            ? history.filter(({ id }) => id === params[0]).map((session) => ({
                ...session,
                user_id: 1,
                content_enc: seal(1, 'question-set', { questions: session.questions ?? [] }),
              }))
            : sql.includes('FROM doctor_ivr_answers WHERE session_id=$1')
              ? history.find(({ id }) => id === params[0])?.answers ?? []
              : [],
  }));
  return { query, connect: jest.fn(async () => ({ query, release: jest.fn() })) };
};
const generate = (pool, data = {}) =>
  doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'compound-generation',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'generate',
    data,
  });

test('uses the specialist’s notes to guide the initial question draft', async () => {
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà vào buổi chiều không?';
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify(draft) });
  const note = 'Ưu tiên hỏi thói quen uống trà buổi chiều.';
  const { content } = await generate(poolFixture(), {
    supplement: false,
    initial_request: `  ${note}  `,
  });
  expect(callTextAi).toHaveBeenCalledTimes(1);
  const { system, prompt } = callTextAi.mock.calls[0][0];
  expect(system).toContain('LƯỢT HỎI 1. KHẢO SÁT BAN ĐẦU.');
  expect(system).toContain('ưu tiên các ý bác sĩ muốn làm rõ');
  expect(system).toContain('Tạo từ 5 đến 8 câu nội dung');
  expect(JSON.parse(prompt)).toMatchObject({ question_round: 1, initial_request: note });
  expect(JSON.parse(prompt)).not.toHaveProperty('supplement_request');
  expect(content.questions[2].text).toBe(draft.questions[2].text);
});

test('repairs only the coffee/tea question after a slow first response, sharing the two-minute budget', async () => {
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const draft = failedDraft();
    const replacement = 'Bác có uống trà vào buổi chiều không?';
    callTextAi
      .mockImplementationOnce(async () => {
        now += 95_000;
        return { content: JSON.stringify(draft), provider: 'openai', model: 'test' };
      })
      .mockImplementationOnce(async () => {
        now += 1000;
        return {
          content: JSON.stringify({ replacements: [{ index: 2, text: replacement }] }),
          provider: 'openai',
          model: 'test',
        };
      });
    const pool = poolFixture();
    const { content } = await generate(pool);
    expect(callTextAi).toHaveBeenCalledTimes(2);
    const request = callTextAi.mock.calls[1][0];
    expect(request).toMatchObject({ timeoutMs: 25_000, maxTokens: 200, maxRetries: 0 });
    expect(JSON.parse(request.prompt)).toMatchObject({
      repair_targets: [{ index: 2, text: draft.questions[2].text }],
      kept_questions: draft.questions.slice(0, 2),
      known_facts: { onset_known: true, daily_medication_known: true },
    });
    expect(JSON.parse(request.prompt).previous_draft).toBeUndefined();
    expect(content.questions.map((q) => q.text)).toEqual([
      draft.questions[0].text,
      draft.questions[1].text,
      replacement,
      'Bác có muốn hỏi bác sĩ điều gì không?',
    ]);
    expect(content.questions[2].options[0]).toMatchObject({ suggested_red_flag: true });
    expect(content.questions[2].options.some((option) => option.red_flag)).toBe(false);
    const audit = pool.query.mock.calls.find(([sql]) =>
      sql.startsWith('INSERT INTO doctor_ivr_events')
    );
    const { reveal } = require('../src/services/doctor-ivr/ivr.service');
    expect(reveal(1, 'event', audit[1][7])).toMatchObject({
      attempt: 2,
      repairs: [{ index: 2, before: draft.questions[2].text, after: replacement }],
    });
    expect(
      pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_sessions'))
    ).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test.each([
  { replacements: [] },
  { replacements: [{ index: 0, text: 'Bác có uống trà không?' }] },
  {
    replacements: [
      { index: 2, text: 'Bác có uống trà không?' },
      { index: 2, text: 'Bác có uống cà phê không?' },
    ],
  },
  { replacements: [{ index: 2, text: 'Bác có uống trà không?', answer_kind: 'frequency' }] },
])('rejects malformed text repairs without changing the original draft: %j', (response) => {
  const draft = failedDraft(),
    before = JSON.stringify(draft);
  expect(() => applyQuestionTextRepairs(draft, [{ index: 2 }], response)).toThrow();
  expect(JSON.stringify(draft)).toBe(before);
});

test.each([
  'Bác có uống cà phê hoặc trà trước giờ ngủ không?',
  'Bác khó ngủ bao lâu rồi?',
  'Bác có dùng thuốc hằng ngày không?',
  'Bác có cảm thấy khó ngủ suốt đêm không?',
])('revalidates repaired wording and never returns an invalid draft: %s', async (text) => {
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify(failedDraft()) })
    .mockResolvedValue({ content: JSON.stringify({ replacements: [{ index: 2, text }] }) });
  const pool = poolFixture();
  await expect(generate(pool)).rejects.toMatchObject({ code: 'IVR_GENERATION_FAILED' });
  expect(callTextAi.mock.calls.length).toBeLessThanOrEqual(3);
  expect(
    pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_events'))
  ).toBe(false);
});

test('does not start another provider call when less than 500ms remains', async () => {
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    callTextAi.mockImplementationOnce(async () => {
      now += 119_750;
      return { content: JSON.stringify(failedDraft()) };
    });
    await expect(generate(poolFixture())).rejects.toMatchObject({ code: 'IVR_GENERATION_TIMEOUT' });
    expect(callTextAi).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

test('does not return provider output that arrives after the original deadline', async () => {
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const draft = failedDraft();
    draft.questions[2].text = 'Bác có uống trà trước giờ ngủ không?';
    callTextAi.mockImplementationOnce(async () => {
      now += 120_001;
      return { content: JSON.stringify(draft) };
    });
    await expect(generate(poolFixture())).rejects.toMatchObject({ code: 'IVR_GENERATION_TIMEOUT' });
    expect(callTextAi).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

test.each([
  ['90000', 90_000],
  ['25000', 120_000],
])('uses the supported deadline or the new default for setting %s', async (setting, expectedTimeout) => {
  const previousTimeout = process.env.DOCTOR_IVR_QUESTION_TIMEOUT_MS;
  process.env.DOCTOR_IVR_QUESTION_TIMEOUT_MS = setting;
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const draft = failedDraft();
    draft.questions[2].text = 'Bác có uống trà trước giờ ngủ không?';
    callTextAi.mockImplementationOnce(async () => {
      now += expectedTimeout - 1000;
      return { content: JSON.stringify(draft) };
    });
    const { content } = await generate(poolFixture());
    expect(content.questions).toHaveLength(4);
    expect(callTextAi).toHaveBeenCalledTimes(1);
    expect(callTextAi.mock.calls[0][0]).toMatchObject({ timeoutMs: expectedTimeout });
  } finally {
    clock.mockRestore();
    if (previousTimeout === undefined) delete process.env.DOCTOR_IVR_QUESTION_TIMEOUT_MS;
    else process.env.DOCTOR_IVR_QUESTION_TIMEOUT_MS = previousTimeout;
  }
});

test('allows a supplementary draft to finish during its second minute', async () => {
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    callTextAi.mockImplementationOnce(async () => {
      now += 105_000;
      return {
        content: JSON.stringify({
          title: 'Giờ dùng thuốc',
          questions: [{
            text: 'Bác uống thuốc giảm đau vào buổi nào?',
            focus: 'medication_time',
            answer_kind: 'single_choice',
            options: [{ label: 'Buổi sáng' }, { label: 'Buổi tối' }],
          }],
        }),
      };
    });
    const { content } = await generate(poolFixture({ supplement: true }), {
      supplement: true,
      supplement_request: 'Hỏi thời điểm uống thuốc giảm đau.',
    });
    expect(callTextAi.mock.calls[0][0]).toMatchObject({ timeoutMs: 120_000 });
    expect(content.questions[0].text).toBe('Bác uống thuốc giảm đau vào buổi nào?');
  } finally {
    clock.mockRestore();
  }
});

test('reports provider timeouts distinctly and does not repeat the request', async () => {
  callTextAi.mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'AbortError' }));
  await expect(generate(poolFixture())).rejects.toMatchObject({
    code: 'IVR_GENERATION_TIMEOUT',
    statusCode: 504,
  });
  expect(callTextAi).toHaveBeenCalledTimes(1);
});

test('retries malformed reply JSON and keeps the full text draft within the remaining budget', async () => {
  let now = 1000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const reply = 'Bác sĩ đã đọc thông tin bác gửi.\n\nBác có thể mang nhật ký đến buổi khám.';
    callTextAi.mockImplementationOnce(async () => {
      now += 75_000;
      return { content: '{"reply":' };
    }).mockResolvedValueOnce({ content: reply });
    await expect(draftPatientReply({}, [], { address: 'bác' })).resolves.toEqual({ reply });
    expect(callTextAi.mock.calls.map(([input]) => input.timeoutMs)).toEqual([120_000, 45_000]);
  } finally {
    clock.mockRestore();
  }
});

test('retries a truncated text draft before showing it to the doctor', async () => {
  const reply = 'Qua trao đổi với bác, bác sĩ nhận định cần đối chiếu diễn biến với nhật ký.\n\nBác có thể mang nhật ký đến buổi khám.';
  callTextAi
    .mockResolvedValueOnce({ content: 'Bác có thể mang', finishReason: 'length' })
    .mockResolvedValueOnce({ content: reply, finishReason: 'stop' });
  await expect(draftPatientReply({}, [], { address: 'bác' })).resolves.toEqual({ reply });
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('rewrites the unwanted assessment phrase without restricting other uncertainty language', async () => {
  const current = 'Các biểu hiện này **khá phù hợp** với tình trạng kích ứng.';
  const revised = 'Qua trao đổi với chị, bụi có thể liên quan đến tình trạng hắt hơi.\n\nChị ghi nhận triệu chứng xuất hiện ngay sau khi dọn phòng.';
  callTextAi.mockResolvedValueOnce({ content: current }).mockResolvedValueOnce({ content: revised });
  await expect(draftPatientReply({}, [], {
    address: 'chị',
    revision: { current_reply: current },
  })).resolves.toEqual({ reply: revised });
  const [first, retry] = callTextAi.mock.calls.map(([request]) => request);
  expect(first.system).toContain('trợ lý AI hỗ trợ chuyên môn và soạn thảo lời tư vấn cho bác sĩ trên hệ thống dr.asinu');
  expect(first.jsonMode).toBe(true);
  expect(retry.system).toBe(first.system);
  expect(JSON.parse(retry.prompt)).toMatchObject({
    retry_instruction: expect.stringContaining('Sửa câu có cụm'),
    draft_to_fix: current.replaceAll('**', ''),
  });
});

test('keeps the patient reply and clinical notes separate when drafting a conclusion', async () => {
  const reply = 'Qua trao đổi với bác, cần xem lại nhật ký để làm rõ diễn biến.\n\nMang nhật ký đến buổi hẹn để đối chiếu các thay đổi.';
  const notes = 'Cần xác minh ngày ghi mục mới nhất?';
  callTextAi.mockResolvedValueOnce({
    content: JSON.stringify({ patient_reply: reply, doctor_notes: notes }),
  });
  const sharedCheckin = { answers: [{ question: 'Hôm nay có gì thay đổi?', answer: 'Không rõ' }] };
  await expect(draftPatientReply({ shared_checkin: sharedCheckin }, [], {
    address: 'bác',
    doctorOpinion: 'Giải thích cách dùng nhật ký trong lần tái khám.',
  })).resolves.toEqual({ reply, doctor_notes: notes });
  const [request] = callTextAi.mock.calls[0];
  expect(request.system).toContain('lý do cần thực hiện các hướng dẫn được đề xuất');
  expect(request.system).toContain('những nhận định có giá trị mà người bệnh có thể hiểu và cần được biết');
  expect(request.system).toContain('Giữ các ghi chú nội bộ trong doctor_notes');
  expect(JSON.parse(request.prompt).guidance).toContain(
    'Chỉ đưa hướng dẫn dùng thuốc vào patient_reply khi bác sĩ đã xác nhận hướng dẫn đó cho ca hiện tại'
  );
  expect(JSON.parse(request.prompt)).toMatchObject({
    shared_checkin: sharedCheckin,
    doctor_opinion: 'Giải thích cách dùng nhật ký trong lần tái khám.',
  });
});

test.each(['v3.1', 'v4.0'])('%s presents clinical notes without internal field names or unsupported certainty', async (mode) => {
  const reply = 'Qua trao đổi với bác, cần đối chiếu các mốc trong nhật ký.\n\nBác hãy mang nhật ký đến lần hẹn tiếp theo.';
  const unclearTerm = mode === 'v3.1' ? 'Doctor opinion có lỗi nhập liệu' : 'Ý kiến bác sĩ có lỗi nhận dạng giọng nói';
  const medicationNote = mode === 'v3.1'
    ? 'Cần đối chiếu danh sách thuốc; hiện chưa đưa thuốc vào patient_reply vì chưa có chỉ định cụ thể được xác nhận.'
    : 'Cần đối chiếu danh sách thuốc. Chưa thêm hướng dẫn dùng thuốc vào `patient_reply` vì chưa có chỉ định được xác nhận.';
  callTextAi.mockResolvedValueOnce({
    content: JSON.stringify({
      patient_reply: reply,
      doctor_notes: `- ${unclearTerm}, có thể đang nhắc đến mốc ghi nhật ký đầu tiên.\n- ${medicationNote}`,
    }),
  });
  await expect(draftReplyVersions({}, [], { address: 'bác' }, mode)).resolves.toEqual({
    reply,
    doctor_notes: '- Cần xác nhận lại thuật ngữ chuyên môn, có thể đang nhắc đến mốc ghi nhật ký đầu tiên.\n- Cần đối chiếu danh sách thuốc. Chưa có chỉ định dùng thuốc được xác nhận.',
  });
  const [{ system }] = callTextAi.mock.calls[0];
  expect(system).toContain('Viết ngắn gọn bằng tiếng Việt tự nhiên cho bác sĩ');
  expect(system).toContain('Chỉ dùng tên các trường trong cấu trúc JSON');
  expect(system).toContain('Khi một nhận định chưa rõ, nêu thẳng điểm chuyên môn cần xác minh.');
  expect(system).toContain('Chưa có chỉ định dùng thuốc được xác nhận cho ca này.');
});

test('retries when a plain-text response embeds the doctor’s notes in the patient reply', async () => {
  const reply = 'Qua trao đổi với bác, còn một mốc trong nhật ký cần đối chiếu.\n\nBác có thể mang theo nhật ký đến lần hẹn tiếp theo.';
  const doctor_notes = 'Cần kiểm tra lại ngày ghi nhật ký.';
  callTextAi
    .mockResolvedValueOnce({ content: `${reply}\n\nGhi chú cho bác sĩ: ${doctor_notes}` })
    .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: reply, doctor_notes }) });
  await expect(draftPatientReply({}, [], { address: 'bác' })).resolves.toEqual({ reply, doctor_notes });
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).retry_instruction).toContain('đối tượng JSON');
});

test('does not retry a consent rejection during repair', async () => {
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify(failedDraft()) })
    .mockRejectedValueOnce(
      Object.assign(new Error('consent withdrawn'), { code: 'AI_CONSENT_REQUIRED' })
    );
  await expect(generate(poolFixture())).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
  expect(callTextAi).toHaveBeenCalledTimes(2);
});

test('repairs a one-question supplement without adding unrelated questions', async () => {
  const draft = failedDraft();
  draft.questions = [draft.questions[2]];
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify(draft) }).mockResolvedValueOnce({
    content: JSON.stringify({
      replacements: [{ index: 0, text: 'Bác có uống trà buổi chiều không?' }],
    }),
  });
  const { content } = await generate(poolFixture({ supplement: true }), { supplement: true });
  expect(content.questions).toHaveLength(2);
  expect(content.questions.at(-1).id).toBe('q_final');
});

test('a supplement covers more than seven distinct topics requested by the specialist', async () => {
  const symptoms = ['buồn nôn', 'chóng mặt', 'mất ngủ', 'mệt', 'đau họng', 'sốt'];
  const note = `Hỏi lượng thuốc giảm đau và thuốc ho đã uống. Hỏi riêng về ${symptoms.join(', ')}.`;
  const draft = {
    title: 'Lượng thuốc đã dùng',
    questions: [
      {
        text: 'Bác đã uống bao nhiêu viên thuốc giảm đau?',
        focus: 'medication_dose',
        answer_kind: 'single_choice',
        options: [{ label: 'Một viên' }, { label: 'Hai viên' }],
      },
      {
        text: 'Bác đã uống bao nhiêu viên thuốc ho?',
        focus: 'medication_dose',
        answer_kind: 'single_choice',
        options: [{ label: 'Một viên' }, { label: 'Hai viên' }],
      },
      ...symptoms.map((symptom) => ({
        text: `Bác có bị ${symptom} không?`,
        focus: 'associated_symptom',
        answer_kind: 'yes_no',
      })),
    ],
  };
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify(draft) });
  const { content } = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    supplement_request: `  ${note}  `,
  });
  const providerRequest = callTextAi.mock.calls[0][0];
  expect(JSON.parse(providerRequest.prompt)).toMatchObject({
    supplement_request: note,
    required_content_questions: 'Theo các ý cần hỏi, ít nhất 1',
    max_duration_seconds: 300,
  });
  expect(providerRequest.system).toContain('Không thêm chủ đề khác cho đủ số');
  expect(providerRequest.system).not.toContain('Tạo từ 5 đến 8 câu nội dung');
  expect(content.questions).toHaveLength(9);
  expect(content.questions.at(-2).text).toBe('Bác có bị sốt không?');
  expect(content.questions.at(-1).id).toBe('q_final');
  expect(content.questions[0].options.map((item) => item.label)).toEqual([
    'Một viên',
    'Hai viên',
    'Khác, nói câu trả lời',
  ]);
});

test.each([
  { supplement: false, requestField: 'initial_request', count: 2 },
  { supplement: true, requestField: 'supplement_request', count: 16 },
])('keeps the complete suggestion list available to send in the app (%j)', async ({
  supplement, requestField, count,
}) => {
  const options = [
    { label: 'Lúc vừa lên giường chuẩn bị đi ngủ' },
    { label: 'Lúc thức dậy lần đầu trong đêm' },
    { label: 'Lúc thức dậy gần giờ ăn sáng' },
    { label: 'Lúc đang sinh hoạt vào ban ngày' },
  ];
  const questions = [
    'khó ngủ', 'lo lắng', 'bồn chồn', 'đau đầu', 'mỏi mắt',
    'khô miệng', 'nghẹt mũi', 'đau họng', 'ho', 'chóng mặt',
    'mỏi lưng', 'đau vai', 'căng cổ', 'uể oải', 'buồn ngủ', 'đau mắt',
  ].slice(0, count).map((symptom) => ({
    focus: 'symptom_timing',
    answer_kind: 'single_choice',
    text: `Trong những hôm gần đây khi giấc ngủ thay đổi, bác thường thấy ${symptom} rõ nhất vào lúc nào?`,
    options,
  }));
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions }) })
    .mockResolvedValueOnce({ content: '{"repeated":[]}' });
  const result = await generate(poolFixture({ supplement }), {
    supplement,
    select_suggestions: true,
    [requestField]: 'Hỏi kỹ về giấc ngủ.',
  });
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(callTextAi.mock.calls[0][0].system).toContain('Dùng cách nói tự nhiên như khi trò chuyện');
  expect(JSON.parse(callTextAi.mock.calls[0][0].prompt)).toMatchObject({
    required_content_questions: 'Đủ các ý còn thiếu, ít nhất 1',
    max_content_questions: 59,
  });
  expect(result.selection_required).toBe(true);
  expect(result.content.questions).toHaveLength(count + 1);
  const content = result.content;
  if (count > 15) {
    expect(content.questions).toHaveLength(17);
    expect(() => validateQuestionSet(content, { supplement })).toThrow('quá dài');
  }
  expect(validateQuestionSet(content, { supplement, channel: 'app' }).questions).toHaveLength(count + 1);
  const selected = [content.questions[0], content.questions.at(-1)];
  expect(validateQuestionSet({ ...content, questions: selected }, { supplement }).questions)
    .toEqual(selected);
});

test('keeps all four valid questions when repairing one question that joins several topics', async () => {
  const question = (text) => ({ text, focus: 'symptom', answer_kind: 'yes_no' });
  const split = [
    'Bác hay thức giấc giữa đêm không?',
    'Bác có thấy bồn chồn khi lên giường không?',
    'Bác hay thức dậy sớm hơn dự định không?',
    'Bác có cảm thấy mệt khi thức dậy không?',
  ].map(question);
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({
      title: 'Hỏi thêm về giấc ngủ',
      questions: [question('Bác hay thức giấc hoặc bồn chồn hoặc dậy sớm hoặc mệt khi thức dậy không?')],
    }) })
    .mockResolvedValueOnce({ content: JSON.stringify({
      replacements: [{ index: 0, questions: split }],
    }) })
    .mockResolvedValueOnce({ content: '{"repeated":[]}' });
  const result = await generate(poolFixture(), {
    supplement: false,
    select_suggestions: true,
    initial_request: 'Hỏi thêm về chất lượng giấc ngủ.',
  });
  expect(callTextAi).toHaveBeenCalledTimes(3);
  expect(result.content.questions.slice(0, -1).map(({ text }) => text))
    .toEqual(split.map(({ text }) => text));
});

test.each([false, true])(
  'locks answered facts from the attached check-in and opening statement (supplement=%s)',
  async (supplement) => {
    const opening = 'Cổ chân phải của tôi sưng từ sáng nay.';
    const checkin = {
      body_locations: ['foot'],
      location_detail: 'Quanh cổ chân phải',
      symptoms: ['sưng cổ chân phải'],
      completed_at: '2026-12-02T07:00:00Z',
      conclusion: 'Kết luận trợ lý, chưa phải lời khai.',
      answers: [
        { question: 'Anh có đau ở cổ chân không?', answer: 'Có' },
        { question: 'Anh có thấy tê chân không?', answer: 'Không chắc' },
      ],
    };
    loadDoctorClinicalContext.mockResolvedValue({
      initial_patient_statement: { message: opening },
      conversation: [],
      profile: { birth_year: new Date().getUTCFullYear() - 68 },
      shared_checkin: checkin,
    });
    const question = (text) => ({ text, focus: 'symptom', answer_kind: 'yes_no' });
    const questions = [
      'Bác có đau ở cổ chân không?',
      'Bác có thấy cổ chân phải bị sưng không?',
      'Bác có thấy tê chân không?',
      'Chỗ đau ở cổ chân có lan lên cẳng chân không?',
      'Bác có thấy nóng ở chỗ đau khi chạm tay không?',
      'Cổ chân có đau thêm khi bước xuống cầu thang không?',
      'Bác có khó mang giày vì cổ chân sưng không?',
      'Chỗ sưng có to hơn sau khi đứng lâu không?',
      'Bác có bị sốt từ lúc cổ chân bắt đầu sưng không?',
      'Bác từng bị đau tương tự ở cổ chân phải chưa?',
    ].map(question);
    const response = (value) => ({ content: JSON.stringify(value) });
    callTextAi
      .mockResolvedValueOnce(response({ title: 'Hỏi thêm về cổ chân', questions }))
      .mockResolvedValueOnce(response({ repeated: [0] }))
      .mockResolvedValueOnce(response({
        replacements: [
          { index: 0, questions: [question('Bác có đau hơn khi nhón chân không?')] },
          { index: 1, questions: [question('Chỗ sưng có nhỏ bớt sau khi nghỉ không?')] },
        ],
      }))
      .mockResolvedValueOnce(response({ repeated: [] }));
    const result = await generate(poolFixture({ supplement }), {
      supplement,
      select_suggestions: true,
      ...(supplement ? { supplement_request: 'Hỏi lại có đau cổ chân không.' } :
        { initial_request: 'Hỏi lại có đau cổ chân không.' }),
    });
    expect(callTextAi).toHaveBeenCalledTimes(4);
    const generation = JSON.parse(callTextAi.mock.calls[0][0].prompt);
    expect(generation.shared_checkin).toMatchObject({ answers: checkin.answers, location_detail: 'Quanh cổ chân phải' });
    expect(generation.shared_checkin).not.toHaveProperty('conclusion');
    const review = JSON.parse(callTextAi.mock.calls[1][0].prompt);
    expect(review).toMatchObject({ opening_statement: opening, shared_checkin: { answers: checkin.answers } });
    expect(review.questions[0].text).toBe(questions[1].text);
    expect(JSON.parse(callTextAi.mock.calls[2][0].prompt).repair_targets).toMatchObject([
      { index: 0, reason: expect.stringContaining('đã khai') },
      { index: 1, reason: expect.stringContaining('đã khai') },
    ]);
    expect(result.content.questions.map(({ text }) => text)).toEqual([
      'Bác có đau hơn khi nhón chân không?',
      'Chỗ sưng có nhỏ bớt sau khi nghỉ không?',
      ...questions.slice(2).map(({ text }) => text),
      'Bác có muốn hỏi bác sĩ điều gì không?',
    ]);
  }
);

test('points the repair at the exact supplemental question with too many numeric thresholds', async () => {
  const question = {
    text: 'Số trên huyết áp bác đo được khoảng bao nhiêu?',
    focus: 'blood_pressure_systolic',
    answer_kind: 'numeric',
    unit: 'mmHg',
    thresholds: [110, 120, 130, 140],
  };
  const draft = (questions) => ({
    content: JSON.stringify({ title: 'Hỏi thêm huyết áp', questions }),
  });
  callTextAi
    .mockResolvedValueOnce(draft([question]))
    .mockResolvedValueOnce({
      content: JSON.stringify({
        replacements: [{ index: 0, questions: [{ ...question, thresholds: [120, 140] }] }],
      }),
    });
  const { content } = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    supplement_request: 'Hỏi số trên lần đo huyết áp gần nhất.',
  });
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).previous_error).toContain(
    'Câu 1: thresholds phải có từ 1 đến 3 số tăng dần'
  );
  expect(content.questions[0].options).toHaveLength(4);
  expect(content.questions[0].options.at(-1).type).toBe('voice');
});

test('keeps clear multiword answers and repairs labels that still exceed the word limit', async () => {
  const question = {
    text: 'Bác thường uống thuốc đang dùng vào thời điểm nào sau bữa tối?',
    focus: 'medication_time',
    answer_kind: 'single_choice',
    options: [
      { label: 'Ngay sau khi ăn tối ở nhà, trước khi dọn bàn' },
      { label: 'Sau khi ăn tối xong, bác dọn bàn và đi làm những việc khác trong nhà rồi mới uống thuốc' },
    ],
  };
  const repaired = {
    ...question,
    options: [question.options[0], { label: 'Sau khi dọn bàn và làm xong các việc trong nhà' }],
  };
  callTextAi
    .mockResolvedValueOnce({
      content: JSON.stringify({ title: 'Thời điểm đã uống thuốc', questions: [question] }),
    })
    .mockResolvedValueOnce({
      content: JSON.stringify({ replacements: [{ index: 0, questions: [repaired] }] }),
    });
  const { content } = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    supplement_request: 'Hỏi bác sĩ cần biết thời điểm thuốc đã được uống.',
  });
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).repair_targets)
    .toMatchObject([{ index: 0, reason: expect.stringContaining('tối đa 16 từ') }]);
  expect(content.questions[0].options.slice(0, 2).map(({ label }) => label))
    .toEqual(repaired.options.map(({ label }) => label));
});

test('returns the other suggestions when a retry cannot repair one duration question', async () => {
  const question = (text) => ({ text, focus: 'context', answer_kind: 'yes_no' });
  const questions = [
    'Bác có thấy ngứa ở vùng chân không?',
    'Bác có thấy khó mang giày hơn không?',
    'Bác có thấy đau hơn khi đi bộ không?',
    'Bác có thấy chân đỡ đau khi nghỉ không?',
    'Bác có thấy cứng cổ chân khi thức dậy không?',
    'Bác có thấy cổ chân nóng khi chạm không?',
    'Bác có thấy chân sưng to hơn về chiều không?',
    'Bác có thấy khó đứng lâu không?',
    'Bác bị đau cổ chân sau khi vấp ngã phải không?',
  ].map(question);
  questions.push({
    text: 'Bác thường uống thuốc đó lúc nào trong buổi tối?',
    focus: 'medication_time',
    answer_kind: 'single_choice',
    options: [
      { label: 'Ngay sau bữa tối' },
      { label: 'Khoảng 30 phút sau bữa tối' },
    ],
  });
  const invalid = question('Bác đã uống thuốc đó bao lâu?');
  const response = (value) => ({ content: JSON.stringify(value) });
  callTextAi
    .mockResolvedValueOnce(response({ title: 'Hỏi thêm về cổ chân', questions: [...questions, invalid] }))
    .mockResolvedValueOnce(response({ replacements: [{ index: 10, questions: [invalid] }] }))
    .mockResolvedValueOnce(response({ repeated: [] }));
  const result = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    select_suggestions: true,
    supplement_request: 'Hỏi thêm về cổ chân và lúc dùng thuốc.',
  });
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).repair_targets)
    .toMatchObject([{ index: 10, reason: expect.stringContaining('answer_kind numeric') }]);
  expect(JSON.parse(callTextAi.mock.calls[2][0].prompt).questions).toHaveLength(10);
  expect(result.content.questions.map(({ text }) => text).slice(0, -1))
    .toEqual(questions.map(({ text }) => text));
  expect(result.selection_required).toBe(true);
});

test.each([2, 3])('round %i replaces questions from any earlier sent round, even if unanswered', async (round) => {
  const storedQuestion = (id, text) => ({
    id, text, options: [{ id: 'yes', key: 1, label: 'Có', type: 'option' }],
  });
  const initialQuestions = [
    storedQuestion('night_waking', 'Bác có hay thức giấc giữa đêm không?'),
    storedQuestion('tired', 'Bác có thấy mệt vào ban ngày không?'),
    storedQuestion('watch', 'Bác có xem giờ sau khi thức giấc không?'),
  ];
  const supplementQuestions = [
    storedQuestion('coffee', 'Bác có uống cà phê sau bữa tối không?'),
  ];
  const sessions = [{
    id: 'initial-session',
    status: 'expired',
    is_supplement: false,
    questions: [...initialQuestions, fixedFinal('Bác')],
    answers: [
      { question_id: 'tired', option_id: 'yes', answer_type: 'option' },
      { question_id: 'watch', answer_type: 'skip' },
    ],
  }];
  if (round === 3) {
    sessions.unshift({
      id: 'first-supplement',
      status: 'reported',
      is_supplement: true,
      questions: [...supplementQuestions, fixedFinal('Bác')],
    });
  }
  const generatedQuestion = (text) => ({ text, focus: 'context', answer_kind: 'yes_no' });
  const rephrased = generatedQuestion(round === 3
    ? 'Buổi tối sau bữa ăn, bác có hay uống cà phê không?'
    : 'Mỗi khi tỉnh dậy, bác có nhìn đồng hồ không?');
  const kept = generatedQuestion('Bác có dễ ngủ lại sau khi thức giấc giữa đêm không?');
  const replacement = [
    generatedQuestion('Bác có phải dậy đi tiểu giữa đêm không?'),
    generatedQuestion('Bác có nghe tiếng ồn lúc đang ngủ không?'),
  ];
  const response = (value) => ({ content: JSON.stringify(value) });
  callTextAi
    .mockResolvedValueOnce(response({
      title: 'Hỏi thêm về giấc ngủ',
      questions: [
        generatedQuestion('Có hay thức giấc giữa đêm không ?'),
        rephrased,
        kept,
      ],
    }))
    .mockResolvedValueOnce(response({ repeated: [0] }))
    .mockResolvedValueOnce(response({ replacements: [
      { index: 0, questions: [replacement[0]] },
      { index: 1, questions: [replacement[1]] },
    ] }))
    .mockResolvedValueOnce(response({ repeated: [] }));

  const result = await generate(poolFixture({ sessions }), {
    supplement: true,
    select_suggestions: true,
    supplement_request: 'Hỏi sâu hơn về các lần thức giấc.',
    question_round: 99,
  });
  expect(callTextAi).toHaveBeenCalledTimes(4);
  const [generation, review, repair, finalReview] = callTextAi.mock.calls.map(([call]) =>
    JSON.parse(call.prompt)
  );
  const earlierRounds = [{
    round: 1,
    questions: initialQuestions.map(({ text }) => text),
    answers: [
      expect.objectContaining({ question: initialQuestions[1].text, answer: 'Có', skipped: false }),
      expect.objectContaining({ question: initialQuestions[2].text, answer: null, skipped: true }),
    ],
  }];
  if (round === 3) {
    earlierRounds.push({
      round: 2,
      questions: supplementQuestions.map(({ text }) => text),
      answers: [],
    });
  }
  for (const prompt of [generation, review, repair, finalReview]) {
    expect(prompt.question_round).toBe(round);
    expect(prompt.previous_intake).toEqual(earlierRounds);
  }
  const roundGoal = round === 2 ? 'LÀM RÕ SAU LƯỢT ĐẦU.' : 'BỔ SUNG CÓ TRỌNG TÂM.';
  expect(callTextAi.mock.calls[0][0].system).toContain(`LƯỢT HỎI ${round}. ${roundGoal}`);
  expect(callTextAi.mock.calls[2][0].system).toContain(`LƯỢT HỎI ${round}. ${roundGoal}`);
  expect(callTextAi.mock.calls[0][0].system)
    .toContain('Bỏ câu trùng ý với bất kỳ lượt trước nào, kể cả câu bị bỏ qua, chưa trả lời');
  expect(review.questions.map(({ text }) => text)).toEqual([rephrased.text, kept.text]);
  expect(repair.repair_targets.map(({ index }) => index)).toEqual([0, 1]);
  expect(result.content.questions.map(({ text }) => text))
    .toEqual([...replacement, kept, fixedFinal('Bác')].map(({ text }) => text));
});

test('returns reviewed suggestions when the last repair still repeats known answers', async () => {
  const questions = [
    'Bác có uống trà buổi tối không?',
    'Bác có hay thức giấc giữa đêm không?',
    'Bác có thấy khó tập trung khi làm việc không?',
  ].map((text) => ({ text, focus: 'context', answer_kind: 'yes_no' }));
  const reply = (json) => ({ content: JSON.stringify(json) });
  callTextAi
    .mockResolvedValueOnce(reply({ title: 'Hỏi thêm về giấc ngủ', questions }))
    .mockResolvedValueOnce(reply({ repeated: [0] }))
    .mockResolvedValueOnce(reply({ replacements: [{ index: 0, questions: [questions[0]] }] }))
    .mockResolvedValueOnce(reply({ repeated: [0] }))
    .mockResolvedValueOnce(reply({ replacements: [{ index: 0, questions: [questions[1]] }] }))
    .mockResolvedValueOnce(reply({ repeated: [] }));

  const result = await generate(poolFixture(), { select_suggestions: true });

  const finalReview = JSON.parse(callTextAi.mock.calls.at(-1)[0].prompt);
  expect(finalReview.questions.map(({ text }) => text)).toEqual([questions[2].text]);
  expect(result.selection_required).toBe(true);
  expect(result.content.questions.map(({ text }) => text)).toEqual([
    questions[2].text,
    'Bác có muốn hỏi bác sĩ điều gì không?',
  ]);
});

test('keeps a reviewed subset if a later repair times out', async () => {
  const questions = [
    'Bác có uống trà buổi tối không?',
    'Bác có hay thức giấc giữa đêm không?',
  ].map((text) => ({ text, focus: 'context', answer_kind: 'yes_no' }));
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions }) })
    .mockResolvedValueOnce({ content: '{"repeated":[0]}' })
    .mockRejectedValueOnce(Object.assign(new Error('Deadline exceeded'), { name: 'TimeoutError' }));
  const result = await generate(poolFixture(), { select_suggestions: true });
  expect(result.content.questions.map(({ text }) => text)).toEqual([
    questions[1].text,
    'Bác có muốn hỏi bác sĩ điều gì không?',
  ]);
});

test('drops an identical draft suggestion and keeps a distinct question without regeneration', async () => {
  const questions = [
    'Bác có thức giấc giữa đêm không?',
    'Bác có thức giấc giữa đêm không!',
    'Bác có thấy khó tập trung khi làm việc không?',
  ].map((text) => ({ text, focus: 'context', answer_kind: 'yes_no' }));
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions }) })
    .mockResolvedValueOnce({ content: '{"repeated":[]}' });

  const result = await generate(poolFixture(), { select_suggestions: true });

  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(result.content.questions.slice(0, -1).map(({ text }) => text))
    .toEqual([questions[0].text, questions[2].text]);
});

test('keeps the reviewed questions if repairing a question from an earlier intake times out', async () => {
  const questions = [
    'Bác có uống trà buổi tối không?',
    'Bác có hay thức giấc giữa đêm không?',
  ].map((text) => ({ text, focus: 'context', answer_kind: 'yes_no' }));
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi ngủ không ngon.' },
    conversation: [],
    profile: { birth_year: new Date().getUTCFullYear() - 68 },
    shared_checkin: { answers: [{ question: questions[0].text, answer: 'Có' }] },
  });
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions }) })
    .mockResolvedValueOnce({ content: '{"repeated":[]}' })
    .mockRejectedValueOnce(Object.assign(new Error('Deadline exceeded'), { name: 'TimeoutError' }));

  const result = await generate(poolFixture(), { select_suggestions: true });

  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).questions.map(({ text }) => text))
    .toEqual([questions[1].text]);
  expect(result.content.questions.slice(0, -1).map(({ text }) => text)).toEqual([questions[1].text]);
});

test('reports when every suggestion repeats an answer without saving a draft', async () => {
  const question = { text: 'Bác hay uống trà buổi tối không?', focus: 'context', answer_kind: 'yes_no' };
  loadDoctorClinicalContext.mockResolvedValue({
    initial_patient_statement: { message: 'Tôi ngủ không ngon.' },
    conversation: [],
    profile: { birth_year: new Date().getUTCFullYear() - 68 },
    shared_checkin: { answers: [{ question: question.text, answer: 'Có' }] },
  });
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions: [question] }) })
    .mockResolvedValue({ content: JSON.stringify({ replacements: [{ index: 0, questions: [question] }] }) });
  const pool = poolFixture();
  await expect(generate(pool, { select_suggestions: true })).resolves.toEqual({ no_new_questions: true });
  expect(pool.query.mock.calls.some(([, params]) => params?.includes('question_set.generated'))).toBe(false);
});

test('repairs the third supplemental attempt even when it uses unfamiliar topic labels', async () => {
  const draft = {
    title: 'Diễn tiến cơn đau',
    questions: [
      {
        text: 'Bác có thấy yếu một bên hoặc nói khó không?',
        focus: 'new_warning_sign',
        answer_kind: 'yes_no',
      },
      {
        text: 'Mỗi cơn đau của bác kéo dài khoảng bao lâu?',
        focus: 'attack_duration',
        answer_kind: 'numeric',
        unit: 'phút',
        thresholds: [15, 30],
      },
    ],
  };
  callTextAi
    .mockResolvedValueOnce({ content: 'Invalid fixture JSON' })
    .mockResolvedValueOnce({ content: 'Invalid fixture JSON' })
    .mockResolvedValueOnce({ content: JSON.stringify(draft) })
    .mockResolvedValueOnce({
      content: JSON.stringify({
        replacements: [{
          index: 0,
          questions: [{ ...draft.questions[0], text: 'Bác có thấy yếu một bên người không?' }],
        }],
      }),
    });
  const { content } = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    supplement_request: 'Hỏi về yếu một bên và thời lượng cơn đau.',
  });
  expect(callTextAi).toHaveBeenCalledTimes(4);
  expect(JSON.parse(callTextAi.mock.calls[3][0].prompt).repair_targets).toMatchObject([
    { index: 0 },
  ]);
  expect(content.questions.map(({ text }) => text)).toEqual([
    'Bác có thấy yếu một bên người không?',
    draft.questions[1].text,
    'Bác có muốn hỏi bác sĩ điều gì không?',
  ]);
});

test('repairs a compound question and missing measurement ranges together while keeping valid questions', async () => {
  const course = {
    focus: 'course',
    text: 'Cơn đau của bác thay đổi thế nào?',
    answer_kind: 'single_choice',
    options: [{ label: 'Đỡ hơn' }, { label: 'Không đổi' }, { label: 'Nặng hơn' }],
  };
  const compound = {
    focus: 'safety',
    text: 'Bác có thấy yếu một bên hoặc nói khó không?',
    answer_kind: 'yes_no',
  };
  const duration = {
    focus: 'duration',
    text: 'Mỗi cơn đau của bác kéo dài khoảng bao lâu?',
    answer_kind: 'single_choice',
    options: [{ label: 'Dưới 15 phút' }, { label: 'Từ 15 phút trở lên' }],
  };
  const replacementDuration = {
    focus: duration.focus,
    text: duration.text,
    answer_kind: 'numeric',
    unit: 'phút',
    thresholds: [15],
  };
  callTextAi
    .mockResolvedValueOnce({
      content: JSON.stringify({ title: 'Hỏi thêm cơn đau', questions: [course, compound, duration] }),
    })
    .mockResolvedValueOnce({
      content: JSON.stringify({
        replacements: [
          {
            index: 1,
            questions: [
              { ...compound, text: 'Bác có thấy yếu một bên người không?' },
              { ...compound, text: 'Bác có thấy nói khó không?' },
            ],
          },
          { index: 2, questions: [replacementDuration] },
        ],
      }),
    });
  const { content } = await generate(poolFixture({ supplement: true }), {
    supplement: true,
    supplement_request: 'Hỏi diễn tiến, yếu một bên, nói khó và thời lượng cơn đau.',
  });
  const repair = JSON.parse(callTextAi.mock.calls[1][0].prompt);
  expect(repair.repair_targets.map(({ index }) => index)).toEqual([1, 2]);
  expect(repair.kept_questions).toEqual([course]);
  expect(content.questions.map(({ text }) => text)).toEqual([
    course.text,
    'Bác có thấy yếu một bên người không?',
    'Bác có thấy nói khó không?',
    duration.text,
    'Bác có muốn hỏi bác sĩ điều gì không?',
  ]);
});

test('a supplementary plan that exceeds five minutes asks the specialist to shorten the notes', async () => {
  callTextAi.mockResolvedValueOnce({ content: '{"follow_up_duration_exceeded":true}' });
  await expect(
    generate(poolFixture({ supplement: true }), {
      supplement: true,
      supplement_request: 'Hỏi kỹ các mục trong ghi chú bệnh nhân.',
    })
  ).rejects.toMatchObject({
    code: 'IVR_SUPPLEMENT_DURATION_LIMIT',
    statusCode: 422,
    message: expect.stringContaining('5 phút'),
  });
  expect(callTextAi).toHaveBeenCalledTimes(1);
});

test.each(['Chỉnh cách hỏi để người bệnh dễ chọn thời điểm.', ''])(
  'regenerates an unsent supplement with feedback %j and leaves approval to the specialist',
  async (feedback) => {
    const pool = poolFixture({ supplement: true });
    const note = 'Hỏi thời điểm uống thuốc giảm đau.';
    const revision = {
      title: 'Thuốc đã dùng',
      questions: [{ text: 'Bác uống thuốc giảm đau lúc nào?', options: ['Sáng', 'Chiều'] }],
      feedback,
    };
    callTextAi.mockResolvedValueOnce({ content: JSON.stringify({
      title: 'Giờ dùng thuốc',
      questions: [{
        text: 'Bác uống thuốc giảm đau vào buổi nào?',
        focus: 'medication_time',
        answer_kind: 'single_choice',
        options: [{ label: 'Buổi sáng' }, { label: 'Buổi chiều' }, { label: 'Buổi tối' }],
      }],
    }) });
    const { content } = await generate(pool, {
      supplement: true,
      ...(feedback ? { supplement_request: note } : {}),
      supplement_revision: revision,
    });
    const request = callTextAi.mock.calls[0][0];
    expect(JSON.parse(request.prompt)).toMatchObject({
      ...(feedback ? { supplement_request: note } : {}),
      supplement_revision: revision,
      previous_intake: expect.any(Array),
    });
    expect(request.system).toContain('Khi góp ý trống, giữ phạm vi câu hỏi');
    expect(content.questions[0].options.map((option) => option.label)).toEqual([
      'Buổi sáng', 'Buổi chiều', 'Buổi tối', 'Khác, nói câu trả lời',
    ]);
    expect(content.questions.at(-1).fixed).toBe(true);
    expect(pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_sessions'))).toBe(false);
  }
);

test('regenerates an empty supplementary draft from the case without requiring guidance', async () => {
  const revision = { title: 'Hỏi thêm', questions: [], feedback: '' };
  const pool = poolFixture({ supplement: true });
  await expect(generate(pool, {
    supplement: false, supplement_revision: { ...revision, feedback: 'Hỏi ngắn hơn.' },
  })).rejects.toMatchObject({ code: 'IVR_INVALID_SUPPLEMENT_REVISION' });
  expect(callTextAi).not.toHaveBeenCalled();
  const question = { text: 'Bác có hay thức giấc giữa đêm không?', focus: 'context', answer_kind: 'yes_no' };
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify({ title: 'Hỏi thêm về giấc ngủ', questions: [question] }) });
  const result = await generate(pool, { supplement: true, supplement_revision: revision });
  const prompt = JSON.parse(callTextAi.mock.calls[0][0].prompt);
  expect(prompt.supplement_revision).toEqual(revision);
  expect(prompt).not.toHaveProperty('supplement_request');
  expect(result.content.questions[0].text).toBe(question.text);
});

test.each(['draft', 'sent'])('revises a %s third supplement without starting another round', async (status) => {
  const currentQuestion = 'Bác có thức giấc mỗi đêm không?';
  const earlierQuestion = 'Bác có phải dậy đi tiểu giữa đêm không?';
  const storedQuestion = (id, text) => ({ id, text, options: [] });
  const replacement = {
    id: 'third-supplement', status, is_supplement: true,
    questions: [storedQuestion('waking', currentQuestion)],
  };
  const pool = poolFixture({ sessions: [
    replacement,
    {
      id: 'second-supplement', status: 'reported', is_supplement: true,
      questions: [storedQuestion('bathroom', earlierQuestion)],
    },
    { id: 'first-supplement', status: 'reported', is_supplement: true },
    { id: 'initial-session', status: 'reported', is_supplement: false },
  ] });
  const revision = {
    title: 'Khó ngủ',
    questions: [{ text: currentQuestion, options: ['Có', 'Không'] }],
    feedback: 'Hỏi số lần thức giấc.',
  };
  callTextAi
    .mockResolvedValueOnce({ content: JSON.stringify({
      title: 'Số lần thức giấc',
      questions: [{
        text: 'Bác thường thức giấc mấy lần mỗi đêm?',
        focus: 'course',
        answer_kind: 'single_choice',
        options: [{ label: 'Một lần' }, { label: 'Hai lần trở lên' }],
      }],
    }) })
    .mockResolvedValueOnce({ content: '{"repeated":[]}' });
  const result = await generate(pool, {
    supplement: true,
    replace_session_id: replacement.id,
    supplement_revision: revision,
  });
  const prompt = JSON.parse(callTextAi.mock.calls[0][0].prompt);
  expect(prompt.previous_intake.map(({ questions }) => questions)).toEqual([[], [], [earlierQuestion]]);
  expect(prompt.supplement_revision).toEqual(revision);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).previous_intake).toEqual(prompt.previous_intake);
  expect(result.content.questions[0].text).toBe('Bác thường thức giấc mấy lần mỗi đêm?');
  expect(pool.query.mock.calls.map(([sql]) => sql).join('\n'))
    .not.toMatch(/(?:UPDATE|INSERT INTO) doctor_ivr_sessions/);
});

test('a revision cannot target a different round or one the patient has started', async () => {
  const pool = poolFixture({ sessions: [
    { id: 'active-supplement', status: 'in_progress', is_supplement: true },
  ] });
  const data = {
    supplement: true,
    supplement_revision: { title: 'Hỏi thêm', questions: [], feedback: 'Chỉnh cách hỏi.' },
  };
  await expect(generate(pool, { ...data, replace_session_id: 'other-supplement' }))
    .rejects.toMatchObject({ code: 'IVR_SESSION_CHANGED' });
  await expect(generate(pool, { ...data, replace_session_id: 'active-supplement' }))
    .rejects.toMatchObject({ code: 'IVR_SESSION_ACTIVE' });
  expect(callTextAi).not.toHaveBeenCalled();
});

test.each([
  { initial_request: ' ' },
  { initial_request: 'a'.repeat(1201) },
  { initial_request: 5 },
  { supplement: true, initial_request: 'Hỏi thêm vị trí đau.' },
])('rejects invalid notes for an initial draft', async (data) => {
  await expect(generate(poolFixture(), data)).rejects.toMatchObject({
    code: 'IVR_INVALID_INITIAL_REQUEST',
  });
  expect(callTextAi).not.toHaveBeenCalled();
});

test.each([
  { supplement: true, supplement_request: '  ' },
  { supplement: true, supplement_request: 'a'.repeat(1201) },
  { supplement: false, supplement_request: 'Hỏi thêm vị trí đau.' },
])('rejects invalid specialist notes before generation', async (data) => {
  await expect(generate(poolFixture({ supplement: true }), data)).rejects.toMatchObject({
    code: 'IVR_INVALID_SUPPLEMENT_REQUEST',
  });
  expect(callTextAi).not.toHaveBeenCalled();
});

test('dictation turns clinician audio into editable text without saving or sending a question set', async () => {
  const pool = poolFixture({ supplement: true });
  const bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
  const input = {
    tenant_id: 'clinic-demo',
    task_id: 'dictation-task',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'dictate',
    data: { mime_type: 'audio/webm', audio_base64: bytes.toString('base64') },
  };
  getWhisperTranscription.mockResolvedValueOnce('  Hỏi vị trí đau. ');
  await expect(doctorOperation(pool, input)).resolves.toEqual({ text: 'Hỏi vị trí đau.' });
  expect(getWhisperTranscription).toHaveBeenCalledWith(bytes, 'dictation.webm', undefined, {
    forceLanguage: false,
  });
  expect(pool.query.mock.calls.some(([sql]) => /^INSERT/iu.test(sql))).toBe(false);
  expect(callTextAi).not.toHaveBeenCalled();

  await expect(
    doctorOperation(pool, { ...input, data: { ...input.data, audio_base64: 'YQ==' } })
  ).rejects.toMatchObject({ code: 'IVR_INVALID_DICTATION' });
  hasAiConsent.mockResolvedValueOnce(false);
  await expect(doctorOperation(pool, input)).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
  expect(getWhisperTranscription).toHaveBeenCalledTimes(1);
  getWhisperTranscription.mockResolvedValueOnce('Check when the pain started.');
  await expect(doctorOperation(pool, {
    ...input, data: { ...input.data, language: 'en', preview: true },
  })).resolves.toEqual({ text: 'Check when the pain started.' });
  expect(getWhisperTranscription).toHaveBeenLastCalledWith(bytes, 'dictation.webm', 'en', { forceLanguage: true });
  getWhisperTranscription.mockResolvedValueOnce('Hỏi vị trí đau.');
  await expect(doctorOperation(pool, {
    ...input, data: { ...input.data, language: 'vi' },
  })).resolves.toEqual({ text: 'Hỏi vị trí đau.' });
  expect(getWhisperTranscription).toHaveBeenLastCalledWith(bytes, 'dictation.webm', 'vi', {
    forceLanguage: true, prompt: expect.stringContaining('huyết áp'),
  });
});

test('Doctor dictation keeps Vietnamese words intact on the local model with automatic language detection', async () => {
  const endpoint = 'http://127.0.0.1:18761/v1/audio/transcriptions';
  const model = 'large-v3-turbo';
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    DOCTOR_IVR_DICTATION_ENDPOINT: endpoint,
    DOCTOR_IVR_DICTATION_MODEL: model,
    DOCTOR_IVR_DICTATION_API_KEY: '',
    WHISPER_API_KEY: 'fixture-key-for-a-different-provider',
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({
      text: ' Hỏi vị trí đau, có chó\nng mặt không?\n Hỏi thêm huyết áp.',
      segments: [{ text: ' Hỏi vị trí đau, có chó' }, { text: 'ng mặt không?' }, { text: ' Hỏi thêm huyết áp.' }],
    }),
  });
  try {
    getWhisperTranscription.mockImplementationOnce(
      jest.requireActual('../src/services/ai/providers/openai').getWhisperTranscription
    );
    const bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
    const input = {
      tenant_id: 'clinic-demo',
      task_id: 'dictation-task',
      app_user_id: '1',
      doctor_id: 'doctor-test',
      operation: 'dictate',
      data: { mime_type: 'audio/webm', audio_base64: bytes.toString('base64') },
    };
    await expect(doctorOperation(poolFixture(), input)).resolves.toEqual({ text: 'Hỏi vị trí đau, có chóng mặt không? Hỏi thêm huyết áp.' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [[url, request]] = fetch.mock.calls;
    expect(url).toBe(endpoint);
    expect(request.body.get('model')).toBe(model);
    expect(request.body.get('language')).toBeNull();
    expect(request.body.get('response_format')).toBe('verbose_json');
    expect(request.body.get('prompt')).toBeNull();
    expect(request.headers).not.toHaveProperty('Authorization');
    expect(request.redirect).toBe('error');

    getWhisperTranscription.mockImplementationOnce(
      jest.requireActual('../src/services/ai/providers/openai').getWhisperTranscription
    );
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        text: ' Cảm ơn.',
        segments: [{ text: ' Cảm ơn.', no_speech_prob: 0.95, avg_logprob: -1.4 }],
      }),
    });
    await expect(doctorOperation(poolFixture(), input)).rejects.toMatchObject({ code: 'IVR_DICTATION_EMPTY' });
  } finally {
    fetch.mockRestore();
    env.restore();
  }
});

test('repairs multiple compound questions by index while preserving the order, choices and final question', async () => {
  const draft = failedDraft();
  draft.questions[0].text = 'Bác có lo âu hoặc căng thẳng trước giờ ngủ không?';
  callTextAi.mockResolvedValueOnce({ content: JSON.stringify(draft) }).mockResolvedValueOnce({
    content: JSON.stringify({
      replacements: [
        { index: 2, text: 'Bác có uống trà buổi chiều không?' },
        { index: 0, text: 'Bác có lo âu trước giờ ngủ không?' },
      ],
    }),
  });
  const { content } = await generate(poolFixture());
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(content.questions.map((question) => question.id)).toEqual(['q1', 'q2', 'q3', 'q_final']);
  expect(content.questions[0].text).toBe('Bác có lo âu trước giờ ngủ không?');
  expect(content.questions[1].text).toBe(draft.questions[1].text);
  expect(content.questions[2].text).toBe('Bác có uống trà buổi chiều không?');
  expect(content.questions[2].options[0]).toMatchObject({ label: 'Có', suggested_red_flag: true });
});

test('creates an editable AI draft and persists it only on explicit save', async () => {
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà buổi chiều không?';
  callTextAi.mockResolvedValue({ content: JSON.stringify(draft) });
  const pool = poolFixture();
  const generated = await generate(pool);
  expect(generated.question_set_id).toBeUndefined();
  expect(
    pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_question_sets('))
  ).toBe(false);
  const saved = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'compound-generation',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'save',
    data: { content: generated.content, source: 'ai' },
  });
  expect(saved.question_set_id).toEqual(expect.any(String));
  expect(saved.version).toBe(1);
  const inserts = pool.query.mock.calls.filter(([sql]) =>
    sql.startsWith('INSERT INTO doctor_ivr_question_sets(')
  );
  expect(inserts).toHaveLength(1);
  const values = inserts[0][1];
  expect(values.slice(1, 7)).toEqual(['clinic-demo', 'compound-generation', 1, 1, 'draft', 'ai']);
  expect(values[7]).not.toContain(generated.content.title);
  expect(
    pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_sessions('))
  ).toBe(false);
  const fallback = pool.query.getMockImplementation();
  pool.query.mockImplementation(async (sql, args) => {
    if (sql.includes('FROM doctor_ivr_question_sets q'))
      return {
        rows: [
          {
            id: values[0],
            version: values[4],
            status: values[5],
            source: values[6],
            content_enc: values[7],
          },
        ],
      };
    return fallback(sql, args);
  });
  const restored = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'compound-generation',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'list',
  });
  expect(restored.question_sets[0]).toMatchObject({
    id: saved.question_set_id,
    source: 'ai',
    status: 'draft',
    content: generated.content,
  });
  expect(callTextAi).toHaveBeenCalledTimes(1);
});

test('reports explicit save failures without calling the generator again', async () => {
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà buổi chiều không?';
  callTextAi.mockResolvedValue({ content: JSON.stringify(draft) });
  const pool = poolFixture();
  const fallback = pool.query.getMockImplementation();
  pool.query.mockImplementation(async (sql, args) => {
    if (sql.startsWith('INSERT INTO doctor_ivr_question_sets('))
      throw new Error('draft storage unavailable');
    return fallback(sql, args);
  });
  const generated = await generate(pool);
  await expect(
    doctorOperation(pool, {
      tenant_id: 'clinic-demo',
      task_id: 'compound-generation',
      app_user_id: '1',
      doctor_id: 'doctor-test',
      operation: 'save',
      data: { content: generated.content, source: 'ai' },
    })
  ).rejects.toThrow('draft storage unavailable');
  expect(callTextAi).toHaveBeenCalledTimes(1);
  expect(pool.query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
});

test('lists deliberate saves and hides only legacy generated autosaves', async () => {
  const { seal } = require('../src/services/doctor-ivr/ivr.service');
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà buổi chiều không?';
  callTextAi.mockResolvedValue({ content: JSON.stringify(draft) });
  const pool = poolFixture();
  const { content } = await generate(pool);
  const fallback = pool.query.getMockImplementation();
  const row = (version, priorType, explicit) => ({
    id: 'draft-' + version,
    version,
    status: 'draft',
    source: 'ai',
    content_enc: seal(1, 'question-set', content),
    saved_event: seal(1, 'event', { version, explicit, content }),
    prior_type: priorType,
    prior_event: seal(1, 'event', { content }),
  });
  pool.query.mockImplementation(async (sql, args) =>
    sql.includes('FROM doctor_ivr_question_sets q')
      ? {
          rows: [
            row(3, 'question_set.generated', undefined),
            row(2, 'question_set.generated', true),
            row(1, 'question_set.saved', undefined),
          ],
        }
      : fallback(sql, args)
  );
  const result = await doctorOperation(pool, {
    tenant_id: 'clinic-demo',
    task_id: 'compound-generation',
    app_user_id: '1',
    doctor_id: 'doctor-test',
    operation: 'list',
  });
  expect(result.question_sets.map((value) => value.id)).toEqual(['draft-2', 'draft-1']);
});

test('a task closed during generation cannot save a draft or trigger another provider call', async () => {
  const draft = failedDraft();
  draft.questions[2].text = 'Bác có uống trà buổi chiều không?';
  callTextAi.mockResolvedValue({ content: JSON.stringify(draft) });
  const ownedTask = require('../src/services/integrations/doctor-messaging.service').loadOwnedTask;
  ownedTask
    .mockResolvedValueOnce({ lifecycle_status: 'in_progress' })
    .mockResolvedValueOnce({ lifecycle_status: 'completed' });
  const pool = poolFixture();
  await expect(generate(pool)).rejects.toMatchObject({ code: 'IVR_TASK_CLOSED' });
  expect(callTextAi).toHaveBeenCalledTimes(1);
  expect(
    pool.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO doctor_ivr_question_sets('))
  ).toBe(false);
});

test('compares both prompt versions concurrently on the same revision and clinical input', async () => {
  const options = { address: 'bác', doctorOpinion: 'Mang nhật ký.', revision: { current_reply: 'Bản gốc.', feedback: 'Rút gọn.' } };
  const context = { conversation: [{ message: 'Tôi có mang nhật ký.' }] };
  const legacyReply = 'Qua trao đổi với bác, cần xem nhật ký để làm rõ diễn biến.\n\nBác hãy mang nhật ký đến buổi hẹn.';
  const newerReply = 'Qua trao đổi với bác, nhận định hiện tại cần được đối chiếu với nhật ký.\n\nKhi nào cần đi khám? Bác hãy mang nhật ký.';
  let finishLegacy;
  callTextAi.mockReturnValueOnce(new Promise((resolve) => { finishLegacy = resolve; }))
    .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: newerReply, doctor_notes: 'Ghi chú V4.' }), finishReason: 'stop' });
  const run = draftReplyVersions(context, [], options, 'compare');
  expect(callTextAi).toHaveBeenCalledTimes(2);
  const [legacy, newer] = callTextAi.mock.calls.map(([request]) => request);
  for (const { system } of [legacy, newer]) {
    expect(system).toContain('Mở đầu bằng đúng một câu kết luận riêng');
    expect(system).toContain('Khi cần xử trí khẩn cấp, nêu ngay việc người bệnh cần làm và thời điểm thực hiện trong câu đầu');
    expect(system).toContain('Khi bác sĩ đã chốt chẩn đoán, nêu chẩn đoán đã được xác nhận cho ca hiện tại trong câu kết luận');
    expect(system).toContain('Nếu dữ liệu chưa đủ để xác định nguyên nhân, nói rõ điều đó trong câu đầu');
    expect(system).toContain('để một dòng trống rồi trình bày phần giải thích chi tiết');
    expect(system).toContain('Mô tả rõ các chỉ định đã được bác sĩ xác nhận');
  }
  const payload = ({ prompt }) => JSON.parse(prompt);
  const { request, guidance, ...data } = payload(legacy);
  expect(payload(newer)).toEqual({ ...data, request: expect.stringContaining('toàn bộ dữ liệu ca'), guidance: expect.stringContaining('chiều sâu chuyên môn') });
  expect(payload(newer).request).not.toBe(request);
  expect(payload(newer).guidance).not.toBe(guidance);
  expect(newer.system).not.toBe(legacy.system);
  expect(newer).toMatchObject({ model: legacy.model, provider: legacy.provider, maxTokens: legacy.maxTokens, temperature: legacy.temperature });
  finishLegacy({ content: legacyReply });
  await expect(run).resolves.toEqual({ variants: [
    { version: 'v3.1', reply: legacyReply },
    { version: 'v4.0', reply: newerReply, doctor_notes: 'Ghi chú V4.' },
  ] });
});

test.each(['v3.1', 'v4.0'])('%s repairs a conclusion with multiple sentences or the wrong form of address', async (mode) => {
  const summary = 'Qua trao đổi với cháu, bác sĩ nhận định cần đối chiếu thêm trước khi kết luận nguyên nhân.';
  const explanation = 'Nhật ký ghi thời điểm triệu chứng xuất hiện. Bác sĩ sẽ đối chiếu với thông tin cháu đã kể.';
  const reply = `${summary}\n\n${explanation}`;
  const draft = (patient_reply) => ({ content: JSON.stringify({ patient_reply, doctor_notes: '' }) });
  const options = { address: 'em', addressProfile: { age: 12 } };
  for (const invalidReply of [
    `${summary} Cần xem lại nhật ký.\n\n${explanation}`,
    reply.replace('với cháu', 'với em'),
    summary,
  ]) {
    callTextAi.mockClear().mockResolvedValueOnce(draft(invalidReply)).mockResolvedValueOnce(draft(reply));
    await expect(draftReplyVersions({}, [], options, mode)).resolves.toEqual({ reply });
    const [first, retry] = callTextAi.mock.calls.map(([request]) => JSON.parse(request.prompt));
    expect(first).toMatchObject({ address: 'cháu', patient_profile: { age: 12 } });
    expect(retry.retry_instruction).toContain('Đặt đúng một câu kết luận');
    expect(retry.draft_to_fix).toBe(invalidReply);
  }
});

test.each([
  [{ content: 'Văn bản thuần.' }, 'JSON'],
  [{ content: '{"patient_reply":"Thiếu ghi chú."}' }, 'JSON'],
  [{ content: '{"patient_reply":"  ", "doctor_notes":""}' }, 'Điền đầy đủ'],
  [{ content: '{"patient_reply":"Bác hãy trả lời ngay tại đây.", "doctor_notes":""}' }, 'Giữ hướng dẫn theo dõi'],
  [{ content: '{}', finishReason: 'length' }, 'bảo toàn'],
])('V4 retries invalid replies using its own repair instructions', async (invalid, marker) => {
  const reply = 'Kết quả này khá phù hợp với nhật ký bác đã gửi.\n\nBác sĩ sẽ dùng nhật ký để đối chiếu các mốc thay đổi.';
  callTextAi.mockResolvedValueOnce(invalid)
    .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: reply, doctor_notes: '' }) });
  await expect(draftReplyVersions({}, [], {}, 'v4.0')).resolves.toEqual({ reply });
  expect(callTextAi).toHaveBeenCalledTimes(2);
  expect(JSON.parse(callTextAi.mock.calls[1][0].prompt).retry_instruction).toContain(marker);
});

test('comparison keeps a usable sibling on provider failure and honors consent failure', async () => {
  const reply = 'Qua trao đổi với bác, bác sĩ ghi nhận cần đối chiếu nhật ký.\n\nNhật ký giúp làm rõ các mốc đã trao đổi.';
  callTextAi.mockRejectedValueOnce(new Error('provider details'))
    .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: reply, doctor_notes: '' }) });
  await expect(draftReplyVersions({}, [], {}, 'compare')).resolves.toEqual({ variants: [
    { version: 'v3.1', error: 'draft_unavailable' }, { version: 'v4.0', reply },
  ] });
  callTextAi.mockResolvedValueOnce({ content: reply })
    .mockRejectedValueOnce(Object.assign(new Error('consent revoked'), { code: 'AI_CONSENT_REQUIRED' }));
  await expect(draftReplyVersions({}, [], {}, 'compare')).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
});
