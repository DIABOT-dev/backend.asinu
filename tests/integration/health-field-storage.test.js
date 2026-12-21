'use strict';
// Only synthetic fixtures in an explicitly selected local security test DB.
jest.mock('../../src/services/integrations/doctor-task.service', () => ({
  ...jest.requireActual('../../src/services/integrations/doctor-task.service'),
  deliverDoctorRequest: jest.fn(async () => ({ data: { request_id: 'fixture' } })),
}));
jest.mock('../../src/services/integrations/doctor-profile.service', () => ({
  ...jest.requireActual('../../src/services/integrations/doctor-profile.service'),
  verifyDoctorSignature: jest.fn(),
}));
jest.mock('../../src/services/notification/basic.notification.service', () => ({ sendAndSave: jest.fn() }));
jest.mock('../../src/services/media/private-media.service', () => ({
  ...jest.requireActual('../../src/services/media/private-media.service'),
  authenticatedAssetUrl: (publicId) => publicId ? `https://media-fixture.invalid/${publicId}` : null,
}));
jest.mock('../../src/services/integrations/doctor-chat-realtime', () => ({
  ...jest.requireActual('../../src/services/integrations/doctor-chat-realtime'),
  broadcastChatEvent: jest.fn(),
}));

const { Pool } = require('pg');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fields = require('../../src/security/health-field-encryption');
const chat = require('../../src/services/chat/chat.service');
const feedback = require('../../src/services/chat/chat-feedback.service');
const messaging = require('../../src/services/integrations/doctor-messaging.service');
const lifecycle = require('../../src/services/integrations/doctor-lifecycle.service');
const { loadDoctorClinicalContext } = require('../../src/services/integrations/doctor-context.service');
const { encryptExistingHealthFields } = require('../../scripts/encrypt-health-fields');

