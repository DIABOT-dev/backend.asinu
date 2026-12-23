'use strict';

// Explicit opt-in: this suite must never run against an application database.
const databaseUrl = process.env.SECURITY_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['localhost', '127.0.0.1', ''].includes(url.hostname) ||
    !/^\/asinu_security_test_[a-z0-9_]+$/.test(url.pathname)
  ) {
    throw new Error('Security tests require a dedicated local asinu_security_test_* database');
  }
}
const describeDatabase = databaseUrl ? describe : describe.skip;
process.env.SEPAY_API_KEY = 'local-payment-test-key';
process.env.SEPAY_ACCOUNT_NUMBER = '12345';
process.env.SEPAY_BANK_CODE = 'VCB';
process.env.JWT_SECRET = 'local-payment-test-jwt-secret';
process.env.DOCTOR_TASKS_URL = 'https://doctor.example.test/v1/integrations/asinu/tasks';
process.env.DOCTOR_ASINU_INTEGRATION_SECRET = 'local-payment-test-doctor-key';
jest.mock('../src/lib/redis', () => ({
  cacheDel: jest.fn(),
  cacheGet: jest.fn(),
  cacheSet: jest.fn(),
}));
jest.mock('../src/services/notification/basic.notification.service', () => ({
  sendAndSave: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../src/services/integrations/crm-event.service', () => ({
  ...jest.requireActual('../src/services/integrations/crm-event.service'),
  emitCrmEventAsync: jest.fn(),
}));

const { Pool } = require('pg');
const { createHmac, randomBytes, randomUUID } = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const supertest = require('supertest');
const fs = require('fs');
const os = require('node:os');
const path = require('node:path');
const paymentService = require('../src/services/payment/payment.service');
const paymentController = require('../src/controllers/payment.controller');
const { webhookBodyParsers } = require('../src/routes/payment.routes');
const doctorTaskRoutes = require('../src/routes/doctor-task.routes');
const { prepareConsultationCheckout, readConsultationPayment } = require('../src/services/payment/consultation-sepay.service');
const { enqueueVerifiedConsultationReceipts } = require('../src/services/integrations/doctor-earnings-projection.service');
const subscriptionService = require('../src/services/payment/subscription.service');
const entitlement = require('../src/services/payment/entitlement.service');
const { assertNotRevoked } = require('../src/services/payment/iap-revocation.service');
const { cacheDel } = require('../src/lib/redis');
const { sendAndSave } = require('../src/services/notification/basic.notification.service');
const { requestDoctorTask, retryPaidConsultation, flushPaidConsultationDrafts } = require('../src/services/integrations/doctor-task-request.service');
const { enqueueDoctorTask } = require('../src/services/integrations/doctor-task.service');
const { listPatientConversation } = require('../src/services/integrations/doctor-patient-conversation.service');
const { listPatientTasks } = require('../src/services/integrations/doctor-messaging.service');
const { deleteAccount } = require('../src/services/profile/profile.service');
const { reconcileSePay } = require('../scripts/reconcile-sepay');
const nextSePayId = () => randomBytes(8).readBigUInt64BE().toString();

