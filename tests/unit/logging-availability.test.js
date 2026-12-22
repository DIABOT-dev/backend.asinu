process.env.FOOD_AND_WATER_LOGGING_ENABLED = 'false';
process.env.JOURNAL_SCREEN_ENABLED = 'false';

const { createLog, getRecentLogs, getTodayLogs } = require('../../src/services/profile/mobile.service');
const { updateMissionProgress } = require('../../src/services/missions/missions.service');
const { manager } = require('../../src/services/assistant/skills');
const { explicitCommand } = require('../../src/services/assistant/skills/explicit-command');
const { validatePlan } = require('../../src/services/assistant/app-assistant.service');

test.each(['water', 'meal'])('paused %s entries never connect to the database', async type => {
  const pool = { connect: jest.fn(), query: jest.fn() };
  expect(await createLog(pool, 1, { log_type: type, data: {} })).toMatchObject({ ok: false, statusCode: 400 });
  expect(await getRecentLogs(pool, 1, { type })).toMatchObject({ ok: false, statusCode: 400 });
  expect(await getTodayLogs(pool, 1, { type })).toMatchObject({ ok: false, statusCode: 400 });
  expect(pool.connect).not.toHaveBeenCalled();
  expect(pool.query).not.toHaveBeenCalled();
});

test.each(['log_water', 'log_meal'])('old clients cannot advance the paused %s mission', async key => {
  const pool = { query: jest.fn() };
  expect(await updateMissionProgress(pool, 1, key, 1)).toBeNull();
  expect(pool.query).not.toHaveBeenCalled();
});

test('assistant hides paused skills and rejects legacy plans while retaining measurement shortcuts', () => {
  const skills = manager.list(['journal']).map(skill => skill.name);
  expect(skills).toEqual(expect.arrayContaining(['open-glucose', 'open-blood-pressure']));
  expect(skills.some(name => /water|meal|open-logs/.test(name))).toBe(false);
  const request = { text: 'Tôi vừa uống 500 ml nước' };
  expect(explicitCommand(request)).toBeNull();
  expect(validatePlan({
    status: 'ready', actions: [{ type: 'water', volume_ml: 500, evidence: request.text }],
  }, request)).toBeNull();
});
