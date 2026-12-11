jest.mock('../src/services/integrations/doctor-messaging.service', () => ({
  ...jest.requireActual('../src/services/integrations/doctor-messaging.service'),
  loadOwnedTask: jest.fn().mockResolvedValue({ lifecycle_status: 'in_progress' }),
}));
jest.mock('../src/services/integrations/doctor-task.service', () => ({
  ...jest.requireActual('../src/services/integrations/doctor-task.service'),
  assertTenantAllowed: jest.fn(),
}));
jest.mock('../src/security/openbao-keyring.cjs', () => ({
  ...jest.requireActual('../src/security/openbao-keyring.cjs'),
  keyringEnabled: () => false,
}));

const { loadOwnedTask } = require('../src/services/integrations/doctor-messaging.service');
const { patientList, seal } = require('../src/services/doctor-ivr/ivr.service');

describe('patient IVR lists', () => {
  const oldFlag = process.env.DOCTOR_IVR_ENABLED;
  const oldKey = process.env.DOCTOR_IVR_ENCRYPTION_KEY;
  const user = 42;
  const tenant = 'demo-clinic';
  const task = 'demo-task';

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.DOCTOR_IVR_ENABLED = 'true';
    process.env.DOCTOR_IVR_ENCRYPTION_KEY = '00'.repeat(32);
  });
  afterAll(() => {
    if (oldFlag === undefined) delete process.env.DOCTOR_IVR_ENABLED;
    else process.env.DOCTOR_IVR_ENABLED = oldFlag;
    if (oldKey === undefined) delete process.env.DOCTOR_IVR_ENCRYPTION_KEY;
    else process.env.DOCTOR_IVR_ENCRYPTION_KEY = oldKey;
  });

  const fixture = (rows, privacy = []) => ({
    query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ id: user, language_preference: 'vi' }] })
      .mockResolvedValueOnce({ rows: privacy })
      .mockResolvedValueOnce({ rows }),
  });

  test('summary returns reply indicators and status in one list query, without private content', async () => {
    const rows = [
      { id: 'text', task_id: task, status: 'replied', reply_enc: seal(user, 'reply', 'Private reply') },
      { id: 'video', task_id: task, status: 'replied', reply_enc: seal(user, 'reply', { public_id: 'private-video' }) },
      { id: 'open', task_id: task, status: 'sent', reply_enc: null },
    ];
    const pool = fixture(rows);
    await expect(patientList(pool, user, tenant, task, { summary: true })).resolves.toEqual({
      enabled: true,
      sessions: [
        { id: 'text', task_id: task, status: 'replied', has_reply: true, has_reply_video: false },
        { id: 'video', task_id: task, status: 'replied', has_reply: true, has_reply_video: true },
        { id: 'open', task_id: task, status: 'sent', has_reply: false, has_reply_video: false },
      ],
    });
    expect(loadOwnedTask).toHaveBeenCalledWith(pool, tenant, task, user);
    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(pool.query.mock.calls[2][1]).toEqual([user, tenant, task]);
  });

  test('withdrawn consent prevents the summary from querying session rows', async () => {
    const pool = fixture([], [{ action: 'withdraw_consent' }]);
    await expect(patientList(pool, user, tenant, task, { summary: true })).rejects.toMatchObject({
      code: 'IVR_CONSENT_WITHDRAWN',
    });
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  test('the full patient response reads the question sets together and skips clinical reports', async () => {
    const content = { greeting: 'Demo', closing: 'Demo', questions: [] };
    const pool = fixture(['a', 'b'].map((id) => ({
      id, user_id: user, tenant_id: tenant, task_id: task, status: 'sent',
      content_enc: seal(user, 'question-set', content), reply_enc: null,
    })));
    pool.query.mockResolvedValue({ rows: [] });
    const result = await patientList(pool, user, tenant, task);
    expect(result.sessions.map(({ id, content, answers, report }) => ({ id, content, answers, report })))
      .toEqual(['a', 'b'].map((id) => ({ id, content, answers: [], report: null })));
    expect(pool.query).toHaveBeenCalledTimes(5);
    expect(pool.query.mock.calls[2][0]).toContain('JOIN doctor_ivr_question_sets');
  });
});