describeDatabase('payment security on PostgreSQL', () => {
  let pool;
  let userId;
  let orderCode;
  let webhookId;
  const future = () => new Date(Date.now() + 86400000).toISOString();
  const req = (overrides = {}) => ({
    headers: { authorization: 'Apikey local-payment-test-key' },
    body: {
      id: webhookId,
      gateway: 'Vietcombank',
      accountNumber: '12345',
      transactionDate: new Date().toISOString(),
      transferType: 'in',
      transferAmount: 10000,
      content: `asinupay${userId}order${orderCode}`,
      ...overrides,
    },
  });

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    userId = (
      await pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [
        `security-${randomUUID()}@example.test`,
      ])
    ).rows[0].id;
    orderCode = randomUUID().replace(/-/g, '');
    webhookId = nextSePayId();
    await pool.query(
      "INSERT INTO payments (user_id, order_code, amount, qr_url, expires_at) VALUES ($1,$2,10000,'https://qr.sepay.vn/img?acc=12345&bank=VCB', NOW() + INTERVAL '5 minutes')",
      [userId, orderCode]
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  test('consultation payment is bound to its case and never credits the wallet', async () => {
    const taskId = randomUUID();
    const transferBase = randomBytes(8).readBigUInt64BE() * 10n;
    const transferId = (sequence) => String(transferBase + BigInt(sequence));
    const checkout = await prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, true);
    expect(checkout).toMatchObject({ amount: 100000, paid: false });
    expect(await prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, true)).toEqual(checkout);
    await expect(prepareConsultationCheckout(pool, userId, 'tenant-b', taskId, true))
      .rejects.toMatchObject({ code: 'DOCTOR_PAYMENT_SCOPE_CONFLICT' });
    const bankedAt = new Date().toISOString();
    const transfer = (id, overrides = {}) => req({
      id, accountNumber: '12345', content: `Bank: ${checkout.order_code}`,
      transferAmount: 100000, transactionDate: bankedAt, ...overrides,
    });
    expect(await paymentService.handleWebhook(pool, transfer(transferId(1), { accountNumber: '999' })))
      .toMatchObject({ ok: false, statusCode: 400 });
    expect(await paymentService.handleWebhook(pool, transfer(transferId(2), { transferAmount: 99999 })))
      .toMatchObject({ ok: true, message: 'amount_mismatch' });
    expect(await prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, false)).toMatchObject({ paid: false });
    const captured = await Promise.all([
      paymentService.handleWebhook(pool, transfer(transferId(3))),
      paymentService.handleWebhook(pool, transfer(transferId(3))),
    ]);
    expect(captured.map(({ message }) => message).sort()).toEqual(['duplicate_ignored', 'matched']);
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await paymentController.handleWebhook(pool, transfer(transferId(3)), response);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ success: true });
    expect(await paymentService.handleWebhook(pool, transfer(transferId(4)))).toMatchObject({ message: 'extra_transfer' });
    expect(await prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, false)).toMatchObject({ paid: true });
    expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 0 });
    expect(await paymentService.getHistory(pool, userId)).toMatchObject({ total: 1 });
    const rows = await pool.query(
      `SELECT receipt.state, receipt.received_vnd FROM doctor_consultation_payment_receipts receipt
        JOIN payments payment ON payment.id=receipt.payment_id WHERE payment.consultation_task_id=$1
        ORDER BY receipt.transaction_id`,
      [taskId]
    );
    expect(rows.rows).toEqual([
      { state: 'amount_mismatch', received_vnd: '99999' },
      { state: 'matched', received_vnd: '100000' },
      { state: 'extra_transfer', received_vnd: '100000' },
    ]);
  });

  test('an MB virtual account pays its consultation only through the configured parent account', async () => {
    const keys = ['SEPAY_ACCOUNT_NUMBER', 'SEPAY_BANK_CODE', 'SEPAY_VIRTUAL_ACCOUNT_PARENT_NUMBER'];
    const original = keys.map((key) => process.env[key]);
    const parent = '10000001';
    const virtualAccount = 'VA10002000';
    process.env.SEPAY_ACCOUNT_NUMBER = virtualAccount;
    process.env.SEPAY_BANK_CODE = 'MB';
    delete process.env.SEPAY_VIRTUAL_ACCOUNT_PARENT_NUMBER;
    try {
      const taskId = randomUUID();
      const checkout = await prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, true);
      const bankedAt = new Date().toISOString();
      const incoming = req({
        accountNumber: parent, subAccount: virtualAccount, gateway: 'MB Bank',
        content: `Transfer ${checkout.order_code}`, transferAmount: checkout.amount, transactionDate: bankedAt,
      });
      await expect(paymentService.handleWebhook(pool, incoming))
        .resolves.toMatchObject({ ok: false, statusCode: 400, message: 'invalid_consultation_transfer' });

      process.env.SEPAY_VIRTUAL_ACCOUNT_PARENT_NUMBER = parent;
      await expect(paymentService.handleWebhook(pool, { ...incoming, headers: {} }))
        .resolves.toMatchObject({ ok: false, statusCode: 401 });
      for (const mismatch of [{ accountNumber: '10000002' }, { subAccount: 'VA10003000' }, { gateway: 'VCB' }]) {
        await expect(paymentService.handleWebhook(pool, { ...incoming, body: { ...incoming.body, ...mismatch } }))
          .resolves.toMatchObject({ ok: false, statusCode: 400, message: 'invalid_consultation_transfer' });
      }
      await expect(prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, false)).resolves.toMatchObject({ paid: false });
      expect((await pool.query('SELECT 1 FROM processed_webhooks WHERE webhook_id=$1', [webhookId])).rowCount).toBe(0);

      // The issued QR is authoritative for its case, including after a change of the default VA.
      process.env.SEPAY_ACCOUNT_NUMBER = 'VA10004000';
      const results = await Promise.all([
        paymentService.handleWebhook(pool, incoming), paymentService.handleWebhook(pool, incoming),
      ]);
      expect(results.map(({ message }) => message).sort()).toEqual(['duplicate_ignored', 'matched']);
      await expect(prepareConsultationCheckout(pool, userId, 'tenant-a', taskId, false)).resolves.toMatchObject({ paid: true });
      await expect(paymentService.getBalance(pool, userId)).resolves.toEqual({ balance: 0 });
      expect((await pool.query('SELECT kind FROM vnd_payment_journal WHERE transaction_id=$1 ORDER BY kind', [webhookId])).rows)
        .toEqual([{ kind: 'bank_receipt' }, { kind: 'consultation_advance' }]);
    } finally {
      keys.forEach((key, index) => {
        if (original[index] === undefined) delete process.env[key];
        else process.env[key] = original[index];
      });
    }
  });

  test('two concurrent QR requests replay the pending order and amount changes are rejected', async () => {
    const key = randomUUID();
    const create = () => paymentService.createQR(pool, userId, 48000, key);
    const [first, retry] = await Promise.all([create(), create()]);
    expect(first).toEqual(retry);
    expect(first.status).toBe('pending');
    await expect(paymentService.createQR(pool, userId, 48001, key)).rejects.toMatchObject({ statusCode: 409 });
    expect((await pool.query('SELECT 1 FROM payments WHERE payer_id=$1 AND idempotency_key=$2', [userId, key])).rowCount).toBe(1);
  });

  test('requires the configured HMAC over the original bytes and a fresh signature timestamp', async () => {
    const key = 'local-fixture-hmac-sepay-secret';
    const previous = process.env.SEPAY_WEBHOOK_SECRET;
    process.env.SEPAY_WEBHOOK_SECRET = key;
    const incoming = req();
    try {
      expect(await paymentService.handleWebhook(pool, incoming)).toMatchObject({ statusCode: 401 });
      const rawBody = Buffer.from(JSON.stringify(incoming.body, null, 2));
      const signed = (timestamp) => ({
        ...incoming,
        rawBody,
        headers: {
          'x-sepay-timestamp': String(timestamp),
          'x-sepay-signature': 'sha256=' + createHmac('sha256', key).update(`${timestamp}.`).update(rawBody).digest('hex'),
        },
      });
      const now = Math.floor(Date.now() / 1000);
      expect(await paymentService.handleWebhook(pool, signed(now - 301))).toMatchObject({ statusCode: 401 });
      expect(await paymentService.handleWebhook(pool, signed(now + 301))).toMatchObject({ statusCode: 401 });
      const changedBytes = Buffer.from(JSON.stringify(incoming.body));
      expect(await paymentService.handleWebhook(pool, { ...signed(now), rawBody: changedBytes }))
        .toMatchObject({ statusCode: 401 });
      expect(await paymentService.handleWebhook(pool, signed(now))).toMatchObject({ ok: true, message: 'completed' });
      expect(await paymentService.handleWebhook(pool, signed(now))).toMatchObject({ ok: true, message: 'duplicate_ignored' });
    } finally {
      if (previous === undefined) delete process.env.SEPAY_WEBHOOK_SECRET;
      else process.env.SEPAY_WEBHOOK_SECRET = previous;
    }
  });

  test('HTTP webhook parses signed JSON bytes and rejects oversized requests before posting', async () => {
    const secret = 'local-http-fixture-hmac-sepay-key';
    const previous = process.env.SEPAY_WEBHOOK_SECRET;
    process.env.SEPAY_WEBHOOK_SECRET = secret;
    const app = express();
    app.post('/api/payments/webhook', ...webhookBodyParsers);
    app.use(express.json());
    app.post('/api/payments/webhook', (request, response) => paymentController.handleWebhook(pool, request, response));
    app.use((error, _request, response, _next) => response.sendStatus(error.statusCode || 500));
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/payments/webhook`;
      const timestamp = String(Math.floor(Date.now() / 1000));
      const send = (body) => fetch(url, {
        method: 'POST', body, headers: {
          'content-type': 'application/json', 'x-sepay-timestamp': timestamp,
          'x-sepay-signature': 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex'),
        },
      });
      const incoming = req().body;
      const tooLarge = await send(JSON.stringify({ ...incoming, description: 'x'.repeat(34_000) }));
      expect(tooLarge.status).toBe(413);
      await tooLarge.text();
      expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 0 });
      const accepted = await send(JSON.stringify(incoming, null, 2));
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ success: true });
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      if (previous === undefined) delete process.env.SEPAY_WEBHOOK_SECRET;
      else process.env.SEPAY_WEBHOOK_SECRET = previous;
    }
  });

  test.each([
    { id: 0 }, { id: ['1'] }, { transferType: undefined }, { transferAmount: [10000] },
    { transferAmount: '1e4' }, { accountNumber: 12345 }, { gateway: undefined },
    { transactionDate: '2026-02-30 10:30:00' }, { transactionDate: '2026-12-15 10:75:00' },
    { gateway: 'MBBank' }, { code: ['unexpected'] },
  ])('invalid or mismatched provider data never allocates a payment (%j)', async (patch) => {
    expect(await paymentService.handleWebhook(pool, req(patch))).toMatchObject({ ok: false, statusCode: 400 });
    expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 0 });
    expect((await pool.query('SELECT 1 FROM processed_webhooks WHERE webhook_id=$1', [webhookId])).rowCount).toBe(0);
  });

  test('conflicting payment references go to clearing without selecting either order', async () => {
    const checkout = await prepareConsultationCheckout(pool, userId, 'tenant-a', randomUUID(), true);
    const incoming = req({ code: checkout.order_code });
    expect(await paymentService.handleWebhook(pool, incoming))
      .toMatchObject({ ok: true, message: 'ambiguous_reference' });
    expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 0 });
    expect((await pool.query('SELECT kind FROM vnd_payment_journal WHERE transaction_id=$1', [webhookId])).rows)
      .toEqual([{ kind: 'bank_receipt' }]);
  });

  test('database rejects completion or payout evidence without its matching receipt and journal', async () => {
    await expect(pool.query('UPDATE payments SET amount=1 WHERE order_code=$1', [orderCode]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query("UPDATE payments SET status='completed',completed_at=NOW() WHERE order_code=$1", [orderCode]))
      .rejects.toMatchObject({ code: '23514' });
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        `INSERT INTO processed_webhooks (webhook_id,transfer_fingerprint,sepay_gateway,sepay_account)
         VALUES ($1,$2,'VIETCOMBANK','12345')`, [webhookId, 'a'.repeat(64)]
      );
      await db.query(
        `INSERT INTO sepay_transfer_receipts (transaction_id,received_vnd,banked_at,state,scope)
         VALUES ($1,10000,NOW(),'ambiguous_reference','unknown')`, [webhookId]
      );
      await expect(db.query('COMMIT')).rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
    expect(await paymentService.handleWebhook(pool, req())).toMatchObject({ ok: true, message: 'completed' });
    await expect(pool.query('DELETE FROM users WHERE id=$1', [userId])).rejects.toMatchObject({ code: '23514' });
  });

  test('credits an in-window bank transfer after QR expiration and preserves other money for reconciliation', async () => {
    orderCode = randomUUID().replace(/-/g, '');
    const { rows: [window] } = await pool.query(
      `INSERT INTO payments (user_id,order_code,amount,qr_url,created_at,expires_at)
       VALUES ($1,$2,10000,'https://qr.sepay.vn/img?acc=12345&bank=VCB',NOW()-INTERVAL '1 hour',NOW()-INTERVAL '55 minutes')
       RETURNING created_at, expires_at`, [userId, orderCode]
    );
    const bankedAt = new Date(window.created_at.getTime() + 60_000).toISOString();
    const late = req({ transactionDate: new Date(window.expires_at.getTime() + 1).toISOString() });
    const wrong = req({ id: nextSePayId(), transactionDate: bankedAt, transferAmount: 9999 });
    const exact = req({ id: nextSePayId(), transactionDate: bankedAt });
    expect(await paymentService.handleWebhook(pool, late)).toMatchObject({ ok: true, message: 'outside_payment_window' });
    expect(await paymentService.handleWebhook(pool, wrong)).toMatchObject({ ok: true, message: 'amount_mismatch' });
    expect(await paymentService.handleWebhook(pool, exact)).toMatchObject({ ok: true, message: 'completed' });
    expect(await paymentService.handleWebhook(pool, exact)).toMatchObject({ ok: true, message: 'duplicate_ignored' });
    expect(await paymentService.handleWebhook(pool, { ...exact, body: { ...exact.body, transferAmount: 9999 } }))
      .toMatchObject({ ok: false, statusCode: 409 });
    expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 10000 });
    await expect(pool.query('UPDATE users SET wallet_balance=1 WHERE id=$1', [userId]))
      .rejects.toMatchObject({ code: '23514' });
    const { rows } = await pool.query(
      `SELECT kind, COALESCE(SUM(amount_vnd),0)::text AS amount FROM vnd_payment_journal
       WHERE transaction_id = ANY($1) GROUP BY kind ORDER BY kind`,
      [[late.body.id, wrong.body.id, exact.body.id]]
    );
    expect(rows).toEqual([{ kind: 'bank_receipt', amount: '29999' }, { kind: 'wallet_credit', amount: '10000' }]);
    const reportClient = await pool.connect();
    try {
      const reported = [exact, wrong, { body: { ...exact.body, id: nextSePayId() } }];
      const transactions = reported.map(({ body }) => ({
        id: body.id, amount_in: `${body.transferAmount}.00`, transaction_content: body.content,
        account_number: body.accountNumber, bank_brand_name: body.gateway, transaction_date: body.transactionDate,
      }));
      expect(await reconcileSePay(reportClient, { transactions })).toEqual({
        statementTransfers: 3, matching: 1, pendingConsultations: 0, mismatched_wallets: 0,
        differences: [
          { transactionId: wrong.body.id, bankVnd: '9999', receiptVnd: '9999', journalVnd: '9999', state: 'amount_mismatch' },
          { transactionId: reported[2].body.id, bankVnd: '10000', receiptVnd: null, journalVnd: null, state: 'receipt_missing' },
        ],
      });
    } finally {
      reportClient.release();
    }
    await expect(pool.query('UPDATE vnd_payment_journal SET amount_vnd=1 WHERE transaction_id=$1', [exact.body.id]))
      .rejects.toThrow('append-only');
  });

  test.each([false, true])('dispatches one paid consultation and one payment notice (manual check: %s)', async (checkPayment) => {
    const previous = process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED;
    const previousEncryption = process.env.HEALTH_FIELD_ENCRYPTION_ENABLED;
    const previousDirectory = process.env.HEALTH_FIELD_KEY_DIRECTORY;
    const keyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'asinu-paid-consultation-test-'));
    process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED = 'true';
    process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'true';
    process.env.HEALTH_FIELD_KEY_DIRECTORY = keyDirectory;
    try {
      const taskId = randomUUID();
      const input = {
        task_id: taskId, tenant_id: 'tenant-a', service_code: 'consult', source_channel: 'app',
        specialty: 'general', service_flow: 'clinical', consent_version: 'v2', summary: 'Tôi bị đau đầu',
        clinical_intake: { screening_answers: [
          ['red_flags', 'none'], ['associated', 'none'], ['onset', 'today'], ['progression', 'stable'], ['impact', 'mild'],
        ].map(([step, value]) => ({ step, values: [value], text: '' })) },
      };
      const pending = await requestDoctorTask(pool, userId, input);
      expect(pending).toMatchObject({ kind: 'PAYMENT_REQUIRED', payment: { paid: false } });
      const app = express();
      app.locals.authPool = pool;
      app.use('/api/doctor', doctorTaskRoutes(pool));
      const auth = (id) => `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '5m' })}`;
      const statusUrl = `/api/doctor/tasks/${taskId}/payment`;
      const readStatus = (id = userId, tenantId = input.tenant_id) => supertest(app)
        .get(statusUrl).query({ tenant_id: tenantId }).set('Authorization', auth(id));
      await supertest(app).get(statusUrl).query({ tenant_id: input.tenant_id }).expect(401);
      await readStatus().expect('Cache-Control', 'no-store').expect(200, { ok: true, data: { confirmed: false } });
      const { rows: [otherUser] } = await pool.query('INSERT INTO users (email) VALUES ($1) RETURNING id', [
        `security-${randomUUID()}@example.test`,
      ]);
      await readStatus(otherUser.id).expect(404);
      await readStatus(userId, 'tenant-b').expect(404);
      const { rows: [draft] } = await pool.query('SELECT sealed_request FROM doctor_paid_checkout_drafts WHERE user_id=$1', [userId]);
      expect(draft.sealed_request).toMatch(/^asinu:enc:v1:/);
      await expect(requestDoctorTask(pool, userId, { ...input, summary: 'Tôi bị đau bụng' }))
        .rejects.toMatchObject({ statusCode: 409 });
      const notificationType = 'doctor_consultation_payment_confirmed';
      expect((await pool.query('SELECT id FROM notifications WHERE user_id=$1 AND type=$2', [userId, notificationType])).rowCount)
        .toBe(0);
      const callback = req({ transferAmount: 100000, content: pending.payment.order_code });
      expect(await paymentService.handleWebhook(pool, callback)).toMatchObject({ ok: true, message: 'matched' });
      await readStatus().expect(200, { ok: true, data: { confirmed: false } });
      const dispatches = [flushPaidConsultationDrafts(pool), flushPaidConsultationDrafts(pool)];
      if (checkPayment) dispatches.push(requestDoctorTask(pool, userId, input));
      await Promise.all(dispatches);
      await readStatus().expect(200, { ok: true, data: { confirmed: true } });
      const eventId = `doctor.task.requested:${taskId}`;
      expect((await pool.query('SELECT 1 FROM doctor_task_outbox WHERE event_id=$1', [eventId])).rowCount).toBe(1);
      expect((await pool.query('SELECT sealed_request FROM doctor_paid_checkout_drafts WHERE user_id=$1', [userId])).rows[0].sealed_request).toBeNull();
      expect(await requestDoctorTask(pool, userId, input)).toMatchObject({ kind: 'CREATED' });
      expect((await pool.query(
        `SELECT n.title, n.data, o.notification_id IS NOT NULL AS push_queued
           FROM notifications n LEFT JOIN notification_push_outbox o ON o.notification_id=n.id
          WHERE n.user_id=$1 AND n.type=$2`, [userId, notificationType]
      )).rows).toEqual([{
        title: 'Thanh toán ca tư vấn thành công',
        data: { type: notificationType, task_id: taskId, tenant_id: input.tenant_id },
        push_queued: true,
      }]);
      expect(await deleteAccount(pool, userId)).toMatchObject({ ok: true });
      expect((await pool.query(
        `SELECT p.user_id, p.payer_id, r.state FROM payments p JOIN doctor_consultation_payment_receipts r ON r.payment_id=p.id
         WHERE r.transaction_id=$1`, [callback.body.id]
      )).rows).toEqual([{ user_id: null, payer_id: userId, state: 'matched' }]);
    } finally {
      if (previous === undefined) delete process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED;
      else process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED = previous;
      if (previousEncryption === undefined) delete process.env.HEALTH_FIELD_ENCRYPTION_ENABLED;
      else process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = previousEncryption;
      if (previousDirectory === undefined) delete process.env.HEALTH_FIELD_KEY_DIRECTORY;
      else process.env.HEALTH_FIELD_KEY_DIRECTORY = previousDirectory;
      fs.rmSync(keyDirectory, { recursive: true, force: true });
    }
  });

  test('mobile check-in asks for payment when offline, then dispatches the original snapshot only after a matched transfer', async () => {
    const previous = process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED;
    const previousEncryption = process.env.HEALTH_FIELD_ENCRYPTION_ENABLED;
    const previousDirectory = process.env.HEALTH_FIELD_KEY_DIRECTORY;
    const keyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'asinu-paid-checkin-test-'));
    process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED = 'true';
    process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'true';
    process.env.HEALTH_FIELD_KEY_DIRECTORY = keyDirectory;
    let doctorAvailable = false;
    const doctor = jest.spyOn(global, 'fetch').mockImplementation(async (requestUrl) => {
      if (String(requestUrl).endsWith('/consultation-routing'))
        return new Response(JSON.stringify({ ok: true, data: { tenant_id: 'tenant-a', doctor_available: doctorAvailable } }));
      throw new Error('Unexpected outgoing request');
    });
    try {
      const phase = randomUUID();
      const { rows: [{ id: checkinId }] } = await pool.query(
        `INSERT INTO health_checkins(user_id, session_date, initial_status, current_status, flow_state,
           triage_summary, triage_state, triage_severity, triage_completed_at)
         VALUES($1,CURRENT_DATE,'tired','tired','follow_up','Fixture conclusion',$2,'high',NOW()) RETURNING id`,
        [userId, JSON.stringify({ phase_id: phase, completed: { finalized: true, result: {} } })]
      );
      const input = {
        task_id: randomUUID(), tenant_id: 'tenant-a', specialty: 'general', service_flow: 'clinical',
        source_channel: 'asinu-mobile', service_code: 'doctor-consultation', auto_assign: true, consent_version: 'v2',
        checkin: { checkin_id: Number(checkinId), phase_id: phase, share_health_record: true },
      };
      const app = express();
      app.use(express.json());
      app.locals.authPool = pool;
      app.use('/api/doctor', doctorTaskRoutes(pool));
      app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ code: error.code, error: error.message }));
      const auth = `Bearer ${jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '5m' })}`;
      const submit = (request) => supertest(app).post('/api/doctor/tasks').set('Authorization', auth).send(request);
      await submit(input).expect(202, { ok: true, data: { prepay_offer: { amount: 100000 }, tenant_id: 'tenant-a' } });
      const confirmed = { ...input, allow_prepay_without_doctor: true };
      const { body: { data: { payment } } } = await submit(confirmed).expect(202);
      expect(payment).toMatchObject({ amount: 100000, qr_url: expect.stringContaining('https://qr.sepay.vn/img?') });
      const eventId = `doctor.task.requested:${input.task_id}`;
      const outbox = () => pool.query('SELECT checkin_attachment FROM doctor_task_outbox WHERE event_id=$1', [eventId]);
      expect((await outbox()).rowCount).toBe(0);
      await pool.query("UPDATE health_checkins SET triage_state='{}' WHERE id=$1", [checkinId]);
      await submit(confirmed).expect(202, { ok: true, data: { payment, tenant_id: 'tenant-a' } });
      const callback = req({ transferAmount: 100000, content: payment.order_code });
      expect(await paymentService.handleWebhook(pool, callback)).toMatchObject({ ok: true, message: 'matched' });
      await flushPaidConsultationDrafts(pool);
      expect((await outbox()).rowCount).toBe(0);
      doctorAvailable = true;
      await pool.query(`UPDATE doctor_paid_checkout_drafts SET next_attempt_at=NOW()
        WHERE payment_id=(SELECT id FROM payments WHERE order_code=$1)`, [payment.order_code]);
      await flushPaidConsultationDrafts(pool);
      const { rows: [event] } = await outbox();
      expect(event.checkin_attachment).toMatch(/^asinu:enc:v1:/);
      const { openAttachment } = require('../src/services/integrations/doctor-checkin-attachment.service');
      expect(openAttachment(userId, event.checkin_attachment)).toMatchObject({ phase_id: phase, severity: 'high' });
      expect(await readConsultationPayment(pool, userId, 'tenant-a', input.task_id)).toEqual({ confirmed: true });
      await flushPaidConsultationDrafts(pool);
      expect((await outbox()).rowCount).toBe(1);
    } finally {
      doctor.mockRestore();
      if (previous === undefined) delete process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED;
      else process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED = previous;
      if (previousEncryption === undefined) delete process.env.HEALTH_FIELD_ENCRYPTION_ENABLED;
      else process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = previousEncryption;
      if (previousDirectory === undefined) delete process.env.HEALTH_FIELD_KEY_DIRECTORY;
      else process.env.HEALTH_FIELD_KEY_DIRECTORY = previousDirectory;
      fs.rmSync(keyDirectory, { recursive: true, force: true });
    }
  });

  test.each(['tenant-a', 'tenant-b'])('projects the matched receipt once for the clinic that accepts the case (%s)', async (tenantId) => {
    const checkoutTenant = 'tenant-a';
    const scope = { taskId: randomUUID(), tenantId };
    const checkout = await prepareConsultationCheckout(pool, userId, checkoutTenant, scope.taskId, true);
    const lifecycle = (status) => pool.query(
      `INSERT INTO doctor_task_lifecycle_events
         (event_id, tenant_id, task_id, app_user_id, event_type, status, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
      [randomUUID(), scope.tenantId, scope.taskId, userId, `service.${status}`, status]
    );
    const transfer = req({ content: checkout.order_code, transferAmount: 100000 });
    expect(await paymentService.handleWebhook(pool, transfer)).toMatchObject({ ok: true, message: 'matched' });
    if (tenantId !== checkoutTenant) {
      await pool.query(
        `INSERT INTO doctor_paid_checkout_drafts
           (payment_id, user_id, request_fingerprint, dispatched_at, dispatched_tenant_id, wait_for_available_doctor)
         VALUES ($1,$2,'test',NOW(),$3,TRUE)`,
        [checkout.paymentId, userId, tenantId]
      );
      expect(await readConsultationPayment(pool, userId, checkoutTenant, scope.taskId)).toEqual({
        confirmed: true, tenant_id: tenantId,
      });
    }
    expect((await enqueueVerifiedConsultationReceipts(pool, scope)).rowCount).toBe(0);
    await lifecycle('accepted');
    if (tenantId !== checkoutTenant) {
      expect((await enqueueVerifiedConsultationReceipts(pool, { ...scope, tenantId: checkoutTenant })).rowCount).toBe(0);
    }
    const results = await Promise.all([enqueueVerifiedConsultationReceipts(pool, scope), enqueueVerifiedConsultationReceipts(pool)]);
    const { rows } = await pool.query(
      `SELECT payload FROM doctor_task_outbox
        WHERE payload->>'event_type'='doctor.consultation.payment_verified' AND payload->>'task_id'=$1`, [scope.taskId]
    );
    expect(results.some(({ rowCount }) => rowCount > 0)).toBe(true);
    expect(rows).toEqual([{ payload: {
      event_type: 'doctor.consultation.payment_verified',
      tenant_id: scope.tenantId,
      task_id: scope.taskId,
      receipt_id: transfer.body.id,
      received_vnd: '100000',
    } }]);
    await lifecycle('completed');
    expect((await enqueueVerifiedConsultationReceipts(pool, scope)).rowCount).toBe(0);
  });

  test('retries an expired paid consultation with the saved intake and the original receipt', async () => {
    const taskId = randomUUID();
    const tenantId = 'tenant-a';
    const input = {
      task_id: taskId, tenant_id: tenantId, service_code: 'doctor-consultation', source_channel: 'asinu-mobile',
      specialty: 'general', service_flow: 'clinical', consent_version: 'v2', priority: 'normal',
      summary: 'Mô tả kiểm thử đã lưu',
      clinical_intake: {
        symptom_onset: 'today', progression: 'stable', severity: 'mild', emergency_confirmation: true,
      },
    };
    await pool.query("UPDATE users SET consent_accepted_at=NOW(), consent_version='v2' WHERE id=$1", [userId]);
    await enqueueDoctorTask(pool, { user: { id: userId }, input });
    const checkout = await prepareConsultationCheckout(pool, userId, tenantId, taskId, true);
    expect(await paymentService.handleWebhook(pool, req({ content: checkout.order_code, transferAmount: 100000 })))
      .toMatchObject({ ok: true, message: 'matched' });
    const expire = (expiredTaskId) => pool.query(
      `INSERT INTO doctor_task_lifecycle_events
         (event_id, tenant_id, task_id, app_user_id, event_type, status, occurred_at)
       VALUES ($1,$2,$3,$4,'service.expired','expired',NOW())`,
      [randomUUID(), tenantId, expiredTaskId, userId]
    );
    await expire(taskId);
    const unrelatedTaskId = randomUUID();
    await enqueueDoctorTask(pool, { user: { id: userId }, input: { ...input, task_id: unrelatedTaskId } });
    await expire(unrelatedTaskId);
    const historyTask = async (id) => (await listPatientTasks(pool, userId, tenantId)).tasks.find((task) => task.task_id === id);
    let doctorAvailable = false;
    let statusAvailable = true;
    const routing = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/status')) {
        if (!statusAvailable) throw new Error('Unavailable test status endpoint');
        return new Response(JSON.stringify({ ok: true, data: { status: 'expired' } }));
      }
      expect(pathname).toMatch(/\/consultation-routing$/);
      return new Response(JSON.stringify({ ok: true, data: { tenant_id: tenantId, doctor_available: doctorAvailable } }));
    });
    try {
      expect(await listPatientConversation(pool, tenantId, taskId, userId)).not.toHaveProperty('paid_retry');
      expect(await historyTask(taskId)).not.toHaveProperty('paid_retry');
      const [first, repeat] = await Promise.all([
        retryPaidConsultation(pool, userId, tenantId, taskId),
        retryPaidConsultation(pool, userId, tenantId, taskId),
      ]);
      expect(first).toMatchObject({ kind: 'RETRIED', data: { waiting_for_doctor: true } });
      expect(repeat).toEqual(first);
      const retryId = first.data.task_id;
      expect(retryId).not.toBe(taskId);
      const waitingThread = await listPatientConversation(pool, tenantId, taskId, userId);
      expect(waitingThread).toMatchObject({ task_id: taskId, paid_retry_waiting: true });
      expect(waitingThread).not.toHaveProperty('paid_retry');
      expect(await historyTask(taskId)).toMatchObject({ status: 'expired', paid_retry_waiting: true });
      expect(await retryPaidConsultation(pool, userId + 1, tenantId, taskId)).toEqual({ kind: 'DOCTOR_TASK_NOT_FOUND' });
      const eventId = `doctor.task.requested:${retryId}`;
      expect((await pool.query('SELECT 1 FROM doctor_task_outbox WHERE event_id=$1', [eventId])).rowCount).toBe(0);
      doctorAvailable = true;
      await pool.query(
        'UPDATE doctor_paid_consultation_reuses SET retry_next_attempt_at=NOW() WHERE task_id=$1', [retryId]
      );
      await flushPaidConsultationDrafts(pool);
      const retryLink = { task_id: retryId, tenant_id: tenantId };
      const sourceThread = await listPatientConversation(pool, tenantId, taskId, userId);
      expect(sourceThread).toMatchObject({ task_id: taskId, task_status: { status: 'expired' }, paid_retry: retryLink });
      expect(sourceThread).not.toHaveProperty('paid_retry_waiting');
      expect(await historyTask(taskId)).toMatchObject({ status: 'expired', paid_retry: retryLink });
      expect(await historyTask(unrelatedTaskId)).not.toHaveProperty('paid_retry');
      await expect(listPatientConversation(pool, tenantId, taskId, userId + 1))
        .rejects.toMatchObject({ code: 'DOCTOR_TASK_NOT_FOUND' });
      expect(await retryPaidConsultation(pool, userId, tenantId, taskId)).toMatchObject({
        kind: 'RETRIED', data: { task_id: retryId, tenant_id: tenantId, waiting_for_doctor: false, event_id: eventId },
      });
      const { rows: [routed] } = await pool.query(
        "SELECT payload->'payload' AS intake FROM doctor_task_outbox WHERE event_id=$1", [eventId]
      );
      expect(routed.intake).toMatchObject({ summary: input.summary, clinical_intake: input.clinical_intake });
      expect((await pool.query(
        'SELECT id FROM payments WHERE user_id=$1 AND consultation_task_id IS NOT NULL', [userId]
      )).rows).toEqual([{ id: checkout.paymentId }]);
      expect((await pool.query(
        "SELECT data->>'task_id' AS task_id FROM notifications WHERE user_id=$1 AND type='doctor_consultation_retry_ready'", [userId]
      )).rows).toEqual([{ task_id: retryId }]);

      // A replacement created by reusing a receipt through the intake form has no explicit retry source.
      await pool.query(`UPDATE doctor_paid_consultation_reuses
        SET retry_source_task_id=NULL, retry_source_tenant_id=NULL WHERE task_id=$1`, [retryId]);
      statusAvailable = false;
      expect(await listPatientConversation(pool, tenantId, taskId, userId)).toMatchObject({
        task_id: taskId, task_status: null, paid_retry: retryLink,
      });
      expect(await historyTask(taskId)).toMatchObject({ status: 'expired', paid_retry: retryLink });
      expect(await retryPaidConsultation(pool, userId, tenantId, taskId)).toMatchObject({
        kind: 'RETRIED', data: { ...retryLink, waiting_for_doctor: false, event_id: eventId },
      });
    } finally {
      routing.mockRestore();
    }
  });

  test('account closure preserves an outstanding wallet liability', async () => {
    expect(await paymentService.handleWebhook(pool, req())).toMatchObject({ ok: true, message: 'completed' });
    await expect(deleteAccount(pool, userId)).resolves.toMatchObject({ ok: false, code: 'WALLET_BALANCE_OUTSTANDING' });
    expect(await paymentService.getBalance(pool, userId)).toEqual({ balance: 10000 });
  });

  test('credit failure rolls back the payment and webhook marker, so a retry credits exactly once', async () => {
    const incoming = req();
    const failedPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const db = await pool.connect();
        return {
          release: () => db.release(),
          query: (sql, args) => {
            if (sql.startsWith("UPDATE payments SET status = 'completed'"))
              throw new Error('injected failure after credit');
            return db.query(sql, args);
          },
        };
      },
    };
    await expect(paymentService.handleWebhook(failedPool, incoming)).rejects.toThrow(
      'injected failure'
    );
    expect(
      (await pool.query('SELECT wallet_balance FROM users WHERE id=$1', [userId])).rows[0]
        .wallet_balance
    ).toBe('0.00');
    expect(
      (await pool.query('SELECT status FROM payments WHERE order_code=$1', [orderCode])).rows[0]
        .status
    ).toBe('pending');
    expect(
      (await pool.query('SELECT 1 FROM processed_webhooks WHERE webhook_id=$1', [webhookId]))
        .rowCount
    ).toBe(0);
    expect((await pool.query('SELECT 1 FROM vnd_payment_journal WHERE transaction_id=$1', [webhookId])).rowCount).toBe(0);
    expect(sendAndSave).not.toHaveBeenCalled();
    expect(await paymentService.handleWebhook(pool, incoming)).toMatchObject({
      ok: true,
      message: 'completed',
    });
    expect(await paymentService.handleWebhook(pool, incoming)).toMatchObject({
      ok: true,
      message: 'duplicate_ignored',
    });
    expect(
      (await pool.query('SELECT wallet_balance FROM users WHERE id=$1', [userId])).rows[0]
        .wallet_balance
    ).toBe('10000.00');
    expect(sendAndSave).toHaveBeenCalledTimes(1);
  });

  test('concurrent retries with different webhook IDs cannot credit the same order twice', async () => {
    const results = await Promise.all([
      paymentService.handleWebhook(pool, req()),
      paymentService.handleWebhook(pool, req({ id: nextSePayId() })),
    ]);
    expect(results.map(({ message }) => message).sort()).toEqual(['completed', 'extra_transfer']);
    expect(
      (await pool.query('SELECT wallet_balance FROM users WHERE id=$1', [userId])).rows[0]
        .wallet_balance
    ).toBe('10000.00');
    expect(sendAndSave).toHaveBeenCalledTimes(1);
  });

  test('a forged owner in transfer content cannot credit another account', async () => {
    const otherId = (await pool.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    const result = await paymentService.handleWebhook(
      pool,
      req({ content: `asinupay${otherId}order${orderCode}` })
    );
    expect(result).toMatchObject({ ok: true, message: 'payment_not_found' });
    expect(
      (
        await pool.query('SELECT wallet_balance FROM users WHERE id=ANY($1)', [[userId, otherId]])
      ).rows.every((row) => Number(row.wallet_balance) === 0)
    ).toBe(true);
    expect(
      (await pool.query('SELECT status FROM payments WHERE order_code=$1', [orderCode])).rows[0]
        .status
    ).toBe('pending');
  });

  test.each([{ transferType: 'out' }, { transferAmount: -10000 }, { transferAmount: 'NaN' }])(
    'invalid incoming transfer is not credited: %j',
    async (overrides) => {
      await paymentService.handleWebhook(pool, req(overrides));
      expect(
        (await pool.query('SELECT wallet_balance FROM users WHERE id=$1', [userId])).rows[0]
          .wallet_balance
      ).toBe('0.00');
    }
  );

  test('a missing idempotency table fails closed and leaves the order pending', async () => {
    const failedPool = {
      connect: async () => {
        const db = await pool.connect();
        return {
          release: () => db.release(),
          query: (sql, args) => {
            if (sql.includes('INSERT INTO processed_webhooks'))
              throw Object.assign(new Error('missing table'), { code: '42P01' });
            return db.query(sql, args);
          },
        };
      },
    };
    await expect(paymentService.handleWebhook(failedPool, req())).rejects.toMatchObject({
      code: '42P01',
    });
    expect(
      (await pool.query('SELECT status FROM payments WHERE order_code=$1', [orderCode])).rows[0]
        .status
    ).toBe('pending');
  });

  test('legacy subscription transfers verify the amount and share webhook transaction boundaries', async () => {
    await pool.query(
      "INSERT INTO subscriptions (user_id, order_code, amount, qr_url) VALUES ($1,$2,149000,'https://qr.sepay.vn/img?acc=12345&bank=VCB')",
      [userId, orderCode]
    );
    const content = `asinusub${userId}order${orderCode}`;
    const incorrect = req({ content, transferAmount: 1000 });
    expect(await paymentService.handleWebhook(pool, incorrect)).toMatchObject({ ok: true, message: 'amount_mismatch' });
    expect(await paymentService.handleWebhook(pool, { ...incorrect, body: { ...incorrect.body, transferAmount: 149000 } }))
      .toMatchObject({ ok: false, statusCode: 409 });
    const correct = req({ id: nextSePayId(), content, transferAmount: 149000 });
    expect(await paymentService.handleWebhook(pool, correct)).toMatchObject({ ok: true, message: 'subscription_activated' });
    expect((await pool.query('SELECT kind FROM vnd_payment_journal WHERE transaction_id=$1 ORDER BY kind', [correct.body.id])).rows)
      .toEqual([{ kind: 'bank_receipt' }, { kind: 'subscription_advance' }]);
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('antam_2');
  });

  async function seedPurchase(overrides = {}) {
    const purchase = {
      platform: 'apple',
      transactionId: randomUUID(),
      originalTransactionId: randomUUID(),
      productId: 'asinu.premium.yearly',
      planCode: 'antam_2',
      billingPeriod: 'yearly',
      expiresAt: future(),
      ...overrides,
    };
    await pool.query(
      'INSERT INTO iap_receipts (user_id, platform, product_id, transaction_id, original_transaction_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [
        userId,
        purchase.platform,
        purchase.productId,
        purchase.transactionId,
        purchase.originalTransactionId,
        purchase.expiresAt,
      ]
    );
    return purchase;
  }

  test('a refunded transaction cannot restore access, but a new purchase in the chain can', async () => {
    const purchase = await seedPurchase();
    expect((await subscriptionService.activateFromIap(pool, userId, purchase)).ok).toBe(true);
    await subscriptionService.applyIapWebhookEvent(pool, { ...purchase, action: 'refund' });
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('free');
    expect(await subscriptionService.activateFromIap(pool, userId, purchase)).toMatchObject({
      ok: false,
      code: 'IAP_PURCHASE_REVOKED',
    });
    const newPurchase = await seedPurchase({
      originalTransactionId: purchase.originalTransactionId,
    });
    expect((await subscriptionService.activateFromIap(pool, userId, newPurchase)).ok).toBe(true);
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('antam_2');
  });

  describe('An Tam lifecycle', () => {
    afterEach(async () => {
      // The expiry test uses the real inbox and outbox. Leave no due push jobs
      // for the next suite using this database.
      await pool.query(
        "DELETE FROM notifications WHERE user_id=$1 AND type='subscription_expired'", [userId]
      );
    });

    test.each([
      ['antam_2', 'asinu.premium.yearly', 2],
      ['antam_4', 'asinu.antam4.yearly', 4],
      ['antam_8', 'asinu.antam8.yearly', 8],
    ])('%s activates its allowance once, expires, then enables benefits after a new purchase', async (planCode, productId, credits) => {
      const purchase = await seedPurchase({ planCode, productId });
      expect(await subscriptionService.activateFromIap(pool, userId, purchase))
        .toMatchObject({ ok: true, consultationCreditsGranted: credits });
      expect(await subscriptionService.activateFromIap(pool, userId, purchase))
        .toMatchObject({ ok: true, consultationCreditsGranted: 0 });
      expect(await entitlement.getEntitlement(pool, userId)).toMatchObject({
        planCode, consultationCredits: credits, consultationCreditsAvailable: 1,
        callCenterEnabled: true, automaticEarlySignals: true,
      });
      await pool.query(
        "UPDATE subscription_households SET current_period_end=NOW()-INTERVAL '1 minute' WHERE owner_user_id=$1",
        [userId]
      );
      expect(await entitlement.getEntitlement(pool, userId)).toMatchObject({
        planCode: 'free', expiredPlanCode: planCode, consultationCredits: 0, consultationCreditsAvailable: 0,
        callCenterEnabled: false, automaticEarlySignals: false,
      });
      const [monthlyId] = productId.split('.yearly');
      const repurchase = await seedPurchase({
        planCode, productId: `${monthlyId}.monthly`, billingPeriod: 'monthly',
        expiresAt: new Date(Date.now() + 86_400_000 * 2).toISOString(),
      });
      expect(await subscriptionService.activateFromIap(pool, userId, repurchase))
        .toMatchObject({ ok: true, consultationCreditsGranted: 0 });
      expect(await entitlement.getEntitlement(pool, userId)).toMatchObject({
        planCode, billingPeriod: 'monthly', expiredPlanCode: null, consultationCredits: 0,
        consultationCreditsAvailable: 0, callCenterEnabled: true, automaticEarlySignals: true,
      });
      await subscriptionService.activateFromIap(pool, userId, purchase);
      expect(await entitlement.getEntitlement(pool, userId)).toMatchObject({ planCode, billingPeriod: 'monthly' });
    });
  });

  test('revocations are durable even when the webhook arrives before any receipt', async () => {
    const purchase = {
      platform: 'apple',
      transactionId: randomUUID(),
      originalTransactionId: randomUUID(),
      productId: 'asinu.premium.yearly',
    };
    await subscriptionService.applyIapWebhookEvent(pool, { ...purchase, action: 'revoke' });
    await expect(assertNotRevoked(pool, purchase)).rejects.toMatchObject({
      code: 'IAP_PURCHASE_REVOKED',
    });
  });

  test('a refund retry invalidates stale entitlement caches for the owner and removed members', async () => {
    const purchase = await seedPurchase();
    await subscriptionService.activateFromIap(pool, userId, purchase);
    const memberId = (await pool.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
    await pool.query(
      "UPDATE subscription_household_members SET status='removed', removed_at=NOW() WHERE user_id=$1 AND status='active'",
      [memberId]
    );
    await pool.query(
      'INSERT INTO subscription_household_members (household_id, user_id, added_by) SELECT id, $2, $1 FROM subscription_households WHERE owner_user_id=$1',
      [userId, memberId]
    );
    cacheDel.mockRejectedValueOnce(new Error('cache unavailable'));
    await expect(
      subscriptionService.applyIapWebhookEvent(pool, { ...purchase, action: 'refund' })
    ).rejects.toThrow('cache unavailable');
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('free');
    cacheDel.mockClear();
    expect(
      (await subscriptionService.applyIapWebhookEvent(pool, { ...purchase, action: 'refund' })).ok
    ).toBe(true);
    expect(cacheDel).toHaveBeenCalledWith(`subscription:${userId}`);
    expect(cacheDel).toHaveBeenCalledWith(`subscription:${memberId}`);
  });

  test('refund racing restoration leaves the refunded account free', async () => {
    const purchase = await seedPurchase();
    await subscriptionService.activateFromIap(pool, userId, purchase);
    await Promise.all([
      subscriptionService.applyIapWebhookEvent(pool, { ...purchase, action: 'refund' }),
      subscriptionService.activateFromIap(pool, userId, purchase),
    ]);
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('free');
  });

  test('an old refund does not revoke a newer upgrade', async () => {
    const old = await seedPurchase();
    const upgrade = await seedPurchase({
      originalTransactionId: old.originalTransactionId,
      productId: 'asinu.antam4.yearly',
      planCode: 'antam_4',
    });
    await subscriptionService.activateFromIap(pool, userId, upgrade);
    await subscriptionService.applyIapWebhookEvent(pool, { ...old, action: 'refund' });
    expect((await entitlement.getEntitlement(pool, userId)).planCode).toBe('antam_4');
  });

  test('migration backfills only the last revoked transaction and is safe to rerun', async () => {
    const purchase = await seedPurchase();
    await subscriptionService.activateFromIap(pool, userId, purchase);
    await entitlement.downgradeHouseholdToFree(pool, userId, 'refunded');
    const migration = fs.readFileSync(
      require.resolve('../db/migrations/100_iap_transaction_revocations.sql'),
      'utf8'
    );
    await pool.query(migration);
    await pool.query(migration);
    await expect(assertNotRevoked(pool, purchase)).rejects.toMatchObject({
      code: 'IAP_PURCHASE_REVOKED',
    });
  });
});
