'use strict';

jest.mock('../../src/services/payment/consultation-credit.service', () => ({
  reserveConsultationCredit: jest.fn(async () => ({ state: 'none' })),
}));
jest.mock('../../src/services/payment/consultation-payment-reuse.service', () => ({
  reserveConsultationPaymentReuse: jest.fn(async () => false),
}));

jest.mock('../../src/services/integrations/doctor-task.policy', () => ({
  ...jest.requireActual('../../src/services/integrations/doctor-task.policy'),
  normalizeSpecialty: jest.fn((value) => value),
}));
jest.mock('../../src/services/integrations/doctor-task.service', () => ({
  stableJson: (input) => input,
  assertDoctorTaskConfig: jest.fn(),
  assertTenantAllowed: jest.fn(),
  resolveAutomaticConsultationTenant: jest.fn(async () => ({ tenant_id: 'clinic-on-duty', doctor_available: true })),
  isConsultationDoctorAvailable: jest.fn(async () => true),
  enqueueDoctorTask: jest.fn(async () => ({ task_id: 'task-1' })),
}));
jest.mock('../../src/services/payment/consultation-sepay.service', () => ({
  checkoutEnabled: jest.fn(() => false),
  consultationPrice: 100000,
  prepareConsultationCheckout: jest.fn(async () => null),
}));
jest.mock('../../src/services/integrations/crm-event.service', () => ({
  enqueueCrmEvent: jest.fn(async () => {}),
}));
jest.mock('../../src/services/notification/notification-dispatch.service', () => ({
  insertNotificationRecord: jest.fn(async () => 23),
  deliverNotification: jest.fn(async () => {}),
}));

const doctorTask = require('../../src/services/integrations/doctor-task.service');
const crm = require('../../src/services/integrations/crm-event.service');
const sepay = require('../../src/services/payment/consultation-sepay.service');
const reuse = require('../../src/services/payment/consultation-payment-reuse.service');
const notifications = require('../../src/services/notification/notification-dispatch.service');
const {
  requestDoctorTask, flushPaidConsultationDrafts,
} = require('../../src/services/integrations/doctor-task-request.service');
const { encryptHealthField } = require('../../src/security/health-field-encryption');
const screeningAnswers = [
  ['red_flags', 'none'],
  ['associated', 'none'],
  ['onset', 'today'],
  ['progression', 'stable'],
  ['impact', 'mild'],
].map(([step, value]) => ({ step, values: [value], text: '' }));
const screenedInput = () => ({
  summary: 'Tôi bị đau đầu',
  consent_version: 'v2',
  service_code: 'consult',
  specialty: 'general',
  clinical_intake: {
    symptom_onset: 'today',
    progression: 'stable',
    severity: 'mild',
    emergency_confirmation: true,
    screening_answers: screeningAnswers,
  },
});

function database(rows) {
  const pool = { query: jest.fn().mockResolvedValue({ rows }) };
  pool.connect = jest.fn().mockResolvedValue(pool);
  pool.release = jest.fn();
  return pool;
}
beforeEach(() => jest.clearAllMocks());

test('a retained consultation payment queues the next case without issuing another QR', async () => {
  const pool = database([{ id: 7, consent_accepted_at: new Date(), consent_version: 'v2' }]);
  const input = { ...screenedInput(), task_id: 'next-task', tenant_id: 'clinic-demo' };
  sepay.checkoutEnabled.mockReturnValueOnce(true);
  reuse.reserveConsultationPaymentReuse.mockResolvedValueOnce(true);
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({
    kind: 'CREATED', result: { task_id: 'task-1', reused_payment: true },
  });
  expect(reuse.reserveConsultationPaymentReuse).toHaveBeenCalledWith(pool, 7, 'clinic-demo', 'next-task');
  expect(sepay.prepareConsultationCheckout).toHaveBeenCalledTimes(1);
  expect(sepay.prepareConsultationCheckout).toHaveBeenCalledWith(pool, 7, 'clinic-demo', 'next-task', false);
});

test('stops before creating a task when the patient does not exist', async () => {
  const pool = database([]);
  await expect(requestDoctorTask(pool, 7, {})).resolves.toEqual({ kind: 'PATIENT_NOT_FOUND' });
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
});

