jest.mock('../../src/services/notification/basic.notification.service', () => ({ sendAndSave: jest.fn(async () => true) }));
const {
  generateEngagementNotification,
  runEngagementNotifications,
} = require('../../src/services/notification/engagement.notification.service');
const { sendAndSave } = require('../../src/services/notification/basic.notification.service');
const { withAiUser } = require('../../src/services/ai/ai-consent.service');

const oldFetch = global.fetch;
const oldKey = process.env.OPENAI_API_KEY;
const oldFlag = process.env.AI_CONSENT_ENFORCEMENT;
const fixtureUser = { id: 1, name: 'Dương Anh Đức', push_token: 'fixture', language_preference: 'vi' };
const fallback = {
  shouldSend: true,
  title: '💚 Chăm sóc sức khỏe cùng Asinu',
  body: 'Bạn Đức ơi, hiện tại bạn cảm thấy thế nào? Hãy dành chút thời gian cập nhật sức khỏe để Asinu tiếp tục đồng hành nhé!',
};

function aiResponse(decision) {
  return {
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(decision) } }] }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.OPENAI_API_KEY = 'synthetic-provider-fixture';
  process.env.AI_CONSENT_ENFORCEMENT = 'true';
  global.fetch = jest.fn(async () =>
    aiResponse({ shouldSend: true, title: 'Fixture', body: 'Synthetic notification' })
  );
});

afterEach(() => {
  global.fetch = oldFetch;
  if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey;
  if (oldFlag === undefined) delete process.env.AI_CONSENT_ENFORCEMENT; else process.env.AI_CONSENT_ENFORCEMENT = oldFlag;
});

test('scheduled AI notifications bind each patient consent without an HTTP session', async () => {
  const pool = { query: jest.fn(async (sql, params) => {
    if (/asinu_brain_/i.test(sql)) throw new Error('Retired Brain tables must not be queried');
    if (sql.includes('FROM user_ai_consents c JOIN users')) return { rows: params[0] === 1 ? [1] : [] };
    if (sql.includes('HAVING')) return { rows: [1, 2].map(id => ({ id, name: 'Fixture', push_token: 'fixture', language_preference: 'vi', hours_inactive: 25 })) };
    return { rows: [] };
  }) };
  const result = await runEngagementNotifications(pool);
  expect(result).toMatchObject({ total: 2, sent: 1, errors: 1 });
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(global.fetch.mock.calls[0][1].body).not.toMatch(/Asinu Brain|check-in sức khoẻ với|checked in with Asinu/i);
  expect(JSON.parse(global.fetch.mock.calls[0][1].body).user).toBe('user_1');
  expect(sendAndSave).toHaveBeenCalledTimes(1);
  expect(sendAndSave.mock.calls[0][1].id).toBe(1);
});

test('insufficient activity and health history use the fixed fallback without calling AI', async () => {
  const pool = { query: jest.fn(async sql => ({ rows: sql.includes('HAVING') ? [fixtureUser] : [] })) };
  await expect(runEngagementNotifications(pool)).resolves.toMatchObject({ sent: 1, errors: 0 });
  expect(global.fetch).not.toHaveBeenCalled();
  expect(sendAndSave).toHaveBeenCalledWith(
    pool, { id: 1, push_token: 'fixture' }, 'engagement', fallback.title, fallback.body
  );
});

test.each([
  [{ shouldSend: true, body: 'A personalized update' }, { ...fallback, body: 'A personalized update' }],
  [{ shouldSend: true, body: '  ' }, fallback],
  [{ shouldSend: false }, { shouldSend: false }],
])('engagement uses the recorded context and handles the model decision %j', async (decision, expected) => {
  global.fetch.mockResolvedValueOnce(aiResponse(decision));
  const pool = { query: jest.fn(async () => ({ rows: [1] })) };
  const result = await withAiUser(pool, 1, () =>
    generateEngagementNotification(fixtureUser, { todayLogTypes: ['bp'], hoursSinceLastLog: 3 })
  );
  expect(result).toEqual(expected);
  const prompt = JSON.parse(global.fetch.mock.calls[0][1].body).messages[1].content;
  expect(prompt).toContain('Các chỉ số đã ghi hôm nay: bp');
  expect(prompt).toContain('Lần cuối ghi chỉ số: 3 giờ trước');
  expect(prompt).not.toContain('Lần cuối mở ứng dụng:');
});