const url = process.env.SECURITY_TEST_DATABASE_URL;
(url ? describe : describe.skip)('encrypted storage through real PostgreSQL services', () => {
  let pool, directory, userId, taskId, previous;
  const tenant = 'clinic-demo';
  beforeAll(async () => {
    const target = new URL(url);
    if (!['localhost', '127.0.0.1', '::1'].includes(target.hostname) || !target.pathname.endsWith('_security_test')) throw Error('Local isolated security test DB required');
    pool = new Pool({ connectionString: url });
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asinu-storage-keys-'));
    fs.chmodSync(directory, 0o700);
    previous = [process.env.HEALTH_FIELD_ENCRYPTION_ENABLED, process.env.HEALTH_FIELD_KEY_DIRECTORY];
    process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'true';
    process.env.HEALTH_FIELD_KEY_DIRECTORY = directory;
    fields.assertHealthEncryptionReady();
    userId = (await pool.query('INSERT INTO users(email) VALUES ($1) RETURNING id', [crypto.randomUUID() + '@security.invalid'])).rows[0].id;
    taskId = 'security-' + crypto.randomUUID();
    await pool.query(`INSERT INTO doctor_task_outbox(event_id,idempotency_key,tenant_id,payload,status) VALUES($1,$1,$2,$3,'sent')`, [taskId, tenant, { event_type: 'doctor.task.requested', payload: { task_id: taskId, app_user_id: String(userId), summary: 'synthetic fixture' } }]);
  });
  afterAll(async () => {
    if (pool) {
      try {
        if (taskId) await pool.query("DELETE FROM doctor_task_outbox WHERE payload->'payload'->>'task_id'=$1", [taskId]);
        if (userId) {
          await pool.query('DELETE FROM chat_histories WHERE user_id=$1', [userId]);
          await pool.query('DELETE FROM users WHERE id=$1', [userId]);
        }
      } finally { await pool.end(); }
    }
    if (previous) {
      for (const [i, key] of ['HEALTH_FIELD_ENCRYPTION_ENABLED', 'HEALTH_FIELD_KEY_DIRECTORY'].entries()) {
        if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
      }
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  test('chat and notes are encrypted in SQL and readable by their owner', async () => {
    await chat.saveUserMessage(pool, userId, 'Tin nhắn thử nghiệm', new Date());
    await chat.saveAssistantReply(pool, userId, 'Phản hồi thử nghiệm', new Date());
    await feedback.saveChatNote(pool, userId, 'fixture-message', 'Ghi chú thử nghiệm');
    const raw = await pool.query('SELECT message FROM chat_histories WHERE user_id=$1', [userId]);
    expect(raw.rows.every(row => row.message.startsWith(fields.PREFIX))).toBe(true);
    expect((await chat.getChatHistory(pool, userId)).map(row => row.message)).toEqual(['Tin nhắn thử nghiệm', 'Phản hồi thử nghiệm']);
    expect((await feedback.getChatNotes(pool, userId, 1, 10)).notes[0].message_text).toBe('Ghi chú thử nghiệm');
  });
  test('Doctor messaging preserves idempotency, Unicode limits, edits and previews', async () => {
    const text = 'ế'.repeat(5000);
    const input = { tenant_id: tenant, message_type: 'reply', content: text, client_message_id: crypto.randomUUID() };
    const first = await messaging.sendPatientMessage(pool, { userId, taskId, input });
    expect(first.content).toBe(text);
    expect((await messaging.sendPatientMessage(pool, { userId, taskId, input })).duplicate).toBe(true);
    expect((await messaging.listMessages(pool, tenant, taskId, userId)).messages[0].content).toBe(text);
    expect((await messaging.listPatientTasks(pool, userId, tenant)).tasks[0].latest_message).toBe(text);
    const edited = fields.PREFIX + 'user supplied text';
    await messaging.messageAction(pool, { tenantId: tenant, taskId, userId, actorType: 'patient', actorRef: String(userId), action: 'edit', messageId: first.id, content: edited });
    expect((await messaging.listMessages(pool, tenant, taskId, userId)).messages[0].content).toBe(edited);
    const raw = (await pool.query('SELECT content FROM doctor_task_messages WHERE id=$1', [first.id])).rows[0].content;
    expect(raw).not.toBe(edited);
    expect(fields.decryptHealthField(userId, 'doctor_task_messages.content', raw)).toBe(edited);
  });
  test('consultation notifications omit private text and open the original message', async () => {
    const { sendAndSave } = require('../../src/services/notification/basic.notification.service');
    const { t } = require('../../src/i18n');
    const content = 'Nội dung tin nhắn riêng tư dùng để kiểm thử';
    const doctorName = 'Minh Anh';
    const expectedBody = t('push.doctor_lockscreen_named', 'vi', { name: doctorName });
    sendAndSave.mockClear();

    const message = await messaging.sendDoctorMessage(pool, {}, {
      tenant_id: tenant,
      task_id: taskId,
      app_user_id: String(userId),
      sender_ref: crypto.randomUUID(),
      sender_name: doctorName,
      message_type: 'consultation',
      content,
      client_message_id: crypto.randomUUID(),
    });

    expect(message.content).toBe(content);
    expect(sendAndSave).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({ id: expect.anything() }),
      'doctor_message',
      expect.any(String),
      expectedBody,
      { type: 'doctor_message', task_id: taskId, tenant_id: tenant, message_id: message.id },
      'high',
      { waitForPush: false, pushBody: expectedBody }
    );
  });
  test('consultation history filters the latest owned status and request date before limiting results', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const prefix = crypto.randomUUID();
      const older = new Date(Date.now() - 45 * 86400_000);
      const recent = new Date(Date.now() - 5 * 86400_000);
      const otherUser = (await client.query('INSERT INTO users(email) VALUES ($1) RETURNING id', [
        prefix + '@security.invalid',
      ])).rows[0].id;
      const recentId = prefix + '-recent';
      const oldId = prefix + '-old';
      const foreignId = prefix + '-foreign';
      for (const [id, owner, clinic, requestedAt] of [
        [recentId, userId, tenant, recent],
        [oldId, userId, tenant, older],
        [foreignId, otherUser, tenant, recent],
        [prefix + '-other-clinic', userId, 'other-clinic', recent],
      ]) {
        await client.query(
          'INSERT INTO doctor_task_outbox(event_id,idempotency_key,tenant_id,payload,status,created_at) VALUES($1,$1,$2,$3,\'sent\',$4)',
          [id, clinic, { event_type: 'doctor.task.requested', occurred_at: requestedAt, payload: { task_id: id, app_user_id: String(owner) } }, older]
        );
      }
      await client.query(`INSERT INTO doctor_task_outbox(event_id,idempotency_key,tenant_id,payload,status)
        SELECT id, id, $2, jsonb_build_object('event_type', 'doctor.task.requested', 'payload',
          jsonb_build_object('task_id', id, 'app_user_id', $3::text)), 'sent'
        FROM (SELECT $1::text || '-queued-' || n AS id FROM generate_series(1, 101) AS n) queued`,
        [prefix, tenant, userId]);
      await client.query(`INSERT INTO doctor_task_lifecycle_events(event_id, tenant_id, task_id, app_user_id, event_type, status, occurred_at, payload)
        VALUES ($1, $5, $2, $6, 'doctor.task.started', 'started', NOW() - INTERVAL '1 day', '{}'),
               ($2, $5, $2, $6, 'doctor.task.completed', 'completed', NOW() - INTERVAL '1 hour',
                jsonb_build_object('follow_up_until', NOW() + INTERVAL '23 hours')),
               ($3, $5, $3, $6, 'doctor.task.completed', 'completed', NOW(), '{}'),
               ($4, $5, $4, $7, 'doctor.task.completed', 'completed', NOW(), '{}'),
               ($8, $5, $2, $7, 'doctor.task.cancelled', 'cancelled', NOW(), '{}')`,
        [prefix + '-started', recentId, oldId, foreignId, tenant, userId, otherUser, prefix + '-cancelled']);

      const all = await messaging.listPatientTasks(client, userId, tenant);
      expect(all.tasks).toHaveLength(100);
      expect(all.tasks.every(({ task_id }) => task_id.startsWith(prefix + '-queued-'))).toBe(true);
      const active = await messaging.listPatientTasks(client, userId, tenant, { status: 'active', days: 7 });
      expect(active.tasks).toEqual(all.tasks);
      const completed = await messaging.listPatientTasks(client, userId, tenant, { status: 'completed', days: 7 });
      expect(completed.tasks).toEqual([expect.objectContaining({
        task_id: recentId,
        follow_up_until: expect.any(String),
      })]);
      const last90Days = await messaging.listPatientTasks(client, userId, tenant, { status: 'completed', days: 90 });
      expect(last90Days.tasks.map(({ task_id }) => task_id)).toEqual(expect.arrayContaining([recentId, oldId]));
      expect(last90Days.tasks).toHaveLength(2);
    } finally {
      try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
  });
  test('Doctor replies and reactions sync across viewers with private quote previews', async () => {
    const patientRef = String(userId);
    const doctorRef = crypto.randomUUID();
    const patientInput = (content, reference) => ({
      tenant_id: tenant,
      message_type: 'reply',
      content,
      client_message_id: crypto.randomUUID(),
      ...(reference ? { reply_to_message_id: reference } : {}),
    });
    const original = await messaging.sendPatientMessage(pool, {
      userId, taskId, input: patientInput('Nội dung thử nghiệm'),
    });
    const act = (actorType, action, reaction, messageId = original.id) => messaging.messageAction(pool, {
      tenantId: tenant, taskId, userId, actorType,
      actorRef: actorType === 'patient' ? patientRef : doctorRef,
      action, messageId, reaction,
    });
    await act('doctor', 'pin');
    const { broadcastChatEvent } = require('../../src/services/integrations/doctor-chat-realtime');
    const { deliverDoctorRequest } = require('../../src/services/integrations/doctor-task.service');
    broadcastChatEvent.mockClear();
    deliverDoctorRequest.mockClear();
    await act('patient', 'react', '👍');
    await act('patient', 'react', '👍');
    expect(broadcastChatEvent).toHaveBeenCalledTimes(1);
    expect(deliverDoctorRequest).toHaveBeenCalledTimes(1);
    expect(deliverDoctorRequest).toHaveBeenCalledWith('chat-events', expect.objectContaining({
      payload: { task_id: taskId, app_user_id: patientRef, action: 'react', message_id: original.id },
    }), expect.any(String));
    expect((await act('doctor', 'react', '👍')).reactions).toEqual([
      { emoji: '👍', count: 2, reacted_by_me: true },
    ]);
    expect((await act('patient', 'react', null)).reactions).toEqual([
      { emoji: '👍', count: 1, reacted_by_me: false },
    ]);
    const doctorInput = {
      ...patientInput('Trả lời thử nghiệm', original.id),
      task_id: taskId,
      app_user_id: patientRef,
      message_type: 'consultation',
      sender_ref: doctorRef,
    };
    const answer = await messaging.sendDoctorMessage(pool, {}, doctorInput);
    expect(answer.reply_to).toMatchObject({
      id: original.id, content: 'Nội dung thử nghiệm', kind: 'text', sender_type: 'patient',
    });
    expect(await messaging.sendDoctorMessage(pool, {}, doctorInput)).toMatchObject({
      id: answer.id, duplicate: true,
    });
    await expect(messaging.sendDoctorMessage(pool, {}, {
      ...doctorInput,
      reply_to_message_id: undefined,
    })).rejects.toMatchObject({ code: 'MESSAGE_IDEMPOTENCY_CONFLICT' });

    const otherThread = `unrelated-${crypto.randomUUID()}`;
    const foreign = (await pool.query(
      `INSERT INTO doctor_task_messages(tenant_id,task_id,user_id,sender_type,content,client_message_id)
       VALUES ($1,$2,$3,'patient','Another fixture',$4) RETURNING id`,
      [tenant, otherThread, userId, crypto.randomUUID()]
    )).rows[0];
    await expect(messaging.sendPatientMessage(pool, {
      userId, taskId, input: patientInput('Invalid quote', foreign.id),
    })).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    await expect(act('doctor', 'react', '❤️', foreign.id)).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    const getAnswer = async (viewerType, viewerRef) => {
      const thread = await messaging.listMessages(pool, tenant, taskId, userId, viewerType, viewerRef);
      return { thread, answer: thread.messages.find((message) => message.id === answer.id) };
    };
    await act('doctor', 'pin', undefined, answer.id);
    expect((await getAnswer('patient', patientRef)).thread.pinned_message.id).toBe(answer.id);
    await act('doctor', 'pin');
    expect((await getAnswer('patient', patientRef)).thread.pinned_message.id).toBe(original.id);
    await act('doctor', 'unpin', undefined, answer.id);
    await act('patient', 'delete_for_me');
    const hidden = await getAnswer('patient', patientRef);
    expect(hidden.answer.reply_to).toBeNull();
    expect(hidden.thread.pinned_message).toBeNull();
    expect((await getAnswer('doctor', doctorRef)).answer.reply_to.content).toBe('Nội dung thử nghiệm');
    await expect(act('patient', 'react', '😊')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await act('patient', 'unsend')).toMatchObject({ id: original.id, is_deleted: true, content: null });
    expect((await getAnswer('doctor', doctorRef)).answer.reply_to).toBeNull();
  });
  test('batch unsend is atomic, scoped to the sender and emits one event after commit', async () => {
    const { broadcastChatEvent } = require('../../src/services/integrations/doctor-chat-realtime');
    const { deliverDoctorRequest } = require('../../src/services/integrations/doctor-task.service');
    const { createDoctorMessageAction } = require('../../src/controllers/doctor-task.controller');
    const { doctorMessageActionRequest } = require('../../src/services/integrations/doctor-profile-request.service');
    const doctor = crypto.randomUUID();
    const add = async (sender = 'patient', ref = String(userId), thread = taskId, age = 0) => {
      const id = crypto.randomUUID();
      await pool.query(
        `INSERT INTO doctor_task_messages(id,tenant_id,task_id,user_id,sender_type,sender_ref,content,client_message_id,created_at,pinned_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$1,NOW()-$8 * interval '1 minute',NOW())`,
        [id, tenant, thread, userId, sender, ref, fields.encryptHealthField(userId, 'doctor_task_messages.content', 'fixture-' + id), age]
      );
      return id;
    };
    const patientUnsend = (message_ids) => createDoctorMessageAction(pool, {
      params: { taskId }, user: { id: userId }, body: { tenant_id: tenant, action: 'unsend', message_ids },
    }, { json: data => data });
    const doctorUnsend = (message_ids) => doctorMessageActionRequest(pool, { body: {
      task_id: taskId, app_user_id: String(userId), tenant_id: tenant, actor_ref: doctor, action: 'unsend', message_ids,
    } });
    const patientIds = [await add(), await add()];
    const doctorIds = [await add('doctor', doctor), await add('doctor', doctor)];
    const expired = await add('patient', String(userId), taskId, 16);
    const foreign = await add('patient', String(userId), 'other-' + taskId);
    const otherDoctor = await add('doctor', crypto.randomUUID());
    broadcastChatEvent.mockClear();
    deliverDoctorRequest.mockClear();
    await expect(patientUnsend([...patientIds, foreign])).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    await expect(patientUnsend([...patientIds, expired])).rejects.toMatchObject({ code: 'MESSAGE_ACTION_EXPIRED' });
    await expect(patientUnsend([...patientIds, doctorIds[0]])).rejects.toMatchObject({ code: 'MESSAGE_NOT_OWNED' });
    await expect(doctorUnsend([...doctorIds, otherDoctor])).rejects.toMatchObject({ code: 'MESSAGE_NOT_OWNED' });
    const closedEvent = crypto.randomUUID();
    await pool.query(
      `INSERT INTO doctor_task_lifecycle_events(event_id, tenant_id, task_id, app_user_id, event_type, status, occurred_at, payload)
       VALUES ($1, $2, $3, $4, 'doctor.task.completed', 'completed', NOW(), '{}')`,
      [closedEvent, tenant, taskId, userId]
    );
    try {
      await expect(patientUnsend(patientIds)).rejects.toMatchObject({ code: 'TASK_NOT_MESSAGEABLE' });
    } finally {
      await pool.query('DELETE FROM doctor_task_lifecycle_events WHERE event_id=$1', [closedEvent]);
    }
    expect(broadcastChatEvent).not.toHaveBeenCalled();
    expect(deliverDoctorRequest).not.toHaveBeenCalled();
    expect(await patientUnsend(patientIds)).toEqual({ ok: true, data: { updated: 2, message_ids: patientIds } });
    expect(broadcastChatEvent).toHaveBeenCalledTimes(1);
    expect(broadcastChatEvent.mock.calls[0][0].data).toEqual({ task_id: taskId, action: 'unsend', message_ids: patientIds });
    expect(deliverDoctorRequest).toHaveBeenCalledTimes(1);
    expect(deliverDoctorRequest.mock.calls[0][1].payload).toMatchObject({ action: 'unsend', message_ids: patientIds });
    expect(await doctorUnsend(doctorIds)).toEqual({ ok: true, data: { updated: 2, message_ids: doctorIds } });
    expect(broadcastChatEvent).toHaveBeenCalledTimes(2);
    expect(deliverDoctorRequest).toHaveBeenCalledTimes(1);
    const removed = await pool.query(
      'SELECT id,deleted_by_ref FROM doctor_task_messages WHERE id = ANY($1) AND deleted_at IS NOT NULL AND pinned_at IS NULL',
      [[...patientIds, ...doctorIds]]
    );
    expect(removed.rowCount).toBe(4);
    for (const row of removed.rows) expect(row.deleted_by_ref).toBe(patientIds.includes(row.id) ? String(userId) : doctor);
    const timeline = await pool.query('SELECT content_markdown FROM patient_health_timeline_documents WHERE user_id=$1', [userId]);
    const text = fields.decryptHealthField(userId, 'patient_health_timeline_documents.content_markdown', timeline.rows[0].content_markdown);
    expect(text).toContain('fixture-' + expired);
    for (const id of [...patientIds, ...doctorIds]) expect(text).not.toContain('fixture-' + id);

    const [a,b,c] = [await add(), await add(), await add()];
    const outcomes = await Promise.allSettled([patientUnsend([a,b]), patientUnsend([b,c])]);
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(r => r.status === 'rejected').reason.code).toBe('MESSAGE_ALREADY_DELETED');
    expect((await pool.query('SELECT id FROM doctor_task_messages WHERE id=ANY($1) AND deleted_at IS NULL', [[a,b,c]])).rowCount).toBe(1);
    expect(broadcastChatEvent).toHaveBeenCalledTimes(3);
  });
  test('one patient can open two consultations without sharing their chat text or images', async () => {
    const oldCase = `scope-old-${crypto.randomUUID()}`;
    const newCase = `scope-new-${crypto.randomUUID()}`;
    const doctor = crypto.randomUUID();
    const previousSecret = process.env.DOCTOR_ASINU_INTEGRATION_SECRET;
    const secret = 'same-patient-two-consultations-fixture';
    let loadPatientProfile;
    try {
      process.env.DOCTOR_ASINU_INTEGRATION_SECRET = secret;
      jest.isolateModules(() => {
        ({ loadPatientProfile } = jest.requireActual('../../src/services/integrations/doctor-profile.service'));
      });
    } finally {
      if (previousSecret === undefined) delete process.env.DOCTOR_ASINU_INTEGRATION_SECRET;
      else process.env.DOCTOR_ASINU_INTEGRATION_SECRET = previousSecret;
    }
    const readProfile = async (task) => {
      const body = { tenant_id: tenant, task_id: task, app_user_id: String(userId) };
      const rawBody = Buffer.from(JSON.stringify(body));
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
      return loadPatientProfile(pool, {
        body,
        rawBody,
        headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
      });
    };
    const send = (task, content) => messaging.sendDoctorMessage(pool, {}, {
      tenant_id: tenant,
      task_id: task,
      app_user_id: String(userId),
      sender_ref: doctor,
      message_type: 'reply',
      content,
      client_message_id: crypto.randomUUID(),
    });
    const attach = (task, fileId) => send(task, `[ASINU_ATTACHMENT]${JSON.stringify({ id: fileId })}`);
    const addCase = async (id) => {
      await pool.query(
        `INSERT INTO doctor_task_outbox (event_id, idempotency_key, tenant_id, payload, status)
         VALUES ($1,$1,$2,$3,'sent')`,
        [id, tenant, { event_type: 'doctor.task.requested', payload: { task_id: id, app_user_id: String(userId) } }]
      );
      const { rows: [file] } = await pool.query(
        `INSERT INTO doctor_patient_files
           (user_id, name, mime_type, size_bytes, secure_url, public_id, resource_type, delivery_type, source_task_id, uploaded_by)
         VALUES ($1,'same-name.jpg','image/jpeg',512,'https://media-fixture.invalid/unused',$2,'image','authenticated',$2,$3)
         RETURNING id`,
        [userId, id, doctor]
      );
      return file.id;
    };
    try {
      const oldFile = await addCase(oldCase);
      const newFile = await addCase(newCase);
      await send(oldCase, 'Tin nhắn ca cũ');
      await attach(oldCase, oldFile);
      expect((await messaging.listMessages(pool, tenant, newCase, userId)).messages).toEqual([]);
      await expect(attach(newCase, oldFile)).rejects.toMatchObject({ code: 'INVALID_PATIENT_FILE' });
      await send(newCase, 'Tin nhắn ca mới');
      await attach(newCase, newFile);

      for (const [task, file, text] of [
        [oldCase, oldFile, 'Tin nhắn ca cũ'],
        [newCase, newFile, 'Tin nhắn ca mới'],
      ]) {
        for (const [viewer, viewerRef] of [['patient', String(userId)], ['doctor', doctor]]) {
          const thread = await messaging.listMessages(pool, tenant, task, userId, viewer, viewerRef);
          expect(thread.messages.map(({ task_id }) => task_id)).toEqual([task, task]);
          expect(thread.messages[0].content).toBe(text);
          expect(JSON.parse(thread.messages[1].content.slice('[ASINU_ATTACHMENT]'.length))).toMatchObject({
            id: file,
            url: `https://media-fixture.invalid/${task}`,
          });
        }
        const profile = await readProfile(task);
        expect(profile.attachments.map(({ id, source_task_id }) => [id, source_task_id])).toEqual([[file, task]]);
      }
    } finally {
      await pool.query('DELETE FROM doctor_task_outbox WHERE event_id = ANY($1::text[])', [[oldCase, newCase]]);
    }
  });
  test('Doctor reads the newest messages first and pages backward across tied timestamps', async () => {
    const threadId = 'pagination-' + crypto.randomUUID();
    const ids = Array.from({ length: 65 }, () => crypto.randomUUID()).sort();
    await pool.query(
      'INSERT INTO doctor_task_outbox(event_id,idempotency_key,tenant_id,payload,status) VALUES($1,$1,$2,$3,\'sent\')',
      [threadId, tenant, { event_type: 'doctor.task.requested', payload: { task_id: threadId, app_user_id: String(userId) } }]
    );
    try {
      await pool.query(
        `INSERT INTO doctor_task_messages(id, tenant_id, task_id, user_id, sender_type, content, client_message_id, created_at, pinned_at)
         SELECT id,$2,$3,$4,'patient',$5,id,'2026-12-01T06:00:00.000412Z',
                CASE WHEN id = $6::uuid THEN NOW() END FROM unnest($1::uuid[]) id`,
        [ids, tenant, threadId, userId, fields.encryptHealthField(userId, 'doctor_task_messages.content', 'Tin nhắn mẫu'), ids[0]]
      );
      const doctorRef = crypto.randomUUID();
      const readPage = (options) => messaging.listMessages(pool, tenant, threadId, userId, 'doctor', doctorRef, false, options);
      const latest = await readPage({ limit: 30 });
      const previous = await readPage({ limit: 30, before: latest.next_before });
      const oldest = await readPage({ limit: 30, before: previous.next_before });
      expect(latest.messages.map(({ id }) => id)).toEqual(ids.slice(35));
      expect(previous.messages.map(({ id }) => id)).toEqual(ids.slice(5, 35));
      expect(oldest.messages.map(({ id }) => id)).toEqual(ids.slice(0, 5));
      expect(oldest.next_before).toBeNull();
      expect(latest.unread_count).toBe(65);
      expect(latest.pinned_message.id).toBe(ids[0]);
      expect((await readPage({ message_id: ids[0] })).messages.map(({ id }) => id)).toEqual([ids[0]]);
      const wrongThread = await messaging.listMessages(pool, tenant, taskId, userId, 'doctor', doctorRef, false, {
        limit: 30, before: latest.next_before,
      });
      expect(wrongThread.messages).toEqual([]);
    } finally {
      await pool.query('DELETE FROM doctor_task_outbox WHERE event_id = $1', [threadId]);
    }
  });
  test('consultation records and Doctor AI context remain readable after encryption', async () => {
    const now = new Date().toISOString();
    await lifecycle.ingestDoctorLifecycle(pool, { body: {
      event_id: crypto.randomUUID(), event_type: 'service.completed', source: 'asinu-doctor', version: 1, occurred_at: now, correlation_id: taskId,
      payload: { tenant_id: tenant, app_order_id: taskId, app_user_id: String(userId), service_code: 'fixture', source_channel: 'app', specialty: 'general', service_flow: 'clinical', priority: 'normal', summary: 'fixture', status: 'completed', consultation_summary: { problem_summary: 'Mô tả thử nghiệm', assessment: 'Đánh giá thử nghiệm', next_steps: 'Hướng dẫn thử nghiệm', warning_signs: 'Dấu hiệu thử nghiệm', follow_up_recommendation: 'Theo dõi thử nghiệm' } },
    } });
    const row = (await pool.query('SELECT diagnosis,summary FROM doctor_patient_medical_records WHERE user_id=$1', [userId])).rows[0];
    expect(row.diagnosis.startsWith(fields.PREFIX)).toBe(true);
    const result = await loadDoctorClinicalContext(pool, { tenant_id: tenant, app_user_id: String(userId), task_id: taskId });
    expect(JSON.stringify(result)).toContain('Đánh giá thử nghiệm');
    expect(JSON.stringify(result)).not.toContain(row.diagnosis);
    const timeline = (await pool.query('SELECT content_markdown FROM patient_health_timeline_documents WHERE user_id=$1', [userId])).rows[0].content_markdown;
    expect(timeline.startsWith(fields.PREFIX)).toBe(true);
    expect(fields.decryptHealthField(userId, 'patient_health_timeline_documents.content_markdown', timeline)).toContain('Đánh giá thử nghiệm');
  });
  test('backfill is repeatable, preserves new ciphertext and account deletion retires its key', async () => {
    await pool.query("INSERT INTO chat_histories(user_id,message,sender) VALUES($1,'legacy fixture','user')", [userId]);
    expect(await encryptExistingHealthFields(pool)).toBeGreaterThan(0);
    expect(await encryptExistingHealthFields(pool)).toBe(0);
    const key = fs.readFileSync(path.join(directory, userId + '.key'));
    const value = (await pool.query('SELECT message FROM chat_histories WHERE user_id=$1 LIMIT 1', [userId])).rows[0].message;
    fs.unlinkSync(path.join(directory, userId + '.key'));
    await expect(chat.getChatHistory(pool, userId)).rejects.toThrow();
    fs.writeFileSync(path.join(directory, userId + '.key'), key, { mode: 0o600 });
    expect(await chat.getChatHistory(pool, userId)).toHaveLength(3);
    await pool.query('DELETE FROM chat_histories WHERE user_id=$1', [userId]);
    await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    expect(await fields.cleanupOrphanHealthKeys(pool)).toBe(1);
    expect(() => fields.decryptHealthField(userId, 'chat_histories.message', value)).toThrow();
  });
});