test('persists versioned consent and queues both CRM events before returning the task', async () => {
  const patient = { id: 7, display_name: 'An', consent_version: 'old' };
  const pool = database([patient]);
  const input = screenedInput();
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({
    kind: 'CREATED',
    result: { task_id: 'task-1' },
  });
  expect(pool.query.mock.calls.some(([sql]) => sql.includes('UPDATE users'))).toBe(true);
  expect(pool.query.mock.calls.at(-1)[0]).toBe('COMMIT');
  expect(crm.enqueueCrmEvent.mock.calls.map((call) => call[1])).toEqual([
    'consent.updated',
    'service.requested',
  ]);
  expect(doctorTask.enqueueDoctorTask).toHaveBeenCalledWith(pool, {
    user: patient,
    input: expect.objectContaining({
      summary: expect.stringContaining('Bạn có dấu hiệu nào'),
      priority: 'normal',
      screening_result: expect.objectContaining({ screening_version: 'consultation-v2' }),
    }),
  });
});

test('requires confirmation of the existing SePay order before queueing a paid consultation', async () => {
  const pool = database([{ id: 7, consent_accepted_at: new Date(), consent_version: 'v2' }]);
  const query = pool.query.getMockImplementation();
  pool.query.mockImplementation((sql, ...args) =>
    /FROM (doctor_task_outbox|doctor_paid_checkout_drafts)/.test(sql)
      ? Promise.resolve({ rows: [], rowCount: 0 }) : query(sql, ...args)
  );
  const input = { ...screenedInput(), task_id: 'new-task', tenant_id: 'clinic-demo' };
  sepay.checkoutEnabled.mockReturnValueOnce(true);
  sepay.prepareConsultationCheckout.mockResolvedValueOnce(null).mockResolvedValueOnce({ paid: false, amount: 100000 });
  await expect(requestDoctorTask(pool, 7, input)).resolves.toEqual({
    kind: 'PAYMENT_REQUIRED', payment: { paid: false, amount: 100000 },
  });
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
  expect(crm.enqueueCrmEvent).not.toHaveBeenCalled();
  expect(sepay.prepareConsultationCheckout).toHaveBeenLastCalledWith(pool, 7, 'clinic-demo', 'new-task', true);

  sepay.prepareConsultationCheckout.mockResolvedValueOnce({ paid: true, amount: 100000 });
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({ kind: 'CREATED' });
  expect(sepay.prepareConsultationCheckout).toHaveBeenLastCalledWith(pool, 7, 'clinic-demo', 'new-task', false);
  expect(doctorTask.enqueueDoctorTask).toHaveBeenCalledTimes(1);
});

test('automatic assignment keeps the same clinic across a checkout retry and never supplies a preferred doctor', async () => {
  const pool = database([{ id: 7, consent_accepted_at: new Date(), consent_version: 'v2' }]);
  const query = pool.query.getMockImplementation();
  let savedRoute;
  pool.query.mockImplementation((sql, ...args) => {
    if (sql.includes('UNION ALL')) return Promise.resolve({ rows: savedRoute ? [{ tenant_id: savedRoute }] : [] });
    if (/FROM (doctor_task_outbox|doctor_paid_checkout_drafts)/.test(sql)) return Promise.resolve({ rows: [], rowCount: 0 });
    return query(sql, ...args);
  });
  const input = {
    ...screenedInput(), task_id: 'auto-task', tenant_id: 'clinic-demo',
    service_code: 'doctor-consultation', service_flow: 'clinical', source_channel: 'asinu-mobile',
    preferred_doctor_id: '10000000-0000-4000-8000-000000000001',
  };
  sepay.checkoutEnabled.mockReturnValueOnce(true).mockReturnValueOnce(true);
  sepay.prepareConsultationCheckout.mockResolvedValueOnce(null).mockResolvedValueOnce({ paid: false, amount: 100000 });
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({ kind: 'PAYMENT_REQUIRED', tenant_id: 'clinic-on-duty' });
  savedRoute = 'clinic-on-duty';
  sepay.prepareConsultationCheckout.mockResolvedValueOnce({ paid: true, amount: 100000 });
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({ kind: 'CREATED', result: { tenant_id: 'clinic-on-duty' } });
  expect(doctorTask.resolveAutomaticConsultationTenant).toHaveBeenCalledTimes(1);
  expect(doctorTask.resolveAutomaticConsultationTenant).toHaveBeenCalledWith('clinic-demo', 'normal');
  expect(doctorTask.enqueueDoctorTask).toHaveBeenLastCalledWith(pool, expect.objectContaining({
    input: expect.objectContaining({ tenant_id: 'clinic-on-duty', specialty: 'general', auto_assign: true, preferred_doctor_id: null }),
  }));
  expect(crm.enqueueCrmEvent).toHaveBeenCalledWith(pool, 'service.requested', expect.objectContaining({ doctor_ref: null }), expect.any(Object));
});

