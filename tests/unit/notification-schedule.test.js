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

const { Client } = require('pg');
const { reserveNotification } = require('../../src/services/notification/notification-dispatch.service');
const { runBasicNotifications } = require('../../src/services/notification/basic.notification.service');
const { runWeeklyWellnessSummary } = require('../../src/services/notification/lifecycle.notification.service');
const { testNotificationHandler } = require('../../src/controllers/notification.controller');
const {
  getScheduledReminderHoldUntil,
  isScheduledReminder,
  scheduledHoldUntil,
} = require('../../src/services/notification/notification-schedule.policy');

describe('fixed-time notification priority', () => {
  const originalMetricFlag = process.env.HEALTH_METRIC_REMINDERS_ENABLED;
  beforeEach(() => {
    process.env.HEALTH_METRIC_REMINDERS_ENABLED = 'true';
  });
  afterAll(() => {
    if (originalMetricFlag === undefined) delete process.env.HEALTH_METRIC_REMINDERS_ENABLED;
    else process.env.HEALTH_METRIC_REMINDERS_ENABLED = originalMetricFlag;
  });
  const preferences = { reminders_enabled: true, morning_time: '09:15' };
  const at = (time) => new Date(`2026-10-06T${time}+07:00`);

  test.each([
    'morning_checkin',
    'evening_checkin',
    'reminder_morning_summary',
    'reminder_glucose',
    'reminder_future_type',
  ])('%s is a scheduled reminder', (type) => expect(isScheduledReminder(type)).toBe(true));
  test.each([
    'health_feed',
    'reengagement',
    'weekly_recap',
    'emergency',
    'doctor_message',
    undefined,
  ])('%s is not a scheduled reminder', (type) => expect(isScheduledReminder(type)).toBe(false));
  test.each(['07:55:00', '07:59:59', '08:00:59'])(
    'protects the shared minute and five minutes before it at %s',
    (time) => {
      expect(scheduledHoldUntil(preferences, at(time))).toEqual(at('08:05:00'));
    }
  );
  test.each(['07:54:59', '08:01:00', '09:15:00'])(
    'does not unnecessarily hold general notifications at %s',
    (time) => {
      expect(scheduledHoldUntil(preferences, at(time))).toBeNull();
    }
  );
  test('saved and inferred times cannot reserve a priority window', () => {
    const legacy = { ...preferences, evening_time: '23:15', afternoon_time: '16:00',
      inferred_morning_hour: 9, inferred_afternoon_time: '16:15', evening_hour: 23 };
    for (const time of ['09:15:00', '15:59:00', '16:15:00', '23:15:00']) {
      expect(scheduledHoldUntil(legacy, at(time))).toBeNull();
    }
  });
  test('protects default reminders and the existing 07:00 system check-in', () => {
    for (const time of ['07:00:00', '08:00:00', '14:00:00', '21:00:00']) {
      expect(scheduledHoldUntil({ reminders_enabled: true }, at(time))).toEqual(
        new Date(at(time).getTime() + 5 * 60000)
      );
    }
  });
  test('opt-out and invalid dates do not hold notifications', () => {
    expect(scheduledHoldUntil({ ...preferences, reminders_enabled: false }, at('08:00:00'))).toBeNull();
    expect(scheduledHoldUntil(preferences, 'invalid')).toBeNull();
  });
  test('uses the database clock and only completed-onboarding schedules', async () => {
    const pool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ ...preferences, reference_time: at('07:59:00') }],
        }),
    };
    await expect(getScheduledReminderHoldUntil(pool, 42)).resolves.toBeNull();
    await expect(getScheduledReminderHoldUntil(pool, 42)).resolves.toEqual(at('08:05:00'));
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('uop.onboarding_completed_at IS NOT NULL'),
      [42]
    );
  });
  test('paused metric slots do not block auxiliary notifications; the 07:00 check-in still has priority', () => {
    process.env.HEALTH_METRIC_REMINDERS_ENABLED = 'false';
    expect(scheduledHoldUntil(preferences, at('07:59:00'))).toBeNull();
    expect(scheduledHoldUntil(preferences, at('07:00:00'))).toEqual(at('07:05:00'));
  });
});

