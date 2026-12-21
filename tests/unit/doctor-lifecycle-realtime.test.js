'use strict';
jest.mock('../../src/services/payment/consultation-credit.service', () => ({
  settleConsultationCredit: jest.fn(async () => ({ state: null })),
}));
jest.mock('../../src/services/payment/consultation-payment-reuse.service', () => ({
  settleConsultationPaymentReuse: jest.fn(async () => {}),
}));
jest.mock('../../src/services/integrations/doctor-earnings-projection.service', () => ({
  enqueueVerifiedConsultationReceipts: jest.fn(async () => {}),
}));

jest.mock('../../src/services/integrations/doctor-task.service', () => ({
  assertTenantAllowed: jest.fn(),
}));
jest.mock('../../src/services/integrations/doctor-profile.service', () => ({
  verifyDoctorSignature: jest.fn(),
}));
jest.mock('../../src/security/health-field-encryption', () => ({
  encryptHealthField: jest.fn((_userId, _field, value) => value),
}));
jest.mock('../../src/services/health/health-timeline.service', () => ({
  rebuildPatientHealthTimeline: jest.fn(async () => {}),
}));
jest.mock('../../src/services/integrations/doctor-chat-realtime', () => ({
  broadcastChatEvent: jest.fn(),
}));
jest.mock('../../src/services/notification/notification-dispatch.service', () => ({
  reserveNotification: jest.fn(),
}));

const {
  ingestDoctorLifecycle,
} = require('../../src/services/integrations/doctor-lifecycle.service');
const { broadcastChatEvent } = require('../../src/services/integrations/doctor-chat-realtime');
const { reserveNotification } = require('../../src/services/notification/notification-dispatch.service');
const { settleConsultationPaymentReuse } = require('../../src/services/payment/consultation-payment-reuse.service');
const { enqueueVerifiedConsultationReceipts } = require('../../src/services/integrations/doctor-earnings-projection.service');
const {
  rebuildPatientHealthTimeline,
} = require('../../src/services/health/health-timeline.service');

function request(status = 'accepted') {
  return {
    body: {
      event_id: 'synthetic-lifecycle-event',
      event_type: `service.${status}`,
      source: 'asinu-doctor',
      version: 1,
      occurred_at: '2026-10-29T08:00:00.000Z',
      correlation_id: 'synthetic-task',
      payload: {
        tenant_id: 'clinic-demo',
        app_order_id: 'synthetic-task',
        app_user_id: '42',
        service_code: 'doctor-consultation',
        source_channel: 'asinu-mobile',
        specialty: 'general',
        service_flow: 'clinical',
        priority: 'normal',
        summary: 'Synthetic concern',
        status,
      },
    },
  };
}

function database({ insert, existing, patient = true, owner = '42', ended = false } = {}) {
  return {
    query: jest.fn(async (sql) => {
      if (sql.includes('SELECT 1 FROM users')) return { rows: patient ? [{ exists: 1 }] : [] };
      if (sql.includes('SELECT language_preference FROM users')) return { rows: ended ? [] : [{ language_preference: 'vi' }] };
      if (sql.includes('FROM doctor_task_outbox')) return { rows: [{ app_user_id: owner }] };
      if (sql.includes('SELECT event_id')) return { rows: existing ? [existing] : [] };
      if (sql.includes('INSERT INTO doctor_task_lifecycle_events')) {
        return insert
          ? insert()
          : { rows: [{ event_id: 'synthetic-lifecycle-event', status: 'accepted' }] };
      }
      if (sql.includes('INSERT INTO doctor_patient_medical_records')) return { rows: [] };
      throw new Error('Unexpected lifecycle query');
    }),
  };
}

beforeEach(() => jest.clearAllMocks());

test('acceptance creates a localized patient notification linked to the correct consultation', async () => {
  const pool = database();
  await ingestDoctorLifecycle(pool, request());
  expect(settleConsultationPaymentReuse).toHaveBeenCalledWith(pool, 42, 'clinic-demo', 'synthetic-task', 'accepted');
  expect(enqueueVerifiedConsultationReceipts).toHaveBeenCalledWith(pool, {
    tenantId: 'clinic-demo',
    taskId: 'synthetic-task',
  });
  expect(reserveNotification).toHaveBeenCalledWith(pool, {
    userId: 42,
    title: 'Bác sĩ đã nhận ca tư vấn của bạn',
    body: expect.stringContaining('cuộc trò chuyện'),
    type: 'doctor_consultation_accepted',
    data: {
      type: 'doctor_consultation_accepted',
      event_id: 'synthetic-lifecycle-event',
      tenant_id: 'clinic-demo',
      task_id: 'synthetic-task',
    },
  });
});

test('a delayed acceptance for a case that has already ended does not notify the patient', async () => {
  await ingestDoctorLifecycle(database({ ended: true }), request());
  expect(reserveNotification).not.toHaveBeenCalled();
});