test('an offline clinic requires explicit consent before creating checkout', async () => {
  const pool = database([{ id: 7, consent_accepted_at: new Date(), consent_version: 'v2' }]);
  const query = pool.query.getMockImplementation();
  pool.query.mockImplementation((sql, ...args) =>
    /FROM (doctor_task_outbox|doctor_paid_checkout_drafts)/.test(sql)
      ? Promise.resolve({ rows: [], rowCount: 0 }) : query(sql, ...args)
  );
  const input = { ...screenedInput(), task_id: 'prepay-task', tenant_id: 'clinic-demo', auto_assign: true };
  const offlineRoute = { tenant_id: 'clinic-demo', doctor_available: false };
  doctorTask.resolveAutomaticConsultationTenant.mockResolvedValueOnce(offlineRoute).mockResolvedValueOnce(offlineRoute);
  sepay.checkoutEnabled.mockReturnValueOnce(true).mockReturnValueOnce(true);

  await expect(requestDoctorTask(pool, 7, input)).resolves.toEqual({
    kind: 'PREPAY_OFFER', prepay_offer: { amount: 100000 }, tenant_id: 'clinic-demo',
  });
  expect(sepay.prepareConsultationCheckout.mock.calls.every((call) => call[4] === false)).toBe(true);

  sepay.prepareConsultationCheckout.mockResolvedValueOnce(null).mockResolvedValueOnce({
    paymentId: 50, paid: false, amount: 100000,
  });
  await expect(requestDoctorTask(pool, 7, { ...input, allow_prepay_without_doctor: true })).resolves.toMatchObject({
    kind: 'PAYMENT_REQUIRED',
  });
  const inserted = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO doctor_paid_checkout_drafts'));
  expect(inserted[1][4]).toBe(true);
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
});

test('the paid draft worker retries offline cases and releases them when a doctor is available', async () => {
  const patient = { id: 7, language_preference: 'vi' };
  const input = {
    ...screenedInput(), task_id: 'prepay-task', tenant_id: 'clinic-demo', priority: 'normal', credit_state: 'none',
  };
  const draft = {
    payment_id: 50, user_id: 7, consultation_task_id: input.task_id, wait_for_available_doctor: true,
    sealed_request: encryptHealthField(7, 'doctor_paid_checkout_drafts.sealed_request', JSON.stringify({ patient, input })),
  };
  const pool = database([]);
  pool.query.mockImplementation((sql) => Promise.resolve({
    rows: sql.includes('FOR UPDATE OF p,d') ? [draft] : [],
  }));
  doctorTask.resolveAutomaticConsultationTenant
    .mockResolvedValueOnce({ tenant_id: 'clinic-demo', doctor_available: false })
    .mockResolvedValueOnce({ tenant_id: 'clinic-on-duty', doctor_available: true });

  await flushPaidConsultationDrafts(pool, 1);
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
  expect(notifications.insertNotificationRecord).not.toHaveBeenCalled();
  expect(pool.query.mock.calls.some(([sql]) => sql.includes("INTERVAL '15 seconds'"))).toBe(true);

  await flushPaidConsultationDrafts(pool, 1);
  expect(doctorTask.enqueueDoctorTask).toHaveBeenCalledWith(pool, expect.objectContaining({
    input: expect.objectContaining({ tenant_id: 'clinic-on-duty' }),
  }));
  expect(notifications.insertNotificationRecord).toHaveBeenCalledWith(pool, expect.objectContaining({
    type: 'doctor_consultation_payment_confirmed', body: expect.stringContaining('phù hợp trực tuyến'),
    data: expect.objectContaining({ tenant_id: 'clinic-on-duty' }),
  }));
  expect(notifications.deliverNotification).toHaveBeenCalledWith(pool, 23);
  expect(pool.query.mock.calls.find(([sql]) => sql.includes('SET dispatched_at = NOW()'))[1])
    .toEqual([50, 'clinic-on-duty']);
});