describe('streak and weekly health notifications', () => {
  const user = { id: 42, full_name: 'Nguyễn Minh', birth_year: 1947, gender: 'nam', lang: 'vi' };

  beforeEach(() => {
    reserveNotification.mockClear();
    jest.useFakeTimers({
      now: new Date('2026-12-27T20:00:00+07:00'),
      doNotFake: ['nextTick', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'],
    });
  });
  afterEach(() => jest.useRealTimers());

  test.each([7, 14, 30])('celebrates %i consecutive days of mixed health updates', async (streak) => {
    const pool = {
      query: jest.fn(async sql => {
        if (sql.includes('np.inferred_morning_hour')) return { rows: [user] };
        if (sql.includes('AS log_date')) {
          return { rows: Array.from({ length: streak }, (_, day) => ({
            log_date: new Date(2026, 11, 27 - day),
          })) };
        }
        return { rows: [] };
      }),
    };

    await runBasicNotifications(pool, 8, 0);

    expect(reserveNotification).toHaveBeenCalledWith(pool, expect.objectContaining({
      type: `streak_${streak}`,
      title: `${streak === 30 ? '🏆' : '🎉'} ${streak} ngày cập nhật sức khỏe liên tiếp`,
      body: expect.stringContaining('Ông Minh'),
      data: { streak },
    }));
    if (streak === 30) {
      expect(reserveNotification.mock.calls[0][1].body).toContain('đồng hành cùng ông');
    }
  });

  function recapPool(logDaysQuery, users = [user]) {
    return { query: jest.fn(async (sql, params) => {
      if (sql.includes("n.type = 'weekly_recap'")) return { rows: users };
      if (sql.includes('COUNT(DISTINCT DATE')) return logDaysQuery(sql, params);
      return { rows: [] };
    }) };
  }

  test('uses the right weekly recap wording for each count from zero to seven', async () => {
    const weeklyUsers = Array.from({ length: 8 }, (_, days) => ({ ...user, id: user.id + days }));
    const pool = recapPool((sql, [id]) => ({ rows: [{ days: id - user.id }] }), weeklyUsers);

    await runBasicNotifications(pool, 20, 0);

    const notices = reserveNotification.mock.calls.map(([, options]) => options);
    expect(notices).toHaveLength(8);
    expect(notices.map(({ title, body, data }) => [title, body, data.days_logged])).toEqual([
      ['💚 Cùng Asinu chăm sóc sức khỏe', expect.stringContaining('chưa nhận được thông tin cập nhật sức khỏe của Ông Minh'), 0],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*1\/7 ngày.*thời gian mỗi ngày/), 1],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*2\/7 ngày.*thời gian mỗi ngày/), 2],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*3\/7 ngày.*đều đặn hơn/), 3],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*4\/7 ngày.*đều đặn hơn/), 4],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*5\/7 ngày.*duy trì thói quen/), 5],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*6\/7 ngày.*duy trì thói quen/), 6],
      ['📊 Tổng kết sức khỏe tuần qua', expect.stringMatching(/Ông Minh.*đầy đủ cả 7 ngày/), 7],
    ]);
  });

  const testWithDatabase = process.env.CHECKIN_TEST_DATABASE_URL ? test : test.skip;
  testWithDatabase('weekly recap counts at most seven Vietnam dates and ignores future entries', async () => {
    const client = new Client({ connectionString: process.env.CHECKIN_TEST_DATABASE_URL });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TEMP TABLE logs_common (user_id int, log_type text, occurred_at timestamptz) ON COMMIT DROP');
      await client.query(
        `INSERT INTO logs_common (user_id, log_type, occurred_at)
         SELECT $1::int, 'glucose', CASE WHEN days_ago = 0 THEN NOW()
           ELSE ((DATE(NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') - days_ago)::timestamp
             AT TIME ZONE 'Asia/Ho_Chi_Minh') + INTERVAL '23 hours 59 minutes 59 seconds' END
         FROM generate_series(0, 7) AS days_ago
         UNION ALL SELECT $1, 'medication', NOW()
         UNION ALL SELECT $1, 'glucose', NOW() + INTERVAL '1 day'`,
        [user.id]
      );
      const pool = recapPool((sql, params) => client.query(sql, params));

      await runBasicNotifications(pool, 20, 0);

      expect(reserveNotification).toHaveBeenCalledWith(pool, expect.objectContaining({
        type: 'weekly_recap',
        body: expect.stringContaining('đầy đủ cả 7 ngày'),
        data: { days_logged: 7 },
      }));
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    }
  });

  test('reports the count of canonical health updates and skips a report with no logs', async () => {
    const pool = { query: jest.fn().mockResolvedValue({
      rows: [{ ...user, log_count: '4' }, { ...user, id: 43, log_count: '0' }],
    }) };

    await expect(runWeeklyWellnessSummary(pool)).resolves.toEqual({ checked: 2, sent: 1 });

    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('FROM logs_common l'));
    expect(reserveNotification).toHaveBeenCalledWith(pool, expect.objectContaining({
      userId: 42,
      type: 'weekly_wellness_summary',
      title: '📋 Báo cáo sức khỏe tuần',
      body: expect.stringContaining('Ông Minh đã sẵn sàng với 4 lần cập nhật sức khỏe'),
      data: { weekLogs: '4' },
    }));
  });

  test('renders the developer streak preview without unresolved honorific placeholders', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{ push_token: 'test-token' }] }) };
    const response = { json: jest.fn() };

    await testNotificationHandler(pool, { user, headers: {}, body: { type: 'streak_30' } }, response);

    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      ok: true,
      body: expect.stringContaining('đồng hành cùng ông'),
    }));
  });
});
