jest.mock('../../src/services/ai/ai.service', () => ({ callTextAi: jest.fn() }));
const { callTextAi } = require('../../src/services/ai/ai.service');
const { getPreferences } = require('../../src/services/notification/smart.schedule.service');
const reminders = require('../../src/services/notification/reminder-assistant.service');
const tools = require('../../src/services/assistant/app-tools.service');

test('reading reminder preferences does not refresh inference or create a preferences row', async () => {
  const db = { query: jest.fn().mockResolvedValue({ rows: [] }) };
  const result = await getPreferences(db, 71, { refreshInferred: false });
  expect(result).toMatchObject({
    reminders_enabled: false,
    effective_morning_time: '08:00',
    effective_afternoon_time: '14:00',
    effective_evening_time: '21:00',
  });
  expect(db.query).toHaveBeenCalledTimes(1);
  expect(db.query.mock.calls[0][0].trim()).toMatch(/^SELECT /);
});

test('Asinu explains the fixed schedule without calling AI or creating a write plan', async () => {
  const db = { query: jest.fn(), connect: jest.fn() };
  const action = { evidence: 'Đổi giờ nhắc buổi tối sang 20:30' };
  expect(await tools.prepareReminders(db, 71, action, 'vi')).toEqual({
    answer: 'Giờ nhắc sức khỏe cố định lúc 08:00, 14:00 và 21:00 theo giờ Việt Nam.',
  });
  expect(reminders.enabled()).toBe(false);
  await expect(reminders.plan(db, 71, action.evidence)).rejects.toMatchObject({ code: 'REMINDER_ASSISTANT_DISABLED' });
  await expect(reminders.execute(db, 71, 'previous-plan')).rejects.toMatchObject({ code: 'REMINDER_ASSISTANT_DISABLED' });
  expect(callTextAi).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
  expect(db.connect).not.toHaveBeenCalled();
});
