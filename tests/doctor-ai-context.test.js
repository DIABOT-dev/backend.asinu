jest.mock('../src/security/health-field-encryption', () => ({
  decryptHealthRows: jest.fn((_userId, _table, _fields, rows) => rows),
}));
jest.mock('../src/services/integrations/doctor-task.service', () => ({
  assertTenantAllowed: jest.fn(),
}));
jest.mock('../src/services/integrations/doctor-profile.service', () => ({
  assertProfileRequest: (input) => ({
    tenantId: input.tenant_id,
    appUserId: input.app_user_id,
    taskId: input.task_id,
  }),
}));

const {
  loadDoctorClinicalContext,
} = require('../src/services/integrations/doctor-context.service');
const { conversationIntent } = require('../src/services/integrations/doctor-question-planner');

const input = {
  tenant_id: 'fixture-clinic',
  app_user_id: '42',
  task_id: 'fixture-task',
  clinical_support: { policy_version: 'fixture-policy' },
};
const message = (index, content, sender_type = 'patient', sender_ref = '42') => ({
  id: String(index),
  content,
  sender_type,
  sender_ref,
  message_type: 'reply',
  created_at: new Date(Date.UTC(2026, 9, 20, 0, index)).toISOString(),
});
const fixturePool = (messages, summary = '', intake = {}) => ({
  query: jest.fn(async (sql, params) => {
    if (sql.includes('FROM doctor_task_outbox'))
      return {
        rows: [{ app_user_id: '42', summary, created_at: '2026-10-20T00:00:00Z', ...intake }],
      };
    if (sql.includes('FROM doctor_task_messages') && params.length === 3) {
      expect(params).toEqual(['fixture-clinic', 'fixture-task', '42']);
      const limit = Number(sql.match(/LIMIT (\d+)/)?.[1] || messages.length);
      const eligible = sql.includes("'doctor-sla-worker'")
        ? messages.filter((item) => item.sender_ref !== 'doctor-sla-worker')
        : messages;
      const ordered = sql.includes('ORDER BY created_at ASC') ? eligible : eligible.toReversed();
      return { rows: ordered.slice(0, limit) };
    }
    return { rows: [] };
  }),
});

test('AI context keeps earlier answers in a consultation longer than twelve turns', async () => {
  const messages = Array.from({ length: 180 }, (_, i) =>
    message(i + 1, i ? 'Nội dung trao đổi giả lập.' : 'Tôi đau đầu 3 ngày nay.')
  );
  const context = await loadDoctorClinicalContext(fixturePool(messages), input);
  expect(context.conversation).toHaveLength(180);
  expect(context.conversation[0].message).toContain('3 ngày');
  expect(context.context_version).toBe('180');
});

test('automated SLA messages do not replace the latest clinical speaker', async () => {
  const context = await loadDoctorClinicalContext(
    fixturePool([
      message(1, 'Tôi đau bụng từ sáng nay.'),
      message(2, 'Ca đang được ưu tiên xử lý.', 'doctor', 'doctor-sla-worker'),
    ]),
    input
  );
  expect(context.conversation).toHaveLength(1);
  expect(conversationIntent(context)).toBe('clinical');
  expect(context.context_version).toBe('1');
});

test('the submitted patient complaint is available before the first chat message without inventing a message version', async () => {
  const intake = {
    clinical_intake: { symptom_onset: 'today', progression: 'stable', severity: 'moderate' },
    legal_screening: {
      emergency: false,
      reason: 'consultation_screened_follow_up',
      screened_at: '2026-10-20T00:00:00Z',
    },
  };
  const context = await loadDoctorClinicalContext(
    fixturePool([], 'Tôi đau bụng từ sáng nay.', intake),
    input
  );
  expect(context.conversation[0]).toMatchObject({
    role: 'patient',
    message: 'Tôi đau bụng từ sáng nay.',
    source: 'intake',
  });
  expect(context).toMatchObject(intake);
  expect(conversationIntent(context)).toBe('clinical');
  expect(context.context_version).toBe('0');
});

