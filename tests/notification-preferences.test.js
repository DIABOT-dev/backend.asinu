'use strict';

const {
  getPreferences,
  updatePreferences,
} = require('../src/services/notification/smart.schedule.service');
const { updateNotificationPreferences } = require('../src/controllers/notification.controller');

describe('notification preferences', () => {
  test('returns and persists the Health Feed preference independently', async () => {
    const now = new Date();
    const readPool = {
      query: jest.fn().mockResolvedValue({
        rows: [{ inferred_at: now, reminders_enabled: true, health_feed_enabled: false }],
      }),
    };

    await expect(getPreferences(readPool, 42)).resolves.toMatchObject({
      reminders_enabled: true,
      health_feed_enabled: false,
    });
    expect(readPool.query).toHaveBeenCalledTimes(1);

    const writePool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    await updatePreferences(writePool, 42, { health_feed_enabled: false });

    const [query, values] = writePool.query.mock.calls[0];
    expect(query).toContain('health_feed_enabled');
    expect(values[3]).toBe(false);
    expect(values[5]).toBe(true);
  });

  test('old accounts read the shared schedule and old clients cannot change it', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{
      inferred_at: new Date(),
      morning_hour: 6,
      morning_time: '06:15',
      inferred_afternoon_time: '16:30',
      evening_time: '23:15',
      reminders_enabled: true,
      reminder_templates: { checkin_followup_completed: true },
    }] }) };
    await expect(getPreferences(pool, 42)).resolves.toMatchObject({
      effective_morning_hour: 8,
      effective_morning_time: '08:00',
      effective_afternoon_time: '14:00',
      effective_evening_hour: 21,
      effective_evening_time: '21:00',
      reminders_enabled: true,
      reminder_templates: { checkin_inactivity_notice: true, checkin_followup_urgent_completed: true },
      reminder_template_groups: expect.arrayContaining([
        ['checkin_followup_completed', 'checkin_followup_urgent_completed'],
      ]),
    });
    pool.query.mockClear();
    await updatePreferences(pool, 42, { morning_time: '07:30', afternoon_time: '15:00' });
    expect(pool.query).not.toHaveBeenCalled();
    await updatePreferences(pool, 42, { evening_time: '23:59', reminders_enabled: false });
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('reminders_enabled'), [42, null, false, true, true, false, '{}']);
    expect(pool.query.mock.calls[0][0]).not.toMatch(/morning_time|afternoon_time|evening_time/);
  });

  test('keeps Health Feed enabled for users created before the preference existed', async () => {
    const pool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ inferred_at: new Date(), health_feed_enabled: true }] }),
    };

    await expect(getPreferences(pool, 7)).resolves.toMatchObject({
      health_feed_enabled: true,
    });
    expect(pool.query.mock.calls[2][0]).toContain('INSERT INTO user_notification_preferences');
    expect(pool.query.mock.calls[2][0]).toContain('RETURNING');
    expect(pool.query).toHaveBeenCalledTimes(3);
  });

  test('honors an existing opt-out when previously separate check-in templates disagree', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{
      inferred_at: new Date(),
      reminder_templates: { checkin_followup_in_progress: true, checkin_followup_urgent_in_progress: false },
    }] }) };
    await expect(getPreferences(pool, 42)).resolves.toMatchObject({
      reminder_templates: {
        checkin_followup_in_progress: false,
        checkin_followup_in_progress_monitoring: false,
        checkin_followup_urgent_in_progress: false,
        checkin_followup_completed: false,
        checkin_inactivity_notice: true,
      },
    });
  });

  test.each([
    { fallback: false },
    { fallback_diabetes: false },
    { emergency: false },
    { caregiver_alert: false },
    { afternoon_default: 'false' },
    { checkin_followup_completed: true, checkin_followup_urgent_completed: false },
    ['morning_checkin'],
    null,
  ])('rejects invalid reminder template settings: %j', async (reminder_templates) => {
    const pool = { query: jest.fn() };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await updateNotificationPreferences(pool, { user: { id: 42 }, body: { reminder_templates } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
