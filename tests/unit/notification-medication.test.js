'use strict';

jest.mock('../../src/services/notification/notification-dispatch.service', () => ({
  reserveNotification: jest.fn().mockResolvedValue({ notificationId: 1, existing: false }),
  deliverNotification: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../../src/services/checkin/checkin.service', () => ({
  runCheckinFollowUps: jest.fn().mockResolvedValue({ sent: 0 }),
  runMorningCheckin: jest.fn().mockResolvedValue({ sent: 0 }),
  runAlertConfirmationFollowUps: jest.fn().mockResolvedValue({ sent: 0 }),
}));
jest.mock('../../src/services/notification/notification-intelligence.service', () => ({
  generateMessage: jest.fn().mockResolvedValue({
    text: 'Fixture reminder',
    templateId: 'fixture',
    topic: { kind: 'medical_condition', code: 'diabetes', recordedAt: null },
  }),
  checkAlertTriggers: jest.fn().mockResolvedValue(null),
}));
const {
  reserveNotification,
} = require('../../src/services/notification/notification-dispatch.service');
const {
  runBasicNotifications,
} = require('../../src/services/notification/basic.notification.service');
const { generateMessage } = require('../../src/services/notification/notification-intelligence.service');
const {
  runMorningCheckin,
  runCheckinFollowUps,
  runAlertConfirmationFollowUps,
} = require('../../src/services/checkin/checkin.service');
const originalMetricFlag = process.env.HEALTH_METRIC_REMINDERS_ENABLED;
beforeEach(() => {
  process.env.HEALTH_METRIC_REMINDERS_ENABLED = 'true';
});
afterAll(() => {
  if (originalMetricFlag === undefined) delete process.env.HEALTH_METRIC_REMINDERS_ENABLED;
  else process.env.HEALTH_METRIC_REMINDERS_ENABLED = originalMetricFlag;
});

test.each([
  ['Có', true],
  ['Không', false],
  ['Chỉ thực phẩm chức năng', false],
  [null, false],
  [undefined, false],
  ['yes', true],
  ['no', false],
])(
  'medication reminder requires explicit daily medication: %s',
  async (daily_medication, expected) => {
    reserveNotification.mockClear();
    const user = {
      id: 42,
      lang: 'vi',
      medical_conditions: ['Tiểu đường'],
      daily_medication,
      no_medication_today: true,
      no_glucose_today: true,
      no_log_today: true,
      no_evening_log: true,
    };
    const pool = {
      query: jest.fn(async (sql) => ({
        rows: /AS no_log_today|AS no_evening_log/.test(sql) ? [user] : [],
      })),
    };
    for (const hour of [8, 21]) {
      const result = await runBasicNotifications(pool, hour, 0);
      expect(result.results.some((entry) => entry.failed)).toBe(false);
    }
    for (const type of ['reminder_morning_summary', 'reminder_evening_summary']) {
      const notification = reserveNotification.mock.calls.find(
        ([, options]) => options.type === type
      )?.[1];
      expect(notification).toBeDefined();
      expect(notification.data.missingTypes.includes('medication')).toBe(expected);
      expect(notification.data.templateId).toBe('fixture');
      expect(notification.data.topic.code).toBe('diabetes');
    }
    expect(
      pool.query.mock.calls
        .filter(([sql]) => /AS no_log_today|AS no_evening_log/.test(sql))
        .every(([sql]) => sql.includes('uop.daily_medication'))
    ).toBe(true);
  }
);

const dailyUpdateAdvice =
  'Hãy cập nhật sức khỏe hôm nay và đừng quên đo đường huyết để Asinu tiếp tục theo dõi nhé!';
