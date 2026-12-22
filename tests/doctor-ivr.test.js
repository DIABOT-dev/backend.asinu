const { randomUUID } = require('node:crypto');
const { questionSpeech, spokenQuestion, spokenSelection } = require('../src/services/doctor-ivr/question-speech');
const {
  validateQuestionSet,
  fixedFinal,
  nextQuestion,
  materializeGeneratedQuestions,
} = require('../src/services/doctor-ivr/question-set.schema');
function fixtureWav(seconds = 2) {
  const bytes = Buffer.alloc(44 + 16000 * 2 * seconds);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 44; i < bytes.length; i += 2)
    bytes.writeInt16LE(Math.round(Math.sin(i / 10) * 6000), i);
  return bytes;
}
function content() {
  return {
    title: 'Hỏi thêm tình trạng',
    est_duration_s: 150,
    greeting: 'Chào anh/chị.',
    closing: 'Cảm ơn anh/chị.',
    questions: [1, 2, 3]
      .map((n) => ({
        id: `q${n}`,
        text:
          n === 1
            ? 'Anh/chị thấy khó chịu từ khi nào?'
            : n === 2
              ? 'Tình trạng ảnh hưởng sinh hoạt thế nào?'
              : 'Anh/chị đã nghỉ ngơi đủ chưa?',
        options: [
          { id: `q${n}_a`, key: 1, label: 'Hôm nay', type: 'option' },
          { id: `q${n}_b`, key: 2, label: 'Từ hôm trước', type: 'option' },
          {
            id: `q${n}_x`,
            key: 3,
            label: 'Khác, nói câu trả lời',
            type: 'voice',
            max_record_s: 30,
          },
        ],
      }))
      .concat(fixedFinal()),
  };
}
function extendedSupplement(count) {
  return materializeGeneratedQuestions(
    {
      title: 'Hỏi thêm về tình trạng',
      questions: Array.from({ length: count }, (_, index) => ({
        focus: 'associated_symptom',
        text: `Anh có ghi nhận biểu hiện thứ ${index + 1} trong nhật ký không?`,
        answer_kind: 'yes_no',
      })),
    },
    'Anh',
    { guidedSupplement: true }
  );
}
describe('physician-reviewed IVR question contract', () => {
  test('reads each question with its own choices in one utterance and greets only once', () => {
    const value = content();
    const first = questionSpeech(value, 'q1');
    expect(first).toContain(value.greeting);
    expect(first).toContain('Một: Hôm nay. Hai: Từ hôm trước. Ba: Khác, nói câu trả lời.');
    expect(first).not.toContain(value.questions[1].text);
    expect(questionSpeech(value, 'q2')).not.toContain(value.greeting);
    expect(questionSpeech(value, 'q_final')).toContain('Cuối cùng,');
    expect(spokenQuestion({ text: 'Bác muốn trả lời thêm không?', options: [
      { key: 1, label: 'Có' }, { key: 2, label: 'Không' },
    ] })).toContain('Chọn một nếu câu trả lời là có. Chọn hai nếu câu trả lời là không.');
    expect(spokenSelection('Không')).toBe('Bạn đã chọn không. Đã ghi nhận câu trả lời.');
  });
  test('a yes/no question about hypertension medicine does not require measurement intervals', () => {
    const value = content();
    value.questions[0].text = 'Bác có đang dùng thuốc điều trị tăng huyết áp không?';
    value.questions[0].options[0].label = 'Có';
    value.questions[0].options[1].label = 'Không';
    expect(validateQuestionSet(value)).toBeTruthy();
    value.questions[0].text = 'Chỉ số huyết áp gần nhất của bác là bao nhiêu?';
    expect(() => validateQuestionSet(value)).toThrow('Câu hỏi số đo');
  });
  test('adds mandatory choices to a compact AI response without trusting AI alert suggestions', () => {
    const generated = materializeGeneratedQuestions(
      {
        title: 'Hỏi thêm tình trạng',
        questions: content()
          .questions.slice(0, 3)
          .map((q) => ({
            text: q.text,
            options: q.options
              .slice(0, 2)
              .map((o) => ({ label: o.label, suggested_red_flag: true })),
          })),
      },
      'Bác'
    );
    const valid = validateQuestionSet(generated);
    expect(valid.questions.at(-1)).toEqual(fixedFinal('Bác'));
    expect(valid.questions[0].options.at(-1)).toMatchObject({ type: 'voice', max_record_s: 30 });
    expect(valid.questions[0].options[0]).toMatchObject({ key: 1, suggested_red_flag: true });
    expect(valid.questions[0].options[0].red_flag).toBeUndefined();
    expect(valid.greeting).toContain('bác');
  });
  test('validates a short set and computes duration from actual content', () => {
    const result = validateQuestionSet(content());
    expect(result.est_duration_s).toBeLessThanOrEqual(180);
    expect(nextQuestion(result, 'q3', 'q3_a')).toBe('q_final');
    expect(nextQuestion(result, 'q_final', 'qf_no')).toBeNull();
  });
  test.each([
    'remove-final',
    'duplicate-option',
    'cycle',
    'missing-target',
    'voice-missing',
    'too-many',
    'duplicate-key',
    'numeric-gap',
    'numeric-overlap',
  ])('rejects %s before sending', (kind) => {
    const value = content();
    const q = value.questions[0];
    if (kind === 'remove-final') value.questions.pop();
    if (kind === 'duplicate-option') q.options[1].label = q.options[0].label;
    if (kind === 'cycle') q.options[0].next = 'q1';
    if (kind === 'missing-target') q.options[0].next = 'q_missing';
    if (kind === 'voice-missing') q.options.pop();
    if (kind === 'too-many')
      value.questions.splice(
        0,
        0,
        ...Array.from({ length: 6 }, (_, i) => ({ ...q, id: `extra${i}` }))
      );
    if (kind === 'duplicate-key') q.options[1].key = 1;
    if (kind.startsWith('numeric')) {
      q.text = 'Đường huyết của anh/chị là bao nhiêu?';
      q.unit = 'mmol/L';
      q.options[0].range = { min: null, max: 4, include_min: false, include_max: true };
      q.options[1].range = {
        min: kind === 'numeric-gap' ? 5 : 4,
        max: null,
        include_min: true,
        include_max: false,
      };
    }
    expect(() => validateQuestionSet(value)).toThrow();
  });
  test('accepts continuous non-overlapping numeric intervals', () => {
    const value = content(),
      q = value.questions[0];
    q.unit = 'mmol/L';
    q.text = 'Đường huyết của anh/chị trong khoảng nào?';
    q.options[0].label = 'Đến 4 mmol/L';
    q.options[0].range = { min: null, max: 4, include_min: false, include_max: true };
    q.options[1].label = 'Trên 4 mmol/L';
    q.options[1].range = { min: 4, max: null, include_min: false, include_max: false };
    expect(validateQuestionSet(value)).toBeTruthy();
  });
  test('the first session and a supplement both accept one selected content question', () => {
    const value = content();
    value.questions.splice(0, 2);
    expect(validateQuestionSet(value).questions).toHaveLength(2);
    expect(validateQuestionSet(value, { supplement: true }).questions).toHaveLength(2);
  });
  test('allows a supplementary draft longer than three minutes and enforces the five-minute limit', () => {
    const value = extendedSupplement(16);
    expect(() => validateQuestionSet(value)).toThrow('Nội dung đọc quá dài cho phiên 3 phút');
    const valid = validateQuestionSet(value, { supplement: true });
    expect(valid.questions).toHaveLength(17);
    expect(valid.est_duration_s).toBeGreaterThan(180);
    expect(valid.est_duration_s).toBeLessThanOrEqual(300);
    expect(() => validateQuestionSet(extendedSupplement(30), { supplement: true }))
      .toThrow('Nội dung đọc quá dài cho phiên 5 phút');
  });
  test('sends a long edited question set in the app with a recomputed duration', () => {
    const value = extendedSupplement(30);
    value.est_duration_s = 480;
    value.questions[0].text = 'Gần đây bác thường đi ngủ lúc mấy giờ?';
    const content = validateQuestionSet(value, { channel: 'app' });
    expect(content.questions).toHaveLength(31);
    expect(content.questions[0].text).toBe(value.questions[0].text);
    expect(content.est_duration_s).toBeGreaterThan(300);
    expect(() => validateQuestionSet(content, { channel: 'both', supplement: true }))
      .toThrow('Nội dung đọc quá dài cho phiên 5 phút');
  });
  test('the first session retains the three-minute limit', () => {
    const value = extendedSupplement(7);
    value.greeting = 'Chào anh. '.repeat(39);
    value.closing = 'Cảm ơn. '.repeat(45);
    value.questions.slice(0, -1).forEach((question, index) => {
      question.text = `Anh có ghi nhận biểu hiện thứ ${index + 1} trong nhật ký sức khỏe của mình từ hôm qua đến hôm nay không?`;
    });
    expect(() => validateQuestionSet(value)).toThrow('Nội dung đọc quá dài cho phiên 3 phút');
  });
  test('AI suggestions never count as a physician-confirmed red flag', () => {
    const value = content();
    value.questions[0].options[0].suggested_red_flag = true;
    expect(validateQuestionSet(value).questions[0].options[0].red_flag).toBeUndefined();
  });
});

describe('IVR encryption boundary', () => {
  beforeAll(() => {
    process.env.DOCTOR_IVR_ENCRYPTION_KEY = 'ab'.repeat(32);
  });
  test('encrypts with randomized IVs and binds ciphertext to owner and purpose', () => {
    const { seal, reveal } = require('../src/services/doctor-ivr/ivr.service');
    const a = seal(7, 'audio', 'private'),
      b = seal(7, 'audio', 'private');
    expect(a).not.toBe(b);
    expect(reveal(7, 'audio', a)).toBe('private');
    expect(() => reveal(8, 'audio', a)).toThrow();
    expect(() => reveal(7, 'report', a)).toThrow();
  });
});

