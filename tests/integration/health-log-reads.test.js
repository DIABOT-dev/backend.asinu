'use strict';

// Exercise the retained logging paths with the temporary pause lifted.
process.env.FOOD_AND_WATER_LOGGING_ENABLED = 'true';

const { Client } = require('pg');
const { getRecentLogs, getTodayLogs } = require('../../src/services/profile/mobile.service');

const url = process.env.CHECKIN_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('health log reads on PostgreSQL', () => {
  let client;

  beforeAll(async () => {
    client = new Client({ connectionString: url, options: '-c statement_timeout=5000' });
    await client.connect();
    await client.query(`
      BEGIN;
      SET LOCAL TIME ZONE 'Asia/Ho_Chi_Minh';
      CREATE TEMP TABLE logs_common (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id INT, log_type TEXT,
        occurred_at TIMESTAMPTZ, source TEXT, note TEXT, metadata JSONB, created_at TIMESTAMPTZ
      );
      CREATE TEMP TABLE glucose_logs (
        log_id UUID PRIMARY KEY, value NUMERIC(10,2), unit TEXT, context TEXT, meal_tag TEXT
      );
      CREATE TEMP TABLE water_logs (log_id UUID PRIMARY KEY, volume_ml INT);
      CREATE TEMP TABLE blood_pressure_logs (
        log_id UUID PRIMARY KEY, systolic INT, diastolic INT, pulse INT, unit TEXT
      );
      WITH logs AS (
        INSERT INTO logs_common (user_id, log_type, occurred_at)
        SELECT 7, 'glucose', CURRENT_DATE + n * INTERVAL '1 minute'
        FROM generate_series(0, 49) n
        RETURNING id
      )
      INSERT INTO glucose_logs SELECT id, 98.50, 'mg/dL', NULL, NULL FROM logs;
      WITH log AS (
        INSERT INTO logs_common (user_id, log_type, occurred_at)
        VALUES (7, 'water', CURRENT_DATE + INTERVAL '23 hours 59 minutes 59.999 seconds')
        RETURNING id
      )
      INSERT INTO water_logs SELECT id, 250 FROM log;
      INSERT INTO logs_common (user_id, log_type, occurred_at) VALUES
        (7, 'water', CURRENT_DATE + INTERVAL '1 day'),
        (7, 'glucose', CURRENT_DATE - INTERVAL '1 millisecond'),
        (7, 'bp', CURRENT_DATE + INTERVAL '10 hours'),
        (7, 'weight', CURRENT_DATE + INTERVAL '9 hours'),
        (8, 'glucose', CURRENT_DATE + INTERVAL '8 hours');
    `);
  });

  afterAll(async () => {
    if (client) {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  test('batches detail reads, keeps database value types and isolates the selected user and date', async () => {
    const pool = { query: jest.fn((...args) => client.query(...args)) };
    const today = await getTodayLogs(pool, 7);
    expect(today).toMatchObject({
      ok: true,
      count: 52,
      breakdown: { water: 1, bp: 1, glucose: 50 },
    });
    expect(pool.query).toHaveBeenCalledTimes(4);
    expect(today.logs[0]).toMatchObject({ log_type: 'water', detail: { volume_ml: 250 } });
    expect(today.logs[1]).toMatchObject({ log_type: 'bp', detail: {} });
    expect(today.logs[2]).toMatchObject({
      log_type: 'glucose',
      detail: { value: '98.50', unit: 'mg/dL' },
    });

    const typed = await getTodayLogs(client, 7, { type: 'glucose' });
    expect(typed).toMatchObject({ ok: true, count: 50 });
    expect(typed.logs).toEqual(today.logs.slice(2));

    const recent = await getRecentLogs(client, 7, { limit: 2 });
    expect(recent.logs.map(({ detail }) => detail)).toEqual([{}, { volume_ml: 250 }]);
    expect(await getTodayLogs(client, 9)).toEqual({ ok: true, logs: [], count: 0, breakdown: {} });
  });
});