test.each([undefined, screeningAnswers.slice(0, 3)])(
  'missing or incomplete screening cannot create tasks or consent events: %j',
  (answers) => {
    const pool = database([{ id: 7 }]);
    const input = screenedInput();
    input.clinical_intake.screening_answers = answers;
    return requestDoctorTask(pool, 7, input).then((outcome) => {
      expect(outcome.kind).toBe('CONSULTATION_SCREENING_REQUIRED');
      expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
      expect(crm.enqueueCrmEvent).not.toHaveBeenCalled();
      expect(pool.query).toHaveBeenCalledTimes(1);
    });
  }
);

test('an unfinished questionnaire with warning signs still requires the remaining answers', async () => {
  const pool = database([{ id: 7 }]);
  const input = screenedInput();
  input.priority = 'normal';
  input.clinical_intake.screening_answers = [{ step: 'red_flags', values: ['option:0'], text: '' }];
  const outcome = await requestDoctorTask(pool, 7, input);
  expect(outcome.kind).toBe('CONSULTATION_SCREENING_REQUIRED');
  expect(outcome.screening.suitable_for_remote_care).toBe(false);
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
});

test.each([
  ['Tôi bị đau đầu', 'option:0', 'urgent', true],
  ['Tôi bị đau đầu', 'unsure', 'normal', false],
  ['I have severe chest pain', 'none', 'urgent', true],
])('queues a completed case for expert review (%s, %s)', async (summary, warning, priority, emergency) => {
  const pool = database([{ id: 7 }]);
  const input = screenedInput();
  input.summary = summary;
  input.priority = 'normal';
  input.clinical_intake.screening_answers = [
    { ...screeningAnswers[0], values: [warning] }, ...screeningAnswers.slice(1),
  ];
  await expect(requestDoctorTask(pool, 7, input)).resolves.toMatchObject({ kind: 'CREATED' });
  const queued = doctorTask.enqueueDoctorTask.mock.calls[0][1].input;
  expect(queued).toMatchObject({
    priority,
    screening_result: {
      emergency, suitable_for_remote_care: null, reason: 'consultation_review_requested',
      screening_version: 'consultation-review-v1',
    },
  });
});

test('client risk fields cannot downgrade the replayed answers or patient context', async () => {
  const patient = { id: 7, birth_year: 1940 };
  const pool = database([patient]);
  const input = screenedInput();
  input.priority = 'normal';
  input.clinical_intake.screening_answers = screeningAnswers.map((answer) =>
    answer.step === 'progression' ? { ...answer, values: ['worsening'] } : answer
  );
  await requestDoctorTask(pool, 7, input);
  const queued = doctorTask.enqueueDoctorTask.mock.calls[0][1].input;
  expect(queued.priority).toBe('high');
  expect(queued.clinical_intake.progression).toBe('worsening');
  expect(queued.summary).toContain('Nặng dần');
});

test('a finalized gift id cannot recreate a consultation after its original request is anonymized', async () => {
  const credits = require('../../src/services/payment/consultation-credit.service');
  credits.reserveConsultationCredit.mockResolvedValueOnce({ state: 'released' });
  const pool = database([{ id: 7, consent_accepted_at: new Date(), consent_version: 'v2' }]);
  const defaultQuery = pool.query.getMockImplementation();
  pool.query.mockImplementation((sql, ...args) =>
    sql.includes('FROM doctor_task_outbox')
      ? Promise.resolve({ rows: [] })
      : defaultQuery(sql, ...args)
  );
  await expect(
    requestDoctorTask(pool, 7, {
      ...screenedInput(),
      task_id: 'old-finalized-task',
      tenant_id: 'clinic-demo',
    })
  ).rejects.toMatchObject({ statusCode: 409, code: 'DOCTOR_TASK_CLOSED' });
  expect(doctorTask.enqueueDoctorTask).not.toHaveBeenCalled();
  expect(pool.query).toHaveBeenCalledWith('ROLLBACK');
});