test('the actual conversation resolves the current medication gap without inventing an allergy denial', async () => {
  const context = await loadDoctorClinicalContext(
    fixturePool([message(1, 'Em chưa uống thuốc gì cả, cũng không có bệnh nền.')]),
    input
  );
  expect(context.missing_data.join(' ')).not.toContain('danh sách thuốc');
  expect(context.missing_data.join(' ')).toContain('dị ứng');
});

test('a health overview uses current birth information and typed observations, not edits or log metadata', async () => {
  const pool = fixturePool([], 'Gần đây tôi bị đau đầu.');
  const originalQuery = pool.query.getMockImplementation();
  let systolic = 125;
  let profileUpdatedAt = '2026-12-03T01:00:00Z';
  pool.query.mockImplementation(async (sql, params) => {
    if (sql.includes('FROM user_onboarding_profiles')) {
      if (sql.includes('p.*')) {
        return { rows: [{
          birth_year: 2003,
          birth_year_from_date: 1991,
          date_of_birth: '1991-10-20',
          updated_at: profileUpdatedAt,
          water_intake: 'Private profile water entry',
        }] };
      }
      expect(sql).toContain('COALESCE(EXTRACT(YEAR FROM p.date_of_birth)::int, p.birth_year)');
      expect(sql).not.toMatch(/water_intake|meals_per_day|dinner_time|sweet_intake|post_meal_drowsy/);
      return { rows: [{ birth_year: 1991, age: 35 }] };
    }
    if (sql.includes('common.log_type, common.source')) {
      expect(params).toEqual(['42', true]);
      expect(sql).toContain("log_type IN ('bp', 'blood_pressure', 'glucose', 'medication', 'insulin')");
      expect(sql).not.toMatch(/water_logs|meal_logs/);
      return { rows: [{
        occurred_at: '2026-12-04T02:00:00Z',
        systolic,
        diastolic: 80,
        note: 'Đổi năm sinh từ 2003 sang 1991',
        metadata: { operation: 'PROFILE_EDIT' },
      }] };
    }
    return originalQuery(sql, params);
  });
  const request = { ...input, touchpoint: 'patient_summary' };
  const context = await loadDoctorClinicalContext(pool, request);
  expect(context.profile.birth_year).toBe(1991);
  expect(context.health_timeline_markdown).toContain('blood pressure 125/80');
  expect(context.health_timeline_markdown).not.toMatch(/2003|1991-10-20|PROFILE_EDIT|Profile updated at|Private profile water entry/);
  expect(pool.query.mock.calls.some(([sql]) => sql.includes('FROM doctor_patient_files'))).toBe(false);
  expect(context.missing_data.join(' ')).not.toContain('giới tính');
  profileUpdatedAt = '2026-12-04T09:00:00Z';
  expect((await loadDoctorClinicalContext(pool, request)).context_hash).toBe(context.context_hash);
  systolic = 138;
  expect((await loadDoctorClinicalContext(pool, request)).context_hash).not.toBe(context.context_hash);
});

test('the signed completed plan is included in context and invalidates an older context hash when changed', async () => {
  const summary = {
    problem_summary: 'Đau bụng',
    assessment: 'Chưa xác định nguyên nhân',
    next_steps: 'Ghi nhật ký',
    warning_signs: 'Đau tăng cần khám',
    follow_up_recommendation: 'Trao đổi lại sau 48 giờ',
  };
  const first = await loadDoctorClinicalContext(fixturePool([]), {
    ...input,
    consultation_summary: summary,
  });
  const changed = await loadDoctorClinicalContext(fixturePool([]), {
    ...input,
    consultation_summary: { ...summary, next_steps: 'Khám trực tiếp trong hôm nay' },
  });
  expect(first.consultation_summary).toEqual(summary);
  expect(changed.context_hash).not.toBe(first.context_hash);
});