const describeDb = process.env.DOCTOR_IVR_TEST_DATABASE_URL ? describe : describe.skip;
describeDb('IVR PostgreSQL workflow in an isolated fixture schema', () => {
  let pool, admin, ivr, worker, schema, synthesizeAudio, replyAi, clinicalContext, uploadVideo, removeVideo;
  let draftController;
  const replyNoticesMigration = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../db/migrations/155_doctor_ivr_reply_notices.sql'), 'utf8'
  );
  const input = {
    tenant_id: 'clinic-demo',
    task_id: 'ivr-fixture-task',
    app_user_id: '1',
    doctor_id: randomUUID(),
    doctor_name: 'Bác sĩ',
    operation: 'approve',
  };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const invoke = (operation, data) => ivr.doctorOperation(pool, { ...input, operation, data });
  const newTask = async (suffix) => {
    await pool.query(
      "UPDATE doctor_ivr_sessions SET status='cancelled' WHERE status IN ('draft','sent','in_progress','completed')"
    );
    input.task_id = `ivr-fixture-${suffix}`;
    await pool.query('INSERT INTO doctor_task_outbox(tenant_id,payload) VALUES($1,$2)', [
      input.tenant_id,
      {
        event_type: 'doctor.task.requested',
        payload: { app_user_id: '1', task_id: input.task_id, summary: 'Fixture' },
      },
    ]);
  };
  const answer = (s, question, option, extra = {}) =>
    ivr.patientAction(pool, 1, s.id, {
      action: 'answer',
      revision: s.revision,
      question_id: question,
      option_id: option,
      request_id: randomUUID(),
      ...extra,
    });
  beforeAll(async () => {
    const { Pool } = require('pg'),
      fs = require('fs'),
      url = new URL(process.env.DOCTOR_IVR_TEST_DATABASE_URL);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      throw new Error('Only a local fixture database is allowed');
    process.env.DOCTOR_IVR_ENABLED = 'true';
    process.env.DOCTOR_IVR_ENCRYPTION_KEY = 'ab'.repeat(32);
    process.env.JWT_SECRET = 'ivr-fixture-jwt';
    admin = new Pool({ connectionString: url.toString() });
    schema = `ivr_test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({
      connectionString: url.toString(),
      options: `-c search_path=${schema},public`,
    });
    await pool.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,deleted_at TIMESTAMPTZ,fcm_token TEXT,voip_push_token TEXT,voip_push_environment TEXT,language_preference TEXT);INSERT INTO users(id) VALUES(1),(2);
   CREATE TABLE user_onboarding_profiles(user_id INTEGER PRIMARY KEY, birth_year INTEGER, age INTEGER, gender TEXT, date_of_birth DATE);
   CREATE TABLE checkin_call_attempts(target_user_id INTEGER,state TEXT,ring_deadline TIMESTAMPTZ,confirm_deadline TIMESTAMPTZ);
   CREATE TABLE doctor_task_outbox(id SERIAL,tenant_id TEXT,payload JSONB,status TEXT DEFAULT 'pending',created_at TIMESTAMPTZ DEFAULT NOW());
   CREATE TABLE doctor_task_lifecycle_events(event_id TEXT,tenant_id TEXT,task_id TEXT,status TEXT,doctor_ref TEXT,payload JSONB,occurred_at TIMESTAMPTZ,created_at TIMESTAMPTZ);
   CREATE TABLE doctor_privacy_request_receipts(user_id INTEGER,tenant_id TEXT,action TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT NOW());
   CREATE TABLE user_ai_consents(user_id INTEGER,version TEXT,providers JSONB,revoked_at TIMESTAMPTZ);
  `);
    const consent = require('../src/services/ai/ai-consent.service');
    await pool.query('INSERT INTO user_ai_consents(user_id,version,providers) VALUES(1,$1,$2)', [
      consent.AI_CONSENT_VERSION,
      JSON.stringify(consent.AI_PROVIDERS),
    ]);
    await pool.query('INSERT INTO doctor_task_outbox(tenant_id,payload) VALUES($1,$2)', [
      input.tenant_id,
      {
        event_type: 'doctor.task.requested',
        payload: { app_user_id: '1', task_id: input.task_id, summary: 'Fixture' },
      },
    ]);
    for (const migration of [
      '017_health_notifications.sql',
      '045_notification_priority.sql',
      '081_doctor_patient_records.sql',
      '082_private_media_delivery.sql',
      '082_doctor_task_messages.sql',
      '085_doctor_chat_messenger_features.sql',
      '101_notification_delivery.sql',
      '109_encrypted_message_storage.sql',
      '139_doctor_chat_interactions.sql',
      '141_doctor_checkin_attachment.sql',
    ]) {
      await pool.query(fs.readFileSync(require('path').join(__dirname, '../db/migrations', migration), 'utf8'));
    }
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/116_doctor_ivr_pilot.sql'),
        'utf8'
      )
    );
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/117_doctor_ivr_template_privacy.sql'),
        'utf8'
      )
    );
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/118_doctor_ivr_outbox_recovery.sql'),
        'utf8'
      )
    );
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/120_doctor_ivr_delivery_policy.sql'),
        'utf8'
      )
    );
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/121_doctor_ivr_question_metrics.sql'),
        'utf8'
      )
    );
    await pool.query(
      fs.readFileSync(
        require('path').join(__dirname, '../db/migrations/122_doctor_ivr_device_capabilities.sql'),
        'utf8'
      )
    );
    await pool.query(fs.readFileSync(
      require('path').join(__dirname, '../db/migrations/145_doctor_ivr_text_answers.sql'), 'utf8'
    ));
    await pool.query(replyNoticesMigration);
    jest.resetModules();
    const audioService = require('../src/services/checkin-call/audio.service');
    synthesizeAudio = jest.spyOn(audioService, 'synthesizeText').mockResolvedValue({
      audio_data: Buffer.from('fixture-tts'),
      mime_type: 'audio/mpeg',
      audio_version: audioService.audioVersion('vi'),
    });
    jest
      .spyOn(require('../src/services/notification/basic.notification.service'), 'sendAndSave')
      .mockResolvedValue(true);
    jest
      .spyOn(require('../src/services/integrations/doctor-task.service'), 'deliverDoctorRequest')
      .mockResolvedValue({ status: 200, data: {} });
    replyAi = jest.spyOn(require('../src/services/ai/ai.service'), 'callTextAi').mockResolvedValue({
      content: JSON.stringify({
        summary: 'Đã nhận thông tin.',
        draft_reply: 'Bác sĩ đã xem các câu trả lời.',
      }),
    });
    clinicalContext = jest.spyOn(
      require('../src/services/integrations/doctor-context.service'),
      'loadDoctorClinicalContext'
    );
    jest
      .spyOn(require('../src/services/ai/providers/openai'), 'getWhisperTranscription')
      .mockResolvedValue('Câu trả lời bằng giọng nói.');
    const cloudinary = require('../src/services/media/cloudinary-upload.service');
    uploadVideo = jest.spyOn(cloudinary, 'uploadBuffer').mockRejectedValue(new Error('Unexpected upload'));
    removeVideo = jest.spyOn(cloudinary, 'deleteAsset').mockResolvedValue(undefined);
    const privateMedia = require('../src/services/media/private-media.service');
    jest.spyOn(privateMedia, 'requirePrivateDeliveryConfig').mockImplementation(() => {});
    jest.spyOn(privateMedia, 'authenticatedAssetUrl').mockImplementation((_id, _type, _delivery, mime) =>
      mime === 'video/mp4' ? 'https://fixture.invalid/private-video?expires_at=123' : null
    );
    ivr = require('../src/services/doctor-ivr/ivr.service');
    const { createDoctorIvrController } = require('../src/controllers/doctor-ivr.controller');
    draftController = createDoctorIvrController(pool).doctorOperation;
    jest.resetModules();
    // Reload the worker after spies so every external side effect remains mocked.
    // The service itself stays connected to the same isolated Pool.
    jest.doMock('../src/services/checkin-call/audio.service', () => ({
      ...jest.requireActual('../src/services/checkin-call/audio.service'),
      synthesizeText: jest.fn(async () => ({
        audio_data: Buffer.from('fixture-tts'),
        mime_type: 'audio/mpeg',
      })),
    }));
    jest.doMock('../src/services/notification/basic.notification.service', () => ({
      sendAndSave: jest.fn(async () => true),
    }));
    jest.doMock('../src/services/notification/notification-dispatch.service', () => ({
      ...jest.requireActual('../src/services/notification/notification-dispatch.service'),
      deliverNotification: jest.fn(async () => ({ ok: true })),
    }));
    jest.doMock('../src/services/integrations/doctor-task.service', () => ({
      ...jest.requireActual('../src/services/integrations/doctor-task.service'),
      deliverDoctorRequest: jest.fn(async () => ({ status: 200, data: {} })),
    }));
    jest.doMock('../src/services/ai/ai.service', () => ({
      callTextAi: jest.fn(async () => ({
        content: JSON.stringify({
          summary: 'Đã nhận thông tin.',
          draft_reply: 'Bác sĩ đã xem các câu trả lời.',
        }),
      })),
    }));
    jest.doMock('../src/services/ai/providers/openai', () => ({
      getWhisperTranscription: jest.fn(async () => 'Câu trả lời bằng giọng nói.'),
    }));
    jest.doMock('../src/services/notification/fcm.notification.service', () => ({
      sendFcmNotification: jest.fn(async () => ({ ok: true })),
    }));
    jest.doMock('../src/services/notification/apns.voip.service', () => ({
      sendVoipNotification: jest.fn(async () => ({ ok: true })),
    }));
    worker = require('../src/services/doctor-ivr/ivr.worker');
  });
  afterAll(async () => {
    await pool?.end();
    if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin?.end();
    jest.restoreAllMocks();
  });
  test('approve → listen/choose → report → physician reply → acknowledge, with ownership, revisions and immutable versions', async () => {
    const value = content();
    value.questions[0].options[1].red_flag = true;
    const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
    const loadChat = () => listMessages(pool, input.tenant_id, input.task_id, 1);
    await invoke('save', { content: value });
    expect((await loadChat()).messages).toEqual([]);
    const sent = await invoke('approve', { content: value });
    expect((await loadChat()).messages).toMatchObject([
      {
        id: sent.message_id,
        sender_type: 'system',
        ivr_session_id: sent.session_id,
        ivr_session_status: 'draft',
        content: 'Bác sĩ đã gửi câu hỏi',
      },
    ]);
    expect((await loadChat()).messages[0]).not.toHaveProperty('ivr_doctor_id');
    const doctorChat = await listMessages(
      pool,
      input.tenant_id,
      input.task_id,
      1,
      'doctor',
      input.doctor_id
    );
    expect(doctorChat.messages[0]).toMatchObject({
      ivr_session_id: sent.session_id,
      ivr_doctor_id: input.doctor_id,
      sender_name: input.doctor_name,
    });
    const { sendAndSave } = require('../src/services/notification/basic.notification.service');
    sendAndSave.mockResolvedValue(false);
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, sent.session_id);
    expect(s.status).toBe('sent');
    expect((await loadChat()).messages[0].ivr_session_status).toBe('sent');
    expect(s.content.questions[0].speech_text).toBe(questionSpeech(value, 'q1'));
    expect(s.content.questions[0].options[1].red_flag).toBeUndefined();
    await expect(ivr.patientGet(pool, 2, s.id)).rejects.toMatchObject({ statusCode: 404 });
    const requestId = randomUUID();
    s = await answer(s, 'q1', 'q1_b', { request_id: requestId });
    expect(s.current_question_id).toBe('q2');
    await pool.query(
      "UPDATE doctor_ivr_sessions SET remind_at=date_trunc('milliseconds', NOW())-INTERVAL '1 second'+INTERVAL '123 microseconds' WHERE id=$1",
      [s.id]
    );
    sendAndSave.mockClear().mockResolvedValue(true);
    await worker.runDoctorIvrWorker(pool);
    expect(sendAndSave).toHaveBeenCalledWith(
      pool,
      1,
      'doctor_ivr_session',
      'Bác sĩ đã gửi câu hỏi',
      expect.any(String),
      expect.objectContaining({ sessionId: sent.session_id }),
      'high',
      { waitForPush: false }
    );
    const { rows: [reminder] } = await pool.query(
      'SELECT reminder_count,remind_at FROM doctor_ivr_sessions WHERE id=$1',
      [s.id]
    );
    expect(reminder).toMatchObject({ reminder_count: 1, remind_at: null });
    sendAndSave.mockClear();
    await worker.runDoctorIvrWorker(pool);
    expect(sendAndSave).not.toHaveBeenCalled();
    expect(
      (await pool.query("SELECT 1 FROM doctor_ivr_events WHERE event_type='red_flag.detected'"))
        .rowCount
    ).toBe(1);
    expect(
      (await ivr.patientAction(pool, 1, s.id, { action: 'answer', request_id: requestId })).revision
    ).toBe(s.revision);
    await expect(invoke('approve', {
      content: value,
      replace_session_id: sent.session_id,
    })).rejects.toMatchObject({
      code: 'IVR_SESSION_ACTIVE',
    });
    expect((await ivr.patientGet(pool, 1, s.id)).answers).toMatchObject([
      { question_id: 'q1', option_id: 'q1_b' },
    ]);
    expect((await loadChat()).messages).toHaveLength(1);
    await expect(invoke('cancel', { session_id: s.id })).rejects.toMatchObject({
      code: 'IVR_ALREADY_STARTED',
    });
    await expect(answer({ ...s, revision: 0 }, 'q2', 'q2_a')).rejects.toMatchObject({
      code: 'IVR_STALE_REVISION',
    });
    s = await ivr.patientAction(pool, 1, s.id, { action: 'back', revision: s.revision });
    expect(s.current_question_id).toBe('q1');
    expect(s.answers).toHaveLength(0);
    s = await answer(s, 'q1', 'q1_a');
    s = await answer(s, 'q2', 'q2_a');
    s = await answer(s, 'q3', 'q3_a');
    const finalRequest = randomUUID();
    s = await answer(s, 'q_final', 'qf_no', { request_id: finalRequest });
    expect(s.status).toBe('completed');
    expect(
      (await ivr.patientAction(pool, 1, s.id, { action: 'answer', request_id: finalRequest }))
        .status
    ).toBe('completed');
    const notice = { sender_type: 'system', content: 'Bệnh nhân đã trả lời câu hỏi lần 1.' };
    const messages = (await loadChat()).messages;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject(notice);
    const doctorMessages = (await listMessages(
      pool, input.tenant_id, input.task_id, 1, 'doctor', input.doctor_id
    )).messages;
    expect(doctorMessages[1]).toMatchObject(notice);
    expect(doctorMessages[1]).not.toHaveProperty('ivr_session_id');
    await worker.runDoctorIvrWorker(pool);
    const listed = await invoke('list');
    s = listed.sessions[0];
    expect(s.status).toBe('reported');
    expect(s.report.red_flags).toHaveLength(0);
    expect(s.report.red_flag_history).toHaveLength(1);
    expect(s.report.summary).toBe('Đã nhận thông tin.');
    await expect(invoke('approve', {
      content: value,
      replace_session_id: sent.session_id,
    })).rejects.toMatchObject({
      code: 'IVR_SESSION_CHANGED',
    });
    await expect(
      invoke('reply', { session_id: s.id, reply: 'Bác đang dùng thuốc gì không ạ?' })
    ).rejects.toMatchObject({ code: 'IVR_REPLY_NEEDS_FOLLOW_UP' });
    expect((await ivr.patientGet(pool, 1, s.id)).status).toBe('reported');
    await expect(ivr.replyAudio(pool, 1, s.id)).rejects.toMatchObject({ statusCode: 404 });
    const summary = 'Bác nên mang nhật ký đến buổi tái khám.';
    const explanation = 'Nhật ký giúp theo dõi các thay đổi bác đã mô tả.';
    const reply = `${summary}\n\n${explanation}`;
    const synthesisBeforeReply = synthesizeAudio.mock.calls.length;
    await invoke('reply', { session_id: s.id, reply, reply_presentation: 'summary_first' });
    s = await ivr.patientGet(pool, 1, s.id);
    expect(s.doctor_reply).toBe(reply);
    expect(s.doctor_reply_sections).toEqual({ summary, explanation });
    expect(synthesizeAudio).toHaveBeenCalledTimes(synthesisBeforeReply);
    expect(s).toMatchObject({ tenant_id: input.tenant_id, follow_up_chat_open: true });
    expect(s.report).toBeNull();
    await expect(ivr.replyAudio(pool, 2, s.id)).rejects.toMatchObject({ statusCode: 404 });
    const recording = await ivr.replyAudio(pool, 1, s.id);
    expect(recording).toEqual({
      base64: Buffer.from('fixture-tts').toString('base64'),
      mimeType: 'audio/mpeg',
    });
    expect(synthesizeAudio).toHaveBeenLastCalledWith(`${summary} ${explanation}`, 'vi', expect.any(Object));
    await expect(ivr.replyAudio(pool, 1, s.id, undefined, 'explanation')).resolves.toEqual(recording);
    expect(synthesizeAudio).toHaveBeenLastCalledWith(explanation, 'vi', expect.any(Object));
    s = await ivr.patientAction(pool, 1, s.id, { action: 'ack' });
    expect(s.status).toBe('closed');
    const followUpUntil = new Date(Date.now() + 60_000).toISOString();
    await pool.query(
      `INSERT INTO doctor_task_lifecycle_events(tenant_id, task_id, status, doctor_ref, payload, occurred_at, created_at)
       VALUES($1, $2, 'completed', $3, $4, NOW(), NOW())`,
      [input.tenant_id, input.task_id, input.doctor_id, { follow_up_until: followUpUntil }]
    );
    await expect(ivr.patientGet(pool, 1, s.id)).resolves.toMatchObject({
      status: 'closed', follow_up_chat_open: true, follow_up_until: followUpUntil,
    });
    const videoBytes = Buffer.from('1a45dfa3666978747572652d766964656f', 'hex');
    const video = {
      session_id: s.id, request_id: randomUUID(), mime_type: 'video/webm',
      video_base64: videoBytes.toString('base64'),
    };
    uploadVideo.mockResolvedValueOnce({
      public_id: 'fixture/additional-video', secure_url: 'https://fixture.invalid/authenticated/video',
      bytes: videoBytes.length, format: 'mp4', width: 640, audio: { codec: 'aac' }, duration: 24,
    });
    await expect(invoke('reply_video', video)).resolves.toEqual({ id: s.id });
    await expect(invoke('reply_video', video)).resolves.toEqual({ id: s.id, duplicate: true });
    await expect(ivr.patientGet(pool, 1, s.id)).resolves.toMatchObject({
      status: 'closed', doctor_reply: s.doctor_reply, replied_at: s.replied_at,
      doctor_reply_sections: { summary, explanation },
      doctor_reply_video: { url: 'https://fixture.invalid/private-video?expires_at=123' },
    });
    const videoEvents = await pool.query(
      'SELECT event_type FROM doctor_ivr_events WHERE session_id=$1 AND event_type IN ($2,$3) ORDER BY created_at',
      [s.id, 'session.replied', 'reply.video_added']
    );
    expect(videoEvents.rows.map(({ event_type }) => event_type)).toEqual(['session.replied', 'reply.video_added']);
    expect((await ivr.patientAction(pool, 1, s.id, { action: 'ack' })).status).toBe('closed');
    const synthesisCount = synthesizeAudio.mock.calls.length;
    await expect(ivr.replyAudio(pool, 1, s.id)).resolves.toEqual(recording);
    expect(synthesizeAudio).toHaveBeenCalledTimes(synthesisCount);
    await pool.query(
      `UPDATE doctor_task_lifecycle_events SET payload=$3 WHERE tenant_id=$1 AND task_id=$2`,
      [input.tenant_id, input.task_id, { follow_up_until: new Date(Date.now() - 1000).toISOString() }]
    );
    await expect(ivr.patientGet(pool, 1, s.id)).resolves.toMatchObject({ follow_up_chat_open: false });
    await expect(invoke('reply_video', video)).rejects.toMatchObject({ code: 'IVR_TASK_CLOSED' });
  });
  test('reads a saved choice through cached VieNeu audio scoped to the patient and question', async () => {
    await newTask('answer-audio');
    const questions = content();
    questions.questions[0].options[1].red_flag = true;
    const { session_id: id } = await invoke('approve', { content: questions });
    await worker.runDoctorIvrWorker(pool);
    let session = await ivr.patientAction(pool, 1, id, { action: 'start' });
    for (const [user, question, option] of [
      [2, 'q1', 'q1_a'], [1, 'q2', 'q2_a'], [1, 'q1', 'q1_x'],
    ]) {
      await expect(ivr.answerAudio(pool, user, id, question, option)).rejects.toMatchObject({
        statusCode: 404,
      });
    }
    synthesizeAudio.mockClear();
    const load = () => ivr.answerAudio(pool, 1, id, 'q1', 'q1_b');
    const [prefetched, concurrent] = await Promise.all([load(), load()]);
    expect(prefetched).toEqual({ base64: Buffer.from('fixture-tts').toString('base64'), mimeType: 'audio/mpeg' });
    expect(concurrent).toEqual(prefetched);
    expect(synthesizeAudio).toHaveBeenCalledTimes(1);
    expect(synthesizeAudio).toHaveBeenCalledWith('Bạn đã chọn: Từ hôm trước.', 'vi', expect.objectContaining({ timeoutMs: 8000 }));
    session = await answer(session, 'q1', 'q1_b');
    expect(session.current_question_id).toBe('q2');
    await expect(load()).resolves.toEqual(prefetched);
    await expect(ivr.answerAudio(pool, 1, id, 'q1', 'q1_a')).rejects.toMatchObject({ statusCode: 404 });
    expect(synthesizeAudio).toHaveBeenCalledTimes(1);
    await expect(ivr.closingAudio(pool, 1, id)).rejects.toMatchObject({ statusCode: 404 });
    session = await answer(session, 'q2', 'q2_a');
    session = await answer(session, 'q3', 'q3_a');
    session = await answer(session, 'q_final', 'qf_no');
    expect(session.status).toBe('completed');
    const safety = 'Hướng dẫn an toàn dùng trong kiểm thử.';
    await pool.query('UPDATE doctor_ivr_sessions SET policy = policy || $2::jsonb WHERE id=$1', [
      id,
      JSON.stringify({ safety_message: safety }),
    ]);
    await expect(ivr.closingAudio(pool, 2, id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(ivr.closingAudio(pool, 1, id)).resolves.toEqual(prefetched);
    expect(synthesizeAudio).toHaveBeenLastCalledWith(`${questions.closing} ${safety}`, 'vi', expect.objectContaining({ timeoutMs: 8000 }));
    const confirmation = 'Asinu đã ghi nhận các câu trả lời của bác.';
    await expect(ivr.closingAudio(pool, 1, id, undefined, 'confirmation')).resolves.toEqual(prefetched);
    expect(synthesizeAudio).toHaveBeenLastCalledWith(confirmation, 'vi', expect.objectContaining({ timeoutMs: 8000 }));
    await expect(ivr.closingAudio(pool, 1, id, undefined, 'both')).resolves.toEqual(prefetched);
    expect(synthesizeAudio).toHaveBeenLastCalledWith(`${confirmation} ${safety}`, 'vi', expect.objectContaining({ timeoutMs: 8000 }));
    await expect(ivr.closingAudio(pool, 1, id, undefined, 'safety')).resolves.toEqual(prefetched);
    expect(synthesizeAudio).toHaveBeenLastCalledWith(safety, 'vi', expect.objectContaining({ timeoutMs: 8000 }));
  });
  test('accepts typed text for an open answer and keeps it in the report without transcription', async () => {
    await newTask('typed-open-answer');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let session = await ivr.patientGet(pool, 1, created.session_id);
    const text = 'Tôi muốn hỏi thêm về kết quả.';
    await expect(answer(session, 'q1', 'q1_a', { text_answer: text }))
      .rejects.toMatchObject({ code: 'IVR_INVALID_ANSWER' });
    for (const questionId of ['q1', 'q2', 'q3']) {
      session = await answer(session, questionId, `${questionId}_a`);
    }
    const { createDoctorIvrController } = require('../src/controllers/doctor-ivr.controller');
    const handler = createDoctorIvrController(pool).patientAction;
    const res = { json: jest.fn(), set: jest.fn().mockReturnThis(), status: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await handler({ user: { id: 1 }, params: { id: session.id }, body: {
      action: 'answer', question_id: 'q_final', option_id: 'qf_yes', revision: session.revision,
      request_id: randomUUID(), text_answer: ` ${text} `,
    } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      status: 'completed', answers: expect.arrayContaining([expect.objectContaining({
        question_id: 'q_final', answer_type: 'text', transcript: text, audio_url: null, stt_status: 'none',
      })]),
    }) }));
    const { rows: [stored] } = await pool.query(
      "SELECT transcript_enc, audio_enc FROM doctor_ivr_answers WHERE session_id=$1 AND question_id='q_final'",
      [session.id]
    );
    expect(stored.transcript_enc).not.toContain(text);
    expect(stored.audio_enc).toBeNull();
    await worker.runDoctorIvrWorker(pool);
    const report = (await invoke('list')).sessions[0].report;
    expect(report.answers.at(-1)).toMatchObject({ answer: text, type: 'text' });
  });
  test('private templates remain encrypted and feature flag stops new sessions', async () => {
    await invoke('template', { content: clone(content()), name: 'Mẫu riêng' });
    const row = (await pool.query('SELECT * FROM doctor_ivr_templates')).rows[0];
    expect(row.content_enc).not.toContain('Anh/chị');
    expect((await invoke('list')).templates[0].content.greeting).toBe('');
    process.env.DOCTOR_IVR_ENABLED = 'false';
    await expect(invoke('save', { content: content() })).rejects.toMatchObject({
      code: 'IVR_DISABLED',
    });
    process.env.DOCTOR_IVR_ENABLED = 'true';
  });
  test('an AI follow-up becomes a doctor review state, not a patient result or a closed case', async () => {
    await newTask('needs-follow-up');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    for (const q of content().questions) s = await answer(s, q.id, q.options[0].id);
    require('../src/services/ai/ai.service').callTextAi.mockResolvedValueOnce({
      content: JSON.stringify({
        summary: 'Chưa rõ thông tin bệnh nhân muốn hỏi.',
        draft_reply: 'Bác có thể chia sẻ thêm giờ ngủ không ạ?',
        needs_follow_up: false,
      }),
    });
    await worker.runDoctorIvrWorker(pool);
    const state = (await invoke('list')).sessions[0];
    expect(state.status).toBe('reported');
    expect(state.report).toMatchObject({ needs_follow_up: true, draft_reply: '' });
    expect((await ivr.patientGet(pool, 1, state.id)).doctor_reply).toBeNull();
    await expect(ivr.patientAction(pool, 1, state.id, { action: 'ack' })).rejects.toMatchObject({
      code: 'IVR_REPLY_NOT_READY',
    });
    const extra = content();
    extra.questions.splice(0, 2);
    const followUp = await invoke('approve', { content: extra, supplement: true });
    await worker.runDoctorIvrWorker(pool);
    await pool.query(
      "UPDATE doctor_ivr_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",
      [followUp.session_id]
    );
    await worker.runDoctorIvrWorker(pool);
    expect((await ivr.patientGet(pool, 1, followUp.session_id)).status).toBe('expired');
    clinicalContext.mockResolvedValueOnce({ conversation: [], profile: {} });
    const reply = 'Qua trao đổi với bạn, bác sĩ nhận định cần xem lại thông tin đã gửi.\n\nNhật ký sẽ giúp đối chiếu các mốc đã trao đổi.';
    replyAi.mockResolvedValueOnce({ content: JSON.stringify({ reply }) });
    await expect(invoke('draft_reply', { session_id: followUp.session_id })).resolves.toMatchObject({
      reply,
    });
    await invoke('reply', { session_id: followUp.session_id, reply });
    expect((await invoke('list')).supplement_rounds).toEqual({ used: 1, limit: 3, can_start: false });
    await expect(invoke('approve', { content: extra, supplement: true }))
      .rejects.toMatchObject({ code: 'IVR_SUPPLEMENT_TOO_LATE' });
  });
  test('an explicit skip is persisted as missing information, never as a negative answer', async () => {
    await newTask('explicit-skip');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    s = await ivr.patientAction(pool, 1, s.id, {
      action: 'answer',
      question_id: 'q1',
      revision: s.revision,
      request_id: randomUUID(),
      skip_reason: 'user_skip',
    });
    expect(s.current_question_id).toBe('q2');
    expect(s.answers[0]).toMatchObject({
      answer_type: 'skip',
      skip_reason: 'user_skip',
      option_id: null,
    });
    for (const questionId of ['q2', 'q3', 'q_final']) {
      s = await answer(s, questionId, undefined, { skip_reason: 'user_skip' });
    }
    expect(s.status).toBe('completed');
    const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
    const { messages } = await listMessages(pool, input.tenant_id, input.task_id, 1);
    expect(messages).toHaveLength(1);
    expect(messages[0].ivr_session_id).toBe(created.session_id);
  });
  test('keeps one active immutable version under concurrent approvals', async () => {
    await newTask('concurrent');
    await Promise.all([
      invoke('approve', { content: content() }),
      invoke('approve', { content: content() }),
    ]);
    const sessions = (await invoke('list')).sessions;
    expect(sessions.filter((s) => s.status === 'draft')).toHaveLength(1);
    expect(sessions.filter((s) => s.status === 'cancelled')).toHaveLength(1);
    expect(new Set(sessions.map((s) => s.version)).size).toBe(2);
  });
  test('concurrent retries of one answer commit progress and its audit only once', async () => {
    await newTask('simultaneous-retry');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const s = await ivr.patientGet(pool, 1, created.session_id);
    const requestId = randomUUID();
    const results = await Promise.all([
      answer(s, 'q1', 'q1_a', { request_id: requestId }),
      answer(s, 'q1', 'q1_a', { request_id: requestId }),
    ]);
    expect(results.map((value) => value.revision)).toEqual([1, 1]);
    const saved = await ivr.patientGet(pool, 1, s.id);
    expect(saved.current_question_id).toBe('q2');
    expect(saved.answers).toHaveLength(1);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM doctor_ivr_events WHERE session_id=$1 AND event_type='answer.recorded'",
          [s.id]
        )
      ).rowCount
    ).toBe(1);
  });
  test('two devices answering the same revision cannot overwrite one another', async () => {
    await newTask('two-devices');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const s = await ivr.patientGet(pool, 1, created.session_id);
    const results = await Promise.allSettled([answer(s, 'q1', 'q1_a'), answer(s, 'q1', 'q1_b')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected').reason.code).toBe(
      'IVR_STALE_REVISION'
    );
    const saved = await ivr.patientGet(pool, 1, s.id);
    expect(saved.revision).toBe(1);
    expect(saved.answers).toHaveLength(1);
    expect(saved.answers[0].option_id).toBe(
      results.find((result) => result.status === 'fulfilled').value.answers[0].option_id
    );
  });
  test('a cancelled invitation cannot be restarted or answered', async () => {
    await newTask('cancelled-invitation');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const s = await ivr.patientGet(pool, 1, created.session_id);
    await invoke('cancel', { session_id: s.id });
    const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
    expect((await listMessages(pool, input.tenant_id, input.task_id, 1)).messages).toMatchObject([
      { ivr_session_id: s.id, ivr_session_status: 'cancelled' },
    ]);
    await expect(ivr.patientAction(pool, 1, s.id, { action: 'start' })).rejects.toMatchObject({
      code: 'IVR_SESSION_ENDED',
    });
    await expect(answer(s, 'q1', 'q1_a')).rejects.toMatchObject({ code: 'IVR_SESSION_ENDED' });
    expect((await ivr.patientGet(pool, 1, s.id)).answers).toHaveLength(0);
  });
  test('replacing an unopened invitation edits the existing chat message', async () => {
    await newTask('replacement-invitations');
    const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
    const loadChat = () => listMessages(pool, input.tenant_id, input.task_id, 1);
    const original = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const originalMessage = (await loadChat()).messages[0];
    const edited = extendedSupplement(30);
    edited.questions[0].text = 'Gần đây bác thường đi ngủ lúc mấy giờ?';
    await invoke('save', { content: edited, replace_session_id: original.session_id });
    const sent = await invoke('approve', {
      channel: 'app',
      content: edited,
      replace_session_id: original.session_id,
    });
    await worker.runDoctorIvrWorker(pool);
    expect((await loadChat()).messages).toEqual([
      expect.objectContaining({
        id: originalMessage.id,
        edited_at: expect.any(Date),
        ivr_session_id: sent.session_id,
        ivr_session_status: 'sent',
      }),
    ]);
    await expect(
      ivr.patientAction(pool, 1, original.session_id, { action: 'start' })
    ).rejects.toMatchObject({ code: 'IVR_SESSION_ENDED' });
    await expect(
      ivr.patientAction(pool, 1, sent.session_id, { action: 'start' })
    ).resolves.toMatchObject({ status: 'in_progress' });
    const replacement = await ivr.patientGet(pool, 1, sent.session_id);
    expect(replacement.content.questions).toHaveLength(31);
    expect(replacement.content.questions[0].text).toBe(edited.questions[0].text);
  });
  test('an expired unanswered session stays expired without fabricating a report', async () => {
    await newTask('unanswered-expiry');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    await pool.query(
      "UPDATE doctor_ivr_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",
      [created.session_id]
    );
    await worker.runDoctorIvrWorker(pool);
    const s = await ivr.patientGet(pool, 1, created.session_id);
    expect(s.status).toBe('expired');
    expect(s.answers).toHaveLength(0);
    expect(
      (await pool.query('SELECT 1 FROM doctor_ivr_reports WHERE session_id=$1', [s.id])).rowCount
    ).toBe(0);
    await expect(ivr.patientAction(pool, 1, s.id, { action: 'start' })).rejects.toMatchObject({
      code: 'IVR_SESSION_ENDED',
    });
  });
  test('resumes a branch, completes three supplementary rounds and drafts the reply from the entire case', async () => {
    await newTask('branch');
    const questions = content();
    questions.questions[0].options[0].next = 'q3';
    const created = await invoke('approve', { content: questions });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    s = await answer(s, 'q1', 'q1_a');
    expect(s.current_question_id).toBe('q3');
    expect((await ivr.patientGet(pool, 1, s.id)).current_question_id).toBe('q3');
    await pool.query(
      "UPDATE doctor_ivr_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",
      [s.id]
    );
    await worker.runDoctorIvrWorker(pool);
    await worker.runDoctorIvrWorker(pool);
    const prior = (await invoke('list')).sessions[0];
    expect(prior.status).toBe('reported');
    expect(prior.report.completion).toBe('partial');
    const extra = validateQuestionSet(extendedSupplement(16), { supplement: true });
    for (let round = 1; round <= 3; round++) {
      const supplement = await invoke('approve', { content: extra, supplement: true });
      if (round === 1) {
        await expect(invoke('approve', { content: extra, supplement: true }))
          .rejects.toMatchObject({ code: 'IVR_SUPPLEMENT_NOT_READY' });
      }
      await worker.runDoctorIvrWorker(pool);
      s = await ivr.patientGet(pool, 1, supplement.session_id);
      expect(s.is_supplement).toBe(true);
      expect(s.content.questions).toHaveLength(17);
      for (const question of s.content.questions.slice(0, -1))
        s = await answer(s, question.id, question.options[0].id);
      expect(s.current_question_id).toBe('q_final');
      s = await answer(s, 'q_final', 'qf_no');
      await worker.runDoctorIvrWorker(pool);
      expect((await invoke('list')).supplement_rounds).toEqual({
        used: round, limit: 3, can_start: round < 3,
      });
    }
    const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
    const { messages } = await listMessages(
      pool, input.tenant_id, input.task_id, 1, 'doctor', input.doctor_id
    );
    expect(messages.filter((message) => message.sender_type === 'system').map((message) => message.content))
      .toEqual([2, 3, 4].map((round) => `Bệnh nhân đã trả lời câu hỏi lần ${round}.`));
    await expect(invoke('approve', { content: extra, supplement: true })).rejects.toMatchObject({
      code: 'IVR_SUPPLEMENT_LIMIT',
    });
    await expect(
      invoke('reply', { session_id: prior.id, reply: 'Nội dung trả lời.' })
    ).rejects.toMatchObject({ code: 'IVR_NEWER_SESSION' });
    const conversation = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? 'doctor' : 'patient',
      message: `Nội dung của lượt chat ${index + 1}.`,
    }));
    const clinicalIntake = { symptom_onset: 'today' };
    clinicalContext.mockResolvedValueOnce({
      initial_patient_statement: { message: 'Lý do tư vấn.' },
      conversation,
      clinical_intake: clinicalIntake,
      profile: { conditions: ['Tăng huyết áp'] },
      blood_pressure: [{ systolic: 126, diastolic: 79, occurred_at: '2026-10-20T07:00:00Z' }],
    });
    const conclusion = 'Qua trao đổi với bạn, bác sĩ nhận định cần đối chiếu thêm các mốc trong nhật ký.';
    const draftDetails = 'Khi gặp bác sĩ, bạn hãy cho bác sĩ biết thời điểm bắt đầu ghi nhật ký.';
    const draft = `${conclusion}\n\n${draftDetails}`;
    const doctorNotes = 'Xem lại mốc thời gian trong nhật ký.';
    const opinion = 'Giải thích mục đích của việc đem theo nhật ký.';
    const requestDraft = async (data) => {
      const response = { set: jest.fn().mockReturnThis(), json: jest.fn(), status: jest.fn() };
      const next = jest.fn();
      await draftController({ body: { ...input, operation: 'draft_reply', data } }, response, next);
      expect(next).not.toHaveBeenCalled();
      expect(response.status).not.toHaveBeenCalled();
      return response.json.mock.calls[0][0].data;
    };
    replyAi
      .mockResolvedValueOnce({ content: JSON.stringify({ reply: 'Anh có thể chia sẻ thêm không?' }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: draft, doctor_notes: doctorNotes }) });
    await expect(requestDraft({ session_id: s.id, doctor_opinion: ` ${opinion} ` })).resolves.toEqual({
      reply: draft,
      doctor_notes: doctorNotes,
    });
    const prompt = JSON.parse(replyAi.mock.calls.at(-1)[0].prompt);
    expect(prompt.retry_instruction).toContain('Loại bỏ mọi câu hỏi, dấu hỏi');
    expect(prompt).toMatchObject({
      doctor_opinion: opinion,
      conversation,
      screening: { answers: clinicalIntake },
      patient_profile: { conditions: ['Tăng huyết áp'] },
      health_records: { blood_pressure: [{ systolic: 126, diastolic: 79 }] },
    });
    expect(prompt.ivr_rounds.map((round) => round.is_supplement)).toEqual([false, true, true, true]);
    expect(prompt.ivr_rounds[0].answers[0]).toMatchObject({ answer: 'Hôm nay' });
    expect(prompt.ivr_rounds[3].answers.at(-1)).toMatchObject({ answer: 'Không' });
    clinicalContext.mockResolvedValueOnce({ conversation, clinical_intake: clinicalIntake });
    replyAi
      .mockResolvedValueOnce({ content: '{"reply":' })
      .mockResolvedValueOnce({ content: JSON.stringify({ reply: '' }) });
    await expect(invoke('draft_reply', { session_id: s.id })).rejects.toMatchObject({
      code: 'IVR_INVALID_REPLY_DRAFT',
      statusCode: 502,
    });
    clinicalContext.mockResolvedValueOnce({ conversation, clinical_intake: clinicalIntake });
    replyAi.mockRejectedValueOnce(new Error('Fixture provider unavailable'));
    await expect(invoke('draft_reply', { session_id: s.id })).rejects.toMatchObject({
      code: 'IVR_REPLY_DRAFT_UNAVAILABLE',
      statusCode: 502,
    });
    const defaultRevision = { current_reply: draft };
    clinicalContext.mockResolvedValueOnce({ conversation, clinical_intake: clinicalIntake });
    replyAi.mockResolvedValueOnce({ content: draft });
    await expect(requestDraft({
      session_id: s.id,
      doctor_opinion: opinion,
      revision: defaultRevision,
    })).resolves.toEqual({ reply: draft });
    expect(JSON.parse(replyAi.mock.calls.at(-1)[0].prompt)).toMatchObject({
      doctor_opinion: opinion,
      revision: defaultRevision,
    });
    const revision = { current_reply: draft, feedback: 'Giải thích rõ từng vấn đề đã trao đổi.' };
    const revisedDetails = `${'Bác sĩ đã xem thông tin tư vấn và hồ sơ sức khỏe. '.repeat(145)}${draftDetails}`;
    const revisedReply = `${conclusion}\n\n${revisedDetails}`;
    expect(revisedReply.length).toBeGreaterThan(6000);
    clinicalContext.mockResolvedValueOnce({ conversation, clinical_intake: clinicalIntake });
    replyAi.mockResolvedValueOnce({ content: JSON.stringify({ reply: revisedReply }) });
    await expect(invoke('draft_reply', { session_id: s.id, revision })).resolves.toEqual({ reply: revisedReply });
    expect(JSON.parse(replyAi.mock.calls.at(-1)[0].prompt)).toMatchObject({
      revision, conversation, ivr_rounds: prompt.ivr_rounds,
    });
    expect((await ivr.patientGet(pool, 1, s.id)).doctor_reply).toBeNull();
    const v4Explanation = `Khi nào cần đi khám?\n${revisedDetails}`;
    const v4Reply = `${conclusion}\n\n${v4Explanation}`;
    clinicalContext.mockResolvedValueOnce({ conversation, clinical_intake: clinicalIntake });
    replyAi.mockResolvedValueOnce({ content: draft })
      .mockResolvedValueOnce({ content: JSON.stringify({ patient_reply: v4Reply, doctor_notes: doctorNotes }) });
    const loads = clinicalContext.mock.calls.length;
    await expect(requestDraft({ session_id: s.id, prompt_version: 'compare' })).resolves.toEqual({
      variants: [{ version: 'v3.1', reply: draft }, { version: 'v4.0', reply: v4Reply, doctor_notes: doctorNotes }],
    });
    expect(clinicalContext.mock.calls.length - loads).toBe(1);
    expect((await ivr.patientGet(pool, 1, s.id)).doctor_reply).toBeNull();
    await expect(invoke('reply', { session_id: s.id, reply: v4Reply })).rejects.toMatchObject({ code: 'IVR_REPLY_NEEDS_FOLLOW_UP' });
    await invoke('reply', {
      session_id: s.id, reply: v4Reply, prompt_version: 'v4.0', reply_presentation: 'summary_first',
    });
    const patientResult = await ivr.patientGet(pool, 1, s.id);
    expect(patientResult.doctor_reply).toBe(v4Reply);
    expect(patientResult.doctor_reply_sections).toEqual({ summary: conclusion, explanation: v4Explanation });
    expect(JSON.stringify(patientResult)).not.toContain(doctorNotes);
  });
  test('a reviewed video uses private delivery and the same final reply lifecycle', async () => {
    await newTask('final-video');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let session = await ivr.patientGet(pool, 1, created.session_id);
    const bytes = Buffer.from('1a45dfa3666978747572652d766964656f', 'hex');
    const data = {
      session_id: session.id, request_id: randomUUID(), mime_type: 'video/webm',
      video_base64: bytes.toString('base64'),
    };
    await expect(invoke('reply_video', data)).rejects.toMatchObject({ code: 'IVR_REPORT_NOT_READY' });
    for (const q of content().questions) session = await answer(session, q.id, q.options[0].id);
    await worker.runDoctorIvrWorker(pool);
    await expect(invoke('reply_video', { ...data, video_base64: 'ZHVtbXk=' }))
      .rejects.toMatchObject({ code: 'IVR_INVALID_REPLY_VIDEO' });
    uploadVideo.mockRejectedValueOnce(new Error('Fixture upload unavailable'));
    await expect(invoke('reply_video', data)).rejects.toMatchObject({ code: 'IVR_REPLY_VIDEO_UNAVAILABLE' });
    expect((await ivr.patientGet(pool, 1, session.id)).status).toBe('reported');
    const asset = {
      public_id: 'fixture/reply-video', secure_url: 'https://fixture.invalid/authenticated/no-signature',
      bytes: bytes.length, format: 'mp4', width: 640, audio: { codec: 'aac' }, duration: 24,
    };
    uploadVideo.mockResolvedValueOnce({ ...asset, audio: null });
    await expect(invoke('reply_video', data)).rejects.toMatchObject({ code: 'IVR_INVALID_REPLY_VIDEO' });
    expect(removeVideo).toHaveBeenCalledWith(asset.public_id, 'video', 'authenticated');
    uploadVideo.mockResolvedValueOnce(asset);
    await expect(invoke('reply_video', data)).resolves.toEqual({ id: session.id });
    expect(uploadVideo).toHaveBeenLastCalledWith(bytes, expect.objectContaining({
      resource_type: 'video', type: 'authenticated', format: 'mp4',
    }));
    await expect(invoke('reply_video', data)).resolves.toEqual({ id: session.id, duplicate: true });
    await expect(invoke('reply', { session_id: session.id, reply: 'Nội dung thay thế.' }))
      .rejects.toMatchObject({ code: 'IVR_REPLY_ALREADY_SENT' });
    const result = await ivr.patientGet(pool, 1, session.id);
    expect(result).toMatchObject({
      status: 'replied', doctor_reply: null,
      doctor_reply_video: { url: 'https://fixture.invalid/private-video?expires_at=123' },
    });
    expect(JSON.stringify(result)).not.toContain(asset.public_id);
    await expect(ivr.patientGet(pool, 2, session.id)).rejects.toMatchObject({ statusCode: 404 });
    expect((await ivr.patientAction(pool, 1, session.id, { action: 'ack' })).status).toBe('closed');
    const files = await pool.query('SELECT resource_type,delivery_type FROM doctor_patient_files WHERE source_task_id=$1', [input.task_id]);
    expect(files.rows).toEqual([{ resource_type: 'video', delivery_type: 'authenticated' }]);
  });
  test('stores original voice bytes, accepts a deferred upload once, preserves unknown STT confidence and signs media for 15 minutes', async () => {
    await newTask('voice');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    const requestId = randomUUID();
    s = await answer(s, 'q1', 'q1_x', {
      request_id: requestId,
      voice_pending: true,
      recording_consent: true,
    });
    expect(s.current_question_id).toBe('q2');
    expect(s.answers[0].stt_status).toBe('awaiting_upload');
    expect(s.answers[0]).toMatchObject({ audio_url: null, needs_review: false });
    await expect(ivr.patientAction(
      pool, 1, s.id, { action: 'answer', request_id: requestId },
      { buffer: fixtureWav(0.25), mimetype: 'audio/wav' }
    )).rejects.toMatchObject({ code: 'IVR_AUDIO_TOO_SHORT', statusCode: 400 });
    // A real two-second PCM WAV exercises ffprobe; no provider receives this fixture.
    const bytes = fixtureWav();
    s = await ivr.patientAction(
      pool,
      1,
      s.id,
      { action: 'answer', request_id: requestId },
      { buffer: bytes, mimetype: 'audio/wav' }
    );
    expect(s.current_question_id).toBe('q2');
    expect(s.answers[0].audio_url).toBeTruthy();
    expect(s.answers[0].needs_review).toBe(false);
    const stored = (
      await pool.query('SELECT audio_enc FROM doctor_ivr_answers WHERE session_id=$1', [s.id])
    ).rows[0];
    expect(stored.audio_enc).not.toBe(bytes.toString('base64'));
    expect(ivr.reveal(1, 'audio', stored.audio_enc)).toBe(bytes.toString('base64'));
    await worker.runDoctorIvrWorker(pool);
    s = await ivr.patientGet(pool, 1, s.id);
    expect(s.answers[0].transcript).toBe('Câu trả lời bằng giọng nói.');
    expect(s.answers[0].stt_confidence).toBeNull();
    expect(s.answers[0].needs_review).toBe(true);
    const scope = { tenant: input.tenant_id, taskId: input.task_id, user: 1 };
    const intake = await ivr.loadConsultationIvrIntake(pool, scope);
    expect(intake).toMatchObject([{ is_supplement: false, answers: [{
      question: content().questions[0].text,
      answer: 'Câu trả lời bằng giọng nói.',
      answer_type: 'voice',
      needs_review: true,
    }] }]);
    expect(intake[0].answers[0]).not.toHaveProperty('audio_url');
    await expect(ivr.loadConsultationIvrIntake(pool, { ...scope, user: 2 })).resolves.toEqual([]);
    const url = new URL(s.answers[0].audio_url, 'http://localhost');
    const params = url.searchParams,
      answerId = url.pathname.split('/').at(-1);
    await expect(invoke('recording', { answer_id: answerId })).resolves.toEqual({
      audio_data: bytes,
      mime_type: 'audio/wav',
    });
    await expect(invoke('recording', { answer_id: randomUUID() })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(
      (
        await ivr.media(
          pool,
          answerId,
          params.get('expires'),
          params.get('signature'),
          params.get('actor')
        )
      ).buffer.equals(bytes)
    ).toBe(true);
    await expect(
      ivr.media(pool, answerId, params.get('expires'), params.get('signature'), 'somebody-else')
    ).rejects.toMatchObject({ code: 'IVR_MEDIA_EXPIRED' });
    await expect(
      ivr.media(
        pool,
        answerId,
        Math.floor(Date.now() / 1000) - 1,
        params.get('signature'),
        params.get('actor')
      )
    ).rejects.toMatchObject({ code: 'IVR_MEDIA_EXPIRED' });
    // A forged client duration cannot make an invalid original pass validation.
    await expect(
      answer(s, 'q2', 'q2_x', { duration_s: 2, recording_consent: true })
    ).rejects.toMatchObject({ code: 'IVR_AUDIO_REQUIRED' });
    await expect(
      ivr.patientAction(
        pool,
        1,
        s.id,
        {
          action: 'answer',
          question_id: 'q2',
          option_id: 'q2_x',
          revision: s.revision,
          request_id: randomUUID(),
          recording_consent: true,
          duration_s: 2,
        },
        { buffer: Buffer.from('not audio'), mimetype: 'audio/wav' }
      )
    ).rejects.toMatchObject({ code: 'IVR_INVALID_AUDIO_DURATION' });
  });
  test('low-confidence STT retries are bounded and a dangerous transcript alerts the doctor only once', async () => {
    await newTask('stt-confidence');
    const sent = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let current = await ivr.patientGet(pool, 1, sent.session_id);
    await pool.query(
      "UPDATE doctor_ivr_sessions SET policy=jsonb_set(policy,'{red_flag_phrases}',$2::jsonb) WHERE id=$1",
      [sent.session_id, JSON.stringify(['khó thở'])]
    );
    const transcriber = require('../src/services/ai/providers/openai').getWhisperTranscription;
    transcriber.mockResolvedValue({ text: 'KHO THO', confidence: 0.3, needs_review: true });
    try {
      await ivr.patientAction(
        pool,
        1,
        current.id,
        {
          action: 'answer',
          revision: current.revision,
          question_id: 'q1',
          option_id: 'q1_x',
          request_id: randomUUID(),
          recording_consent: true,
        },
        { buffer: fixtureWav(), mimetype: 'audio/wav' }
      );
      for (let n = 0; n < 4; n++) await worker.runDoctorIvrWorker(pool);
      current = await ivr.patientGet(pool, 1, sent.session_id);
      expect(current.answers[0]).toMatchObject({
        stt_status: 'done',
        stt_confidence: 0.3,
        needs_review: true,
        is_red_flag: true,
      });
      expect(
        (
          await pool.query('SELECT stt_attempts FROM doctor_ivr_answers WHERE session_id=$1', [
            sent.session_id,
          ])
        ).rows[0].stt_attempts
      ).toBe(3);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM doctor_ivr_events WHERE session_id=$1 AND event_type='red_flag.detected'",
            [sent.session_id]
          )
        ).rowCount
      ).toBe(1);
    } finally {
      transcriber.mockResolvedValue('Câu trả lời bằng giọng nói.');
    }
  });
  test('policy changes affect only new sessions and shared templates stay tenant-scoped', async () => {
    await newTask('policy');
    const policy = require('../src/services/doctor-ivr/ivr.policy');
    const old = await invoke('approve', { content: content() });
    const config = { ...policy.defaults(), response_timeout_seconds: 15 };
    const adminInput = { tenant_id: input.tenant_id, admin_id: randomUUID() };
    await policy.adminOperation(pool, { ...adminInput, operation: 'save', data: config });
    expect((await ivr.patientGet(pool, 1, old.session_id)).response_timeout_seconds).toBe(10);
    await newTask('policy-new');
    const next = await invoke('approve', { content: content() });
    expect((await ivr.patientGet(pool, 1, next.session_id)).response_timeout_seconds).toBe(15);
    expect((await policy.getPolicy(pool, 'other-tenant')).response_timeout_seconds).toBe(10);
    const created = await policy.adminOperation(pool, {
      ...adminInput,
      operation: 'template_save',
      data: { name: 'Hỏi thêm sức khỏe', content: content() },
    });
    expect((await invoke('list', {})).templates.find((t) => t.id === created.id)).toMatchObject({
      is_shared: true,
      content: { greeting: '', closing: '' },
    });
    const listed = await policy.adminOperation(pool, {
      ...adminInput,
      operation: 'templates',
      data: {},
    });
    expect(listed.items.some((t) => t.id === created.id)).toBe(true);
    await policy.adminOperation(pool, {
      ...adminInput,
      operation: 'template_delete',
      data: { id: created.id },
    });
    expect((await invoke('list', {})).templates.some((t) => t.id === created.id)).toBe(false);
    await policy.adminOperation(pool, {
      ...adminInput,
      operation: 'save',
      data: policy.defaults(),
    });
  });
  test('native call delivery requires a compatible device, accepts once, isolates capabilities and retries at most twice', async () => {
    const calls = require('../src/services/doctor-ivr/ivr.calls');
    const { defaults } = require('../src/services/doctor-ivr/ivr.policy');
    const previous = process.env.DOCTOR_IVR_CALL_ENABLED;
    try {
      await newTask('call');
      process.env.DOCTOR_IVR_CALL_ENABLED = 'false';
      await expect(
        invoke('approve', { content: content(), channel: 'call' })
      ).rejects.toMatchObject({ code: 'IVR_CALL_UNAVAILABLE' });
      process.env.DOCTOR_IVR_CALL_ENABLED = 'true';
      await expect(
        invoke('approve', { content: content(), channel: 'call' })
      ).rejects.toMatchObject({ code: 'IVR_CALL_DEVICE_NOT_READY' });
      await pool.query("UPDATE users SET fcm_token='fixture-device' WHERE id=1");
      await expect(
        calls.registerDevice(pool, 1, true, 'android', 'old-token')
      ).rejects.toMatchObject({ code: 'IVR_CALL_DEVICE_NOT_READY' });
      await calls.registerDevice(pool, 1, true, 'android', 'fixture-device');
      const offset = 12 - new Date().getUTCHours();
      const policy = {
        ...defaults(),
        timezone: `Etc/GMT${offset <= 0 ? '+' : '-'}${Math.abs(offset)}`,
      };
      const sent = await invoke('approve', { content: content(), channel: 'both' });
      await pool.query('UPDATE doctor_ivr_sessions SET policy=$2 WHERE id=$1', [
        sent.session_id,
        policy,
      ]);
      await worker.runDoctorIvrWorker(pool);
      await calls.runCalls(pool);
      await calls.runCalls(pool);
      let rows = (
        await pool.query(
          'SELECT * FROM doctor_ivr_call_attempts WHERE session_id=$1 ORDER BY attempt_no',
          [sent.session_id]
        )
      ).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('ringing');
      const first = rows[0];
      await expect(calls.callAction(pool, 2, first.id, 'accept')).rejects.toMatchObject({
        code: 'IVR_NOT_FOUND',
      });
      await expect(calls.callAction(pool, 1, first.id, 'accept')).resolves.toMatchObject({
        session_id: sent.session_id,
      });
      await expect(calls.callAction(pool, 1, first.id, 'accept')).resolves.toMatchObject({
        session_id: sent.session_id,
      });
      const cap = calls.capability(first.id, 1, first.ring_deadline);
      await calls.callAction(pool, null, first.id, 'decline', cap);
      expect(
        (await pool.query('SELECT status FROM doctor_ivr_call_attempts WHERE id=$1', [first.id]))
          .rows[0].status
      ).toBe('accepted');
      await expect(
        calls.callAction(
          pool,
          null,
          first.id,
          'decline',
          cap.slice(0, -1) + (cap.endsWith('a') ? 'b' : 'a')
        )
      ).rejects.toMatchObject({ statusCode: 401 });
      await calls.callAction(pool, 1, first.id, 'end');
      await calls.runCalls(pool);
      rows = (
        await pool.query(
          'SELECT * FROM doctor_ivr_call_attempts WHERE session_id=$1 ORDER BY attempt_no',
          [sent.session_id]
        )
      ).rows;
      expect(rows).toHaveLength(2);
      expect(rows[1].status).toBe('queued');
      expect(new Date(rows[1].scheduled_at) - new Date(rows[0].finished_at)).toBeGreaterThanOrEqual(
        30 * 60000
      );
      await pool.query(
        "UPDATE doctor_ivr_call_attempts SET scheduled_at=NOW()-INTERVAL '1 minute' WHERE id=$1",
        [rows[1].id]
      );
      await calls.runCalls(pool);
      await pool.query(
        "UPDATE doctor_ivr_call_attempts SET status='missed',finished_at=NOW()-INTERVAL '31 minutes' WHERE id=$1",
        [rows[1].id]
      );
      await calls.runCalls(pool);
      rows = (
        await pool.query(
          'SELECT * FROM doctor_ivr_call_attempts WHERE session_id=$1 ORDER BY attempt_no',
          [sent.session_id]
        )
      ).rows;
      expect(rows).toHaveLength(3);
      expect(rows[2].status).toBe('ringing');
      await pool.query(
        "UPDATE doctor_ivr_call_attempts SET status='missed',finished_at=NOW()-INTERVAL '31 minutes' WHERE id=$1",
        [rows[2].id]
      );
      await calls.runCalls(pool);
      expect((await ivr.patientGet(pool, 1, sent.session_id)).status).toBe('unreachable');
      expect(
        (
          await pool.query(
            'SELECT count(*)::int n FROM doctor_ivr_call_attempts WHERE session_id=$1',
            [sent.session_id]
          )
        ).rows[0].n
      ).toBe(3);
    } finally {
      if (previous === undefined) delete process.env.DOCTOR_IVR_CALL_ENABLED;
      else process.env.DOCTOR_IVR_CALL_ENABLED = previous;
    }
  });
  test('expiry rejects new answers before the deadline worker runs and keeps progress unchanged', async () => {
    await newTask('expiry-before-cron');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const before = await ivr.patientGet(pool, 1, created.session_id);
    await pool.query(
      "UPDATE doctor_ivr_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",
      [before.id]
    );
    await expect(answer(before, 'q1', 'q1_a')).rejects.toMatchObject({ code: 'IVR_SESSION_ENDED' });
    const after = await ivr.patientGet(pool, 1, before.id);
    expect(after.revision).toBe(before.revision);
    expect(after.answers).toHaveLength(0);
  });
  test('STT outage exhausts three retries without losing the original or inventing a transcript', async () => {
    await newTask('stt-provider-outage');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    const s = await ivr.patientGet(pool, 1, created.session_id);
    const transcriber = require('../src/services/ai/providers/openai').getWhisperTranscription;
    transcriber.mockRejectedValue(new Error('Synthetic STT outage'));
    const bytes = fixtureWav();
    try {
      await ivr.patientAction(
        pool,
        1,
        s.id,
        {
          action: 'answer',
          revision: s.revision,
          question_id: 'q1',
          option_id: 'q1_x',
          request_id: randomUUID(),
          recording_consent: true,
        },
        { buffer: bytes, mimetype: 'audio/wav' }
      );
      for (let n = 0; n < 4; n++) await worker.runDoctorIvrWorker(pool);
      const after = await ivr.patientGet(pool, 1, s.id);
      expect(after.current_question_id).toBe('q2');
      expect(after.answers[0]).toMatchObject({
        stt_status: 'failed',
        transcript: null,
        stt_confidence: null,
        needs_review: true,
      });
      const saved = (
        await pool.query(
          'SELECT audio_enc,stt_attempts FROM doctor_ivr_answers WHERE session_id=$1',
          [s.id]
        )
      ).rows[0];
      expect(saved.stt_attempts).toBe(3);
      expect(Buffer.from(ivr.reveal(1, 'audio', saved.audio_enc), 'base64').equals(bytes)).toBe(
        true
      );
    } finally {
      transcriber.mockResolvedValue('Câu trả lời bằng giọng nói.');
    }
  });
  test('a late upload for a replaced answer cannot overwrite the patient correction', async () => {
    await newTask('late-upload-after-back');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    const oldRequest = randomUUID();
    s = await answer(s, 'q1', 'q1_x', {
      request_id: oldRequest,
      voice_pending: true,
      recording_consent: true,
    });
    s = await ivr.patientAction(pool, 1, s.id, {
      action: 'back',
      revision: s.revision,
      request_id: randomUUID(),
    });
    s = await answer(s, 'q1', 'q1_b');
    await expect(
      ivr.patientAction(
        pool,
        1,
        s.id,
        { action: 'answer', request_id: oldRequest },
        { buffer: fixtureWav(), mimetype: 'audio/wav' }
      )
    ).rejects.toMatchObject({ code: 'IVR_STALE_REVISION' });
    const after = await ivr.patientGet(pool, 1, s.id);
    expect(after.revision).toBe(s.revision);
    expect(after.answers).toHaveLength(1);
    expect(after.answers[0]).toMatchObject({
      option_id: 'q1_b',
      answer_type: 'option',
      audio_url: null,
    });
  });
  test('AI report failure preserves answers, and a manual reply stays open until acknowledged', async () => {
    await newTask('report-provider-outage');
    const created = await invoke('approve', { content: content() });
    await worker.runDoctorIvrWorker(pool);
    let s = await ivr.patientGet(pool, 1, created.session_id);
    for (const q of content().questions) s = await answer(s, q.id, q.options[0].id);
    const ai = require('../src/services/ai/ai.service').callTextAi;
    ai.mockRejectedValueOnce(Object.assign(new Error('Synthetic credit failure'), { status: 402 }));
    await worker.runDoctorIvrWorker(pool);
    s = (await invoke('list')).sessions[0];
    expect(s.status).toBe('reported');
    expect(s.report.answers).toHaveLength(4);
    expect(
      (await pool.query('SELECT ai_status FROM doctor_ivr_reports WHERE session_id=$1', [s.id]))
        .rows[0].ai_status
    ).toBe('failed');
    await invoke('reply', {
      session_id: s.id,
      reply: 'Anh/chị giữ giờ ngủ đều đặn và trao đổi lại với bác sĩ nếu tình trạng kéo dài.',
    });
    await pool.query(
      "UPDATE doctor_ivr_sessions SET replied_at=NOW()-INTERVAL '25 hours' WHERE id=$1",
      [s.id]
    );
    await worker.runDoctorIvrWorker(pool);
    await worker.runDoctorIvrWorker(pool);
    expect((await ivr.patientGet(pool, 1, s.id)).status).toBe('replied');
    expect((await ivr.patientAction(pool, 1, s.id, { action: 'ack' })).status).toBe('closed');
    expect((await ivr.patientAction(pool, 1, s.id, { action: 'ack' })).status).toBe('closed');
    expect(
      (
        await pool.query(
          "SELECT 1 FROM doctor_ivr_events WHERE session_id=$1 AND event_type='session.closed'",
          [s.id]
        )
      ).rowCount
    ).toBe(1);
  });
  test('withdrawal blocks reads and provider calls; a later explicit grant restores access', async () => {
    await pool.query(
      "INSERT INTO doctor_privacy_request_receipts(user_id,tenant_id,action,status) VALUES(1,$1,'withdraw_consent','completed')",
      [input.tenant_id]
    );
    const id = (
      await pool.query('SELECT id FROM doctor_ivr_sessions WHERE task_id=$1', [input.task_id])
    ).rows[0].id;
    await expect(ivr.patientGet(pool, 1, id)).rejects.toMatchObject({
      code: 'IVR_CONSENT_WITHDRAWN',
    });
    await pool.query(
      "INSERT INTO doctor_privacy_request_receipts(user_id,tenant_id,action,status,created_at) VALUES(1,$1,'grant_consent','completed',NOW()+INTERVAL '1 second')",
      [input.tenant_id]
    );
    expect((await ivr.patientGet(pool, 1, id)).id).toBe(id);
  });
  async function createRepliedSession(suffix) {
    await newTask(suffix);
    const { session_id } = await invoke('approve', { content: content() });
    await pool.query(
      "UPDATE doctor_ivr_sessions SET status='replied',replied_at=NOW(),reply_enc=$2 WHERE id=$1",
      [session_id, ivr.seal(1, 'reply', 'Fixture reply')]
    );
    return session_id;
  }
  async function replyNotices(sessionId) {
    const { rows } = await pool.query(
      `SELECT id, data->>'event_id' AS event_id FROM notifications
       WHERE user_id=1 AND type='doctor_ivr_reply' AND data->>'sessionId'=$1 ORDER BY id`,
      [sessionId]
    );
    return rows;
  }
  test('deleting a reply notice survives worker ticks and preserves a later video and other replies', async () => {
    const { sendIvrReplyNotices } = require('../src/services/doctor-ivr/ivr-reply-notices');
    const { deleteNotification } = require('../src/services/notification/notification.service');
    const sessionId = await createRepliedSession('reply-notices');

    await Promise.all([sendIvrReplyNotices(pool), sendIvrReplyNotices(pool), sendIvrReplyNotices(pool)]);
    const initial = await replyNotices(sessionId);
    expect(initial).toEqual([{ id: expect.any(Number), event_id: `doctor_ivr_reply:${sessionId}:0` }]);
    expect(await deleteNotification(pool, initial[0].id, 1)).toEqual({ deleted: true });

    await worker.runDoctorIvrWorker(pool);
    expect(await replyNotices(sessionId)).toEqual([]);
    expect((await pool.query(
      'SELECT 1 FROM notification_push_outbox WHERE notification_id=$1', [initial[0].id]
    )).rowCount).toBe(0);
    await ivr.audit(
      pool, { tenant: input.tenant_id, taskId: input.task_id, user: 1 }, input.doctor_id,
      'reply.video_added', {}, sessionId
    );
    await worker.runDoctorIvrWorker(pool);
    const video = await replyNotices(sessionId);
    expect(video).toEqual([{ id: expect.any(Number), event_id: `doctor_ivr_reply:${sessionId}:video` }]);
    expect(await deleteNotification(pool, video[0].id, 1)).toEqual({ deleted: true });

    const another = await createRepliedSession('reply-notices-another');
    await worker.runDoctorIvrWorker(pool);
    expect(await replyNotices(sessionId)).toEqual([]);
    expect(await replyNotices(another)).toEqual([{ id: expect.any(Number), event_id: `doctor_ivr_reply:${another}:0` }]);
    expect((await pool.query(
      'SELECT reply_kind FROM doctor_ivr_reply_notices WHERE session_id=$1 ORDER BY reply_kind', [sessionId]
    )).rows).toEqual([{ reply_kind: '0' }, { reply_kind: 'video' }]);
  });
  test('backfill keeps old notices deletable and the receipt follows session deletion', async () => {
    const { deleteNotification } = require('../src/services/notification/notification.service');
    const sessionId = await createRepliedSession('legacy-reply-notice');
    const { rows: [legacy] } = await pool.query(
      `INSERT INTO notifications(user_id,type,title,message,data)
       VALUES (1,'doctor_ivr_reply','Fixture reply','Fixture body',$1::jsonb) RETURNING id`,
      [JSON.stringify({ sessionId, event_id: `doctor_ivr_reply:${sessionId}:0` })]
    );
    await pool.query(replyNoticesMigration);
    expect(await deleteNotification(pool, legacy.id, 1)).toEqual({ deleted: true });
    await worker.runDoctorIvrWorker(pool);
    expect(await replyNotices(sessionId)).toEqual([]);
    expect((await pool.query(
      'SELECT 1 FROM doctor_ivr_reply_notices WHERE session_id=$1', [sessionId]
    )).rowCount).toBe(1);
    await pool.query('DELETE FROM doctor_ivr_sessions WHERE id=$1', [sessionId]);
    expect((await pool.query(
      'SELECT 1 FROM doctor_ivr_reply_notices WHERE session_id=$1', [sessionId]
    )).rowCount).toBe(0);
  });
  test('inaccessible older candidates do not starve eligible replies', async () => {
    const { sendIvrReplyNotices } = require('../src/services/doctor-ivr/ivr-reply-notices');
    const sessions = [];
    for (let i = 0; i < 6; i++) sessions.push(await createRepliedSession(`batch-reply-${i}`));
    sessions.sort();
    const eligible = sessions.pop();
    await pool.query(
      `DELETE FROM doctor_task_outbox WHERE payload->'payload'->>'task_id' IN (
         SELECT task_id FROM doctor_ivr_sessions WHERE id = ANY($1::uuid[])
       )`, [sessions]
    );
    const sweep = { query: pool.query.bind(pool), connect: pool.connect.bind(pool) };
    await sendIvrReplyNotices(sweep);
    expect(await replyNotices(eligible)).toEqual([]);
    await sendIvrReplyNotices(sweep);
    expect(await replyNotices(eligible)).toEqual([
      { id: expect.any(Number), event_id: `doctor_ivr_reply:${eligible}:0` },
    ]);
  });
});