test('completion notifies the patient once per event, and ending follow-up does not announce a new completion', async () => {
  const pool = database();
  const complete = request('completed');
  await ingestDoctorLifecycle(pool, complete);
  expect(reserveNotification).toHaveBeenCalledWith(pool, expect.objectContaining({
    userId: 42,
    type: 'doctor_consultation_completed',
    data: expect.objectContaining({ event_id: complete.body.event_id, task_id: 'synthetic-task' }),
  }));
  jest.clearAllMocks();
  const close = request('completed');
  close.body.payload.follow_up_closed_by_patient = true;
  await ingestDoctorLifecycle(pool, close);
  expect(reserveNotification).not.toHaveBeenCalled();
  expect(settleConsultationPaymentReuse).not.toHaveBeenCalled();
  expect(enqueueVerifiedConsultationReceipts).not.toHaveBeenCalled();
  expect(broadcastChatEvent).toHaveBeenCalledWith(expect.objectContaining({
    type: 'chat.task.status.changed',
    data: { task_id: 'synthetic-task', status: 'completed' },
  }));
});

test('emits only after the new lifecycle INSERT has committed through pool autocommit', async () => {
  let finishInsert;
  let committed = false;
  const pool = database({
    insert: () =>
      new Promise((resolve) => {
        finishInsert = resolve;
      }),
  });
  broadcastChatEvent.mockImplementationOnce(() => expect(committed).toBe(true));
  const result = ingestDoctorLifecycle(pool, request());
  await new Promise(setImmediate);
  expect(finishInsert).toEqual(expect.any(Function));
  expect(broadcastChatEvent).not.toHaveBeenCalled();

  committed = true;
  finishInsert({ rows: [{ event_id: 'synthetic-lifecycle-event', status: 'accepted' }] });
  await expect(result).resolves.toMatchObject({ status: 'accepted', duplicate: false });
  expect(broadcastChatEvent).toHaveBeenCalledTimes(1);
  expect(broadcastChatEvent).toHaveBeenCalledWith({
    tenantId: 'clinic-demo',
    taskId: 'synthetic-task',
    type: 'chat.task.status.changed',
    data: { task_id: 'synthetic-task', status: 'accepted' },
  });
});

test('does not emit an event already ingested', async () => {
  const pool = database({
    existing: { event_id: 'synthetic-lifecycle-event', status: 'accepted' },
  });
  await expect(ingestDoctorLifecycle(pool, request())).resolves.toMatchObject({ duplicate: true });
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});

test('does not emit when a concurrent duplicate wins the INSERT', async () => {
  const pool = database({ insert: async () => ({ rows: [] }) });
  await ingestDoctorLifecycle(pool, request());
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});

test('does not emit when the INSERT is rejected', async () => {
  const error = new Error('Synthetic insert failure');
  const pool = database({
    insert: async () => {
      throw error;
    },
  });
  await expect(ingestDoctorLifecycle(pool, request())).rejects.toBe(error);
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});

test('does not emit lifecycle events for another patient', async () => {
  await expect(ingestDoctorLifecycle(database({ owner: '43' }), request())).rejects.toMatchObject({
    code: 'DOCTOR_TASK_NOT_FOUND',
  });
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});

test('does not emit for an account deleted before ingestion', async () => {
  await expect(
    ingestDoctorLifecycle(database({ patient: false }), request())
  ).resolves.toMatchObject({
    status: 'ignored',
    ignored_reason: 'PATIENT_ACCOUNT_DELETED',
  });
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});

test('waits for completed outcome persistence and sends only lifecycle metadata', async () => {
  let finishTimeline;
  rebuildPatientHealthTimeline.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishTimeline = resolve;
      })
  );
  const req = request('completed');
  req.body.payload.consultation_summary = {
    next_steps: '  Synthetic next step  ',
    warning_signs: '  ',
  };
  const pool = database();
  const result = ingestDoctorLifecycle(pool, req);
  await new Promise(setImmediate);
  expect(finishTimeline).toEqual(expect.any(Function));
  expect(broadcastChatEvent).not.toHaveBeenCalled();
  const recordInsert = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO doctor_patient_medical_records'));
  expect(recordInsert?.[1].slice(1, 5)).toEqual([null, null, 'Synthetic next step', null]);

  finishTimeline();
  await result;
  expect(broadcastChatEvent).toHaveBeenCalledWith({
    tenantId: 'clinic-demo',
    taskId: 'synthetic-task',
    type: 'chat.task.status.changed',
    data: { task_id: 'synthetic-task', status: 'completed' },
  });
});

test('completes the consultation without writing a timeline summary when all fields are blank', async () => {
  const pool = database();
  const req = request('completed');
  req.body.payload.consultation_summary = { assessment: '   ' };
  await ingestDoctorLifecycle(pool, req);
  expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO doctor_patient_medical_records'))).toBe(false);
  expect(rebuildPatientHealthTimeline).not.toHaveBeenCalled();
  expect(broadcastChatEvent).toHaveBeenCalledWith(expect.objectContaining({
    data: { task_id: 'synthetic-task', status: 'completed' },
  }));
});

test('does not emit if the request fails while persisting a completed outcome', async () => {
  rebuildPatientHealthTimeline.mockRejectedValueOnce(new Error('Synthetic timeline failure'));
  const req = request('completed');
  req.body.payload.consultation_summary = {
    problem_summary: 'Synthetic problem',
    assessment: 'Synthetic assessment',
    next_steps: 'Synthetic next step',
    warning_signs: 'Synthetic warning',
    follow_up_recommendation: 'Synthetic recommendation',
  };
  await expect(ingestDoctorLifecycle(database(), req)).rejects.toThrow(
    'Synthetic timeline failure'
  );
  expect(broadcastChatEvent).not.toHaveBeenCalled();
});
