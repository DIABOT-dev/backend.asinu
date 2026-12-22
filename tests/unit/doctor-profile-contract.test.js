const crypto = require('node:crypto');

process.env.DOCTOR_ASINU_INTEGRATION_SECRET = 'doctor-profile-test-secret';
process.env.DOCTOR_DEFAULT_TENANT_ID = 'clinic-demo';
delete require.cache[require.resolve('../../src/services/integrations/doctor-profile.service')];
const {
  assertProfileRequest,
  loadPatientProfile,
  verifyDoctorSignature,
} = require('../../src/services/integrations/doctor-profile.service');

test('doctor profile boundary accepts a valid tenant-scoped request', () => {
  expect(
    assertProfileRequest({ tenant_id: 'clinic-demo', app_user_id: '42', task_id: 'task-1' })
  ).toEqual({ tenantId: 'clinic-demo', appUserId: '42', taskId: 'task-1' });
});

test('doctor profile boundary rejects invalid signatures and tenants', () => {
  const body = { tenant_id: 'clinic-demo', app_user_id: '42', task_id: 'task-1' };
  const rawBody = Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac('sha256', process.env.DOCTOR_ASINU_INTEGRATION_SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');

  expect(() =>
    verifyDoctorSignature({
      headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
      rawBody,
      body,
    })
  ).not.toThrow();
  expect(() =>
    verifyDoctorSignature({
      headers: {
        'x-doctor-timestamp': timestamp,
        'x-doctor-signature': `${signature.slice(0, -1)}${signature.endsWith('0') ? '1' : '0'}`,
      },
      rawBody,
      body,
    })
  ).toThrow();
  expect(() =>
    assertProfileRequest({ tenant_id: 'other-clinic', app_user_id: '42', task_id: 'task-1' })
  ).toThrow();
});

test('doctor patient profile includes the assigned patient avatar from the profile record', async () => {
  const avatarUrl = 'https://avatar.example/patient.jpg';
  const body = { tenant_id: 'clinic-demo', app_user_id: '42', task_id: 'task-1' };
  const rawBody = Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac('sha256', process.env.DOCTOR_ASINU_INTEGRATION_SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');
  const req = {
    headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
    rawBody,
    body,
  };
  const pool = {
    query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ app_user_id: '42' }] })
      .mockResolvedValueOnce({ rows: [{ id: 42, avatar_url: avatarUrl }] })
      .mockImplementation(async () => ({ rows: [] })),
  };

  await expect(loadPatientProfile(pool, req)).resolves.toMatchObject({ avatar_url: avatarUrl });
  expect(pool.query).toHaveBeenNthCalledWith(2, expect.stringContaining('u.avatar_url'), ['42', null]);
});

test('profile history fetches only shared check-ins from the signed consultation scope', async () => {
  const body = { tenant_id: 'clinic-demo', app_user_id: '42', task_id: 'task-1', history_task_ids: ['task-1', 'task-2'] };
  const rawBody = Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', process.env.DOCTOR_ASINU_INTEGRATION_SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  const snapshot = {
    checkin_id: 8, completed_at: '2026-11-30T08:00:00Z', body_locations: [],
    answers: [{ question: 'Fixture question', answer: 'Fixture symptom' }],
    baseline_answers: [], health_timeline: 'Separate private snapshot',
  };
  const pool = {
    query: jest.fn(async (sql, args) => {
      if (sql.includes('AS app_user_id, checkin_attachment')) return { rows: [{ app_user_id: '42' }] };
      if (sql.includes('u.avatar_url')) return {
        rows: [{
          id: 42, age: '40-49', height_cm: '170.00', weight_kg: '65.00',
          declared_weight_kg: '62.50', daily_medication: 'Chỉ thực phẩm chức năng',
          raw_profile: { medications: ['  Thuốc mẫu ', 'Thuốc mẫu', { name: 'Thuốc mẫu khác', private_note: 'Do not return' }, 12] },
        }],
      };
      if (sql.includes('doctor_patient_medical_records')) expect(args).toEqual(['42', ['task-1', 'task-2'], null]);
      if (sql.includes('AND checkin_attachment IS NOT NULL')) {
        expect(args).toEqual(['clinic-demo', '42', ['task-2'], null]);
        return { rows: [{ task_id: 'task-2', checkin_attachment: JSON.stringify(snapshot) }] };
      }
      return { rows: [] };
    }),
  };
  const profile = await loadPatientProfile(pool, {
    body, rawBody, headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
  });
  expect(profile).toMatchObject({
    age: null, declared_age_range: '40-49', height_cm: '170.00', weight_kg: '65.00',
    declared_weight_kg: '62.50', declared_daily_medication: 'supplements_only',
    declared_medications: ['Thuốc mẫu', 'Thuốc mẫu khác'],
  });
  expect(profile).not.toHaveProperty('raw_profile');
  expect(profile.history_checkins).toEqual([expect.objectContaining({ task_id: 'task-2', answers: snapshot.answers })]);
  expect(profile.history_checkins[0]).not.toHaveProperty('health_timeline');
});