test.each([
  ['increasing', 'morning_symptom_worsening', `Bạn Đức ơi, gần đây tình trạng đau đầu xuất hiện thường xuyên hơn. ${dailyUpdateAdvice}`],
  ['stable', 'morning_symptom_stable', `Bạn Đức ơi, gần đây bạn có ghi nhận tình trạng đau đầu. ${dailyUpdateAdvice}`],
  ['decreasing', 'morning_symptom_improving', 'Bạn Đức ơi, tình trạng đau đầu đang có dấu hiệu cải thiện. Hãy tiếp tục duy trì thói quen chăm sóc sức khỏe và đừng quên đo đường huyết hôm nay nhé!'],
  [null, 'morning_has_condition', 'Hôm nay sức khỏe của Bạn Đức thế nào rồi? Hãy cập nhật tình trạng tiểu đường và đừng quên đo đường huyết để Asinu tiếp tục theo dõi nhé!'],
  [null, 'morning_consecutive_tired', 'Bạn Đức ơi, Asinu ghi nhận bạn đã cảm thấy mệt mỏi trong 2 ngày liên tiếp. Hôm nay bạn đã thấy khỏe hơn chưa? Hãy cập nhật tình trạng hiện tại và đừng quên đo đường huyết nhé!'],
  [null, 'morning_streak_good', 'Thật vui khi Bạn Đức ghi nhận sức khỏe ổn định trong 3 ngày liên tiếp! Hãy tiếp tục duy trì thói quen chăm sóc sức khỏe và đừng quên đo đường huyết hôm nay nhé!'],
  [null, 'morning_high_severity', 'Bạn Đức ơi, Asinu đặc biệt quan tâm đến tình trạng sức khỏe của bạn sau lần ghi nhận triệu chứng nghiêm trọng gần đây. Hôm nay bạn đã thấy khỏe hơn chưa? Hãy cập nhật tình trạng hiện tại và đừng quên đo đường huyết nhé!'],
  [null, 'fallback', 'Chào buổi sáng, Bạn Đức! Hôm nay sức khỏe của bạn thế nào rồi? Hãy cập nhật tình trạng hiện tại và đừng quên đo đường huyết để Asinu tiếp tục theo dõi nhé!'],
  [null, 'morning_has_condition', 'How is monitoring diabetes going today? Update the measurements and current health status you track, if needed. Still to do: check blood glucose.', 'en'],
])('the morning reminder (%s, %s) uses its localized title and includes tasks once', async (trend, templateId, body, lang = 'vi') => {
  reserveNotification.mockClear();
  if (templateId === 'fallback') {
    generateMessage.mockRejectedValueOnce(new Error('Could not read notification context'));
  } else {
    generateMessage.mockImplementationOnce(
      jest.requireActual('../../src/services/notification/notification-intelligence.service').generateMessage
    );
  }
  const user = {
    id: 42,
    full_name: 'Dương Anh Đức',
    lang,
    medical_conditions: ['Tiểu đường'],
    no_glucose_today: true,
  };
  const pool = {
    query: jest.fn(async (sql) => {
      if (sql.includes('AS no_log_today')) return { rows: [user] };
      if (!trend && sql.includes('FROM user_onboarding_profiles')) return { rows: [user] };
      if (templateId === 'morning_high_severity' && sql.includes('FROM script_sessions')) {
        return { rows: [{ severity: 'high', created_at: new Date().toISOString() }] };
      }
      if (templateId === 'morning_streak_good' && sql.includes('FROM risk_persistence')) {
        return { rows: [{ streak_ok_days: 3 }] };
      }
      if (templateId === 'morning_consecutive_tired' && sql.includes('FROM health_checkins')) {
        const now = Date.now();
        return {
          rows: [1, 2].map((daysAgo) => ({
            session_date: new Date(now - daysAgo * 86_400_000).toISOString(),
            initial_status: 'tired',
          })),
        };
      }
      if (trend && sql.includes('FROM problem_clusters')) {
        return {
          rows: [{
            cluster_key: 'headache',
            trend,
            count_7d: 3,
            last_triggered_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    }),
  };

  await runBasicNotifications(pool, 8, 0);

  const reminder = reserveNotification.mock.calls.find(
    ([, notification]) => notification.type === 'reminder_morning_summary'
  )?.[1];
  expect(reminder).toMatchObject({
    title: lang === 'vi' ? '☀️ Theo dõi sức khỏe buổi sáng' : 'Morning health update',
    body,
  });
  expect(reminder.data.templateId).toBe(templateId === 'fallback' ? undefined : templateId);
});

test.each([
  ['afternoon_has_condition', 'glucose', 'Chiều nay sức khỏe của Bạn Đức thế nào rồi? Hãy cập nhật các chỉ số và tình trạng sức khỏe để Asinu tiếp tục đồng hành cùng bạn trong việc theo dõi và quản lý tiểu đường nhé!'],
  ['afternoon_has_symptom', 'glucose', 'Bạn Đức ơi, chiều nay tình trạng đau đầu của bạn đã khá hơn chưa? Hãy dành chút thời gian nghỉ ngơi và cập nhật sức khỏe để Asinu tiếp tục theo dõi nhé!'],
  ['afternoon_default', 'home', 'Chiều nay sức khỏe của Bạn Đức thế nào rồi? Đừng quên dành chút thời gian nghỉ ngơi, bổ sung nước và cập nhật tình trạng sức khỏe nếu cảm thấy không khỏe nhé!'],
  ['fallback_diabetes', 'glucose', 'Chiều nay sức khỏe của Bạn Đức thế nào rồi? Đừng quên bổ sung nước và kiểm tra đường huyết theo lịch theo dõi hằng ngày nhé!'],
  ['fallback_default', 'home', 'Chiều nay sức khỏe của Bạn Đức thế nào rồi? Đừng quên dành vài phút nghỉ ngơi và bổ sung nước để tiếp tục một ngày thật khỏe mạnh nhé!'],
])('the Vietnamese afternoon reminder %s uses its title and exact message', async (templateId, target, body) => {
  reserveNotification.mockClear();
  const isFallback = templateId.startsWith('fallback_');
  if (isFallback) {
    generateMessage.mockRejectedValueOnce(new Error('Could not read notification context'));
  } else {
    generateMessage.mockImplementationOnce(
      jest.requireActual('../../src/services/notification/notification-intelligence.service').generateMessage
    );
  }
  const user = {
    id: 42,
    full_name: 'Dương Anh Đức',
    lang: 'vi',
    medical_conditions: target === 'glucose' ? ['Tiểu đường'] : [],
  };
  const pool = {
    query: jest.fn(async (sql) => {
      if (sql.includes("n.type = 'reminder_afternoon'") || sql.includes('FROM user_onboarding_profiles')) {
        return { rows: [user] };
      }
      if (templateId === 'afternoon_has_symptom' && sql.includes('FROM problem_clusters')) {
        return {
          rows: [{
            cluster_key: 'headache',
            trend: 'stable',
            count_7d: 2,
            last_triggered_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    }),
  };

  await runBasicNotifications(pool, 14, 0);

  const reminder = reserveNotification.mock.calls.find(
    ([, notification]) => notification.type === 'reminder_afternoon'
  )?.[1];
  expect(reminder).toMatchObject({
    title: '🌤️ Theo dõi sức khỏe buổi chiều',
    body,
    data: { target },
  });
  expect(reminder.data.templateId).toBe(isFallback ? undefined : templateId);
});

test.each([
  ['evening_has_condition', null, 'Hôm nay sức khỏe của Bạn Đức thế nào rồi? Trước khi nghỉ ngơi, hãy cập nhật tình trạng tiểu đường và đừng quên ghi nhận các chỉ số sức khỏe để Asinu tiếp tục theo dõi nhé!'],
  ['evening_has_symptom', 'stable', 'Bạn Đức ơi, hôm nay tình trạng đau đầu của bạn đã khá hơn chưa? Trước khi nghỉ ngơi, hãy cập nhật sức khỏe và đừng quên ghi nhận các chỉ số sức khỏe để Asinu tiếp tục theo dõi nhé!'],
  ['evening_improving', 'decreasing', 'Bạn Đức ơi, những ghi nhận sức khỏe gần đây đang cho thấy tín hiệu tích cực. Hãy tiếp tục duy trì thói quen chăm sóc sức khỏe và đừng quên ghi nhận các chỉ số sức khỏe trước khi nghỉ ngơi nhé!'],
  ['evening_default', null, 'Một ngày của Bạn Đức thế nào rồi? Trước khi nghỉ ngơi, đừng quên ghi nhận các chỉ số sức khỏe để Asinu có thêm thông tin theo dõi sức khỏe nhé!'],
  ['fallback', null, 'Hôm nay sức khỏe của Bạn Đức thế nào rồi? Đừng quên ghi nhận các chỉ số sức khỏe trước khi nghỉ ngơi để Asinu theo dõi sức khỏe đầy đủ hơn nhé!'],
])('the Vietnamese evening reminder %s uses its title and exact message', async (templateId, trend, body) => {
  reserveNotification.mockClear();
  const isFallback = templateId === 'fallback';
  if (isFallback) {
    generateMessage.mockRejectedValueOnce(new Error('Could not read notification context'));
  } else {
    generateMessage.mockImplementationOnce(
      jest.requireActual('../../src/services/notification/notification-intelligence.service').generateMessage
    );
  }
  const user = {
    id: 42,
    full_name: 'Dương Anh Đức',
    lang: 'vi',
    medical_conditions: templateId === 'evening_has_condition' ? ['Tiểu đường'] : [],
    no_evening_log: true,
  };
  const pool = {
    query: jest.fn(async (sql) => {
      if (sql.includes('AS no_evening_log') || sql.includes('FROM user_onboarding_profiles')) {
        return { rows: [user] };
      }
      if (trend && sql.includes('FROM problem_clusters')) {
        return {
          rows: [{
            cluster_key: 'headache',
            trend,
            count_7d: 2,
            last_triggered_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    }),
  };

  await runBasicNotifications(pool, 21, 0);

  const reminder = reserveNotification.mock.calls.find(
    ([, notification]) => notification.type === 'reminder_evening_summary'
  )?.[1];
  expect(reminder).toMatchObject({
    title: '🌙 Theo dõi sức khỏe buổi tối',
    body,
    data: { firstMissing: 'log' },
  });
  expect(reminder.data.templateId).toBe(isFallback ? undefined : templateId);
});

test.each([
  {
    hour: 8,
    profile: { last_glucose: '', last_bp: null, daily_medication: 'Không' },
    expected: 'đo đường huyết và đo huyết áp',
  },
  {
    hour: 8,
    profile: { last_glucose: 112, last_bp: '120/80', daily_medication: 'Có' },
    expected: 'đo đường huyết (Lần gần nhất: 112), đo huyết áp (Lần gần nhất: 120/80) và cập nhật việc dùng thuốc',
  },
  {
    hour: 21,
    profile: { daily_medication: 'Có' },
    expected: 'cập nhật việc dùng thuốc buổi tối và ghi nhận các chỉ số sức khỏe',
  },
])('the $hour:00 reminder formats the Vietnamese task list as $expected', async ({ hour, profile, expected }) => {
  reserveNotification.mockClear();
  generateMessage.mockRejectedValueOnce(new Error('Could not read notification context'));
  const user = {
    id: 42,
    lang: 'vi',
    medical_conditions: ['Tiểu đường', 'Tăng huyết áp'],
    no_glucose_today: true,
    no_bp_today: true,
    no_medication_today: true,
    no_evening_log: true,
    ...profile,
  };
  const pool = {
    query: jest.fn(async (sql) => ({
      rows: /AS no_log_today|AS no_evening_log/.test(sql) ? [user] : [],
    })),
  };
  const type = hour === 8 ? 'reminder_morning_summary' : 'reminder_evening_summary';

  await runBasicNotifications(pool, hour, 0);

  expect(reserveNotification).toHaveBeenCalledWith(pool, expect.objectContaining({
    type,
    body: expect.stringContaining(`${expected} `),
  }));
});

test.each([22, 23, 0, 5])(
  'night scheduler at %s runs safety follow-ups without scheduling routine reminders',
  async (hour) => {
    jest.clearAllMocks();
    const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const result = await runBasicNotifications(pool, hour, 30);
    expect(result.quietHours).toBe(true);
    expect(result.results.some((entry) => entry.failed)).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
    expect(runMorningCheckin).not.toHaveBeenCalled();
    expect(runCheckinFollowUps).toHaveBeenCalledTimes(1);
    expect(runAlertConfirmationFollowUps).toHaveBeenCalledTimes(1);
  }
);

test.each([
  [8, 0, ['morning_summary']],
  [8, 15, []],
  [14, 0, ['afternoon']],
  [16, 0, []],
  [21, 0, ['evening_summary']],
])('runs only the matching routine slot at %s:%s', async (hour, minute, scheduled) => {
  const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  const slots = {
    morning_summary: /AS no_log_today/,
    afternoon: /n.type = 'reminder_afternoon'/,
    evening_summary: /AS no_evening_log/,
  };
  await runBasicNotifications(pool, hour, minute);
  const queries = pool.query.mock.calls.map(([sql]) => sql);
  expect(Object.keys(slots).filter(slot => queries.some(sql => slots[slot].test(sql)))).toEqual(scheduled);
  for (const sql of queries.filter(sql => Object.values(slots).some(match => match.test(sql)))) {
    expect(sql).toContain('reminder_templates');
    expect(sql).not.toContain('reminders_enabled');
    expect(sql).not.toMatch(/np\.(?:morning|afternoon|evening)_time|np\.inferred_/);
  }
});

test('daytime scheduler resumes automatically at 06:00', async () => {
  jest.clearAllMocks();
  const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  const result = await runBasicNotifications(pool, 6, 0);
  expect(result.quietHours).not.toBe(true);
  expect(result.results.some((entry) => entry.failed)).toBe(false);
  expect(runMorningCheckin).toHaveBeenCalledTimes(1);
  expect(pool.query.mock.calls[0][0]).not.toContain('IS NOT NULL OR np.morning_hour IS NOT NULL');
});

test.each([8, 14, 21, 23, 5])(
  'paused measurement reminders do not query profiles or generate scheduled messages at %s',
  async (hour) => {
    process.env.HEALTH_METRIC_REMINDERS_ENABLED = 'false';
    jest.clearAllMocks();
    const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const result = await runBasicNotifications(pool, hour, 0);
    expect(result.results.filter((entry) => entry.paused).map((entry) => entry.type)).toEqual([
      'morning_summary',
      'afternoon',
      'evening_summary',
    ]);
    expect(
      pool.query.mock.calls.some(([sql]) =>
        /AS no_log_today|AS no_evening_log|n.type = 'reminder_afternoon'/.test(sql)
      )
    ).toBe(false);
    expect(reserveNotification).not.toHaveBeenCalled();
    expect(runCheckinFollowUps).toHaveBeenCalledTimes(1);
    expect(runAlertConfirmationFollowUps).toHaveBeenCalledTimes(1);
  }
);
