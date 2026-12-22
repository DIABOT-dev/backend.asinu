'use strict';

jest.mock('../src/lib/redis', () => ({ cacheDel: jest.fn(async () => {}) }));

const { Client } = require('pg');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const connection = process.env.CHECKIN_TEST_DATABASE_URL;
(connection ? describe : describe.skip)(
  'completed check-in consultation on a migrated database',
  () => {
    let keyDir;
    let client, pool, userId, otherId, checkin, input, requestTask, schema, profile, readCheckin;
    const secret = 'fixture-checkin-integration';
    const phase = 'fixture-initial';
    beforeAll(() => {
      process.env.FOOD_AND_WATER_LOGGING_ENABLED = 'true';
      process.env.DOCTOR_TASKS_URL = 'http://doctor.invalid/tasks';
      process.env.DOCTOR_ASINU_INTEGRATION_SECRET = secret;
      process.env.DOCTOR_ALLOWED_TENANT_IDS = 'clinic-demo';
      keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-sharing-test-'));
      process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'true';
      process.env.HEALTH_FIELD_KEY_DIRECTORY = keyDir;
      process.env.OPENBAO_KEYRING_ENABLED = 'false';
      requestTask =
        require('../src/services/integrations/doctor-task-request.service').requestDoctorTask;
      schema = require('../src/services/integrations/doctor-task.policy').doctorTaskRequestSchema;
      profile = require('../src/services/integrations/doctor-profile.service').loadPatientProfile;
      readCheckin =
        require('../src/services/integrations/doctor-checkin-attachment.service').readCompletedCheckin;
    });
    afterAll(() => fs.rmSync(keyDir, { recursive: true, force: true }));
    beforeEach(async () => {
      client = new Client({ connectionString: connection });
      await client.connect();
      await client.query('BEGIN');
      // Keep every outbox event invisible to background workers, including during retries.
      const transaction = {
        query: (sql, values) =>
          client.query(
            {
              BEGIN: 'SAVEPOINT submission',
              COMMIT: 'RELEASE SAVEPOINT submission',
              ROLLBACK: 'ROLLBACK TO SAVEPOINT submission',
            }[sql] || sql,
            values
          ),
        release() {},
      };
      pool = { query: client.query.bind(client), connect: async () => transaction };
      [{ id: userId }, { id: otherId }] = (
        await client.query(
          "INSERT INTO users(display_name) VALUES('Check-in fixture'),('Second fixture') RETURNING id"
        )
      ).rows;
      const entitlement = require('../src/services/payment/entitlement.service');
      const household = await entitlement.activateHouseholdPlan(transaction, userId, {
        planCode: 'antam_2', billingPeriod: 'yearly', platform: 'legacy', productId: 'fixture',
        grantReference: `checkin-test:${userId}`, expiresAt: new Date(Date.now() + 86_400_000),
      });
      await entitlement.grantAnnualConsultationCredits(client, household.id, 2, household.current_consultation_grant);
      await client.query(
        'INSERT INTO user_onboarding_profiles(user_id, medical_conditions) VALUES ($1, $2)',
        [userId, '["Fixture condition"]']
      );
      const state = {
        phase_id: phase,
        completed: {
          finalized: true,
          result: { recordedSymptoms: ['Fixture symptom'], hasRedFlag: false },
        },
      };
      const rows = await client.query(
        `INSERT INTO health_checkins(user_id,session_date,initial_status,current_status,flow_state,
      triage_summary,triage_state,triage_messages,triage_severity,triage_completed_at)
      VALUES($1,CURRENT_DATE,'tired','tired','follow_up','Fixture conclusion',$2,$3,'high',now()) RETURNING id`,
        [
          userId,
          JSON.stringify(state),
          JSON.stringify([
            { step: 'symptoms', question: 'Fixture question?', answer: ['Fixture symptom, detail; note', 'Other symptom'] },
          ]),
        ]
      );
      checkin = { checkin_id: Number(rows.rows[0].id), phase_id: phase, share_health_record: true };
      input = {
        tenant_id: 'clinic-demo',
        specialty: 'general',
        service_flow: 'clinical',
        source_channel: 'checkin-test',
        task_id: crypto.randomUUID(),
        consent_version: 'v1',
        checkin,
      };
    });
    afterEach(async () => {
      try {
        await client.query('ROLLBACK');
      } finally {
        await client.end();
      }
    });

    test('a dated Doctor profile excludes newer measurements, entries, files and edits', async () => {
      const before = '2026-12-17T17:00:00.000Z';
      const sameDay = '2026-12-17T16:59:59.999Z';
      await client.query('UPDATE health_checkins SET triage_completed_at=$2 WHERE id=$1', [checkin.checkin_id, sameDay]);
      expect(await requestTask(pool, userId, schema.parse(input))).toMatchObject({ kind: 'CREATED' });
      await client.query('UPDATE doctor_task_outbox SET created_at=$2 WHERE event_id=$1', [
        `doctor.task.requested:${input.task_id}`, sameDay,
      ]);
      await client.query(
        `UPDATE user_onboarding_profiles SET height_cm=178, weight_kg=90, updated_at=$2 WHERE user_id=$1`,
        [userId, before],
      );
      const addLog = async (type, occurredAt, createdAt = occurredAt) => (
        await client.query(
          'INSERT INTO logs_common(user_id,log_type,occurred_at,created_at) VALUES($1,$2,$3,$4) RETURNING id',
          [userId, type, occurredAt, createdAt],
        )
      ).rows[0].id;
      await client.query('INSERT INTO weight_logs(log_id,weight_kg) VALUES($1,70),($2,75),($3,80)', [
        await addLog('weight', '2026-12-17T16:00:00.000Z'),
        await addLog('weight', before),
        await addLog('weight', sameDay, before),
      ]);
      await client.query('INSERT INTO blood_pressure_logs(log_id,systolic,diastolic) VALUES($1,120,80),($2,130,85)', [
        await addLog('blood_pressure', sameDay), await addLog('blood_pressure', before),
      ]);
      await client.query('INSERT INTO glucose_logs(log_id,value) VALUES($1,110),($2,120)', [
        await addLog('glucose', sameDay), await addLog('glucose', before),
      ]);
      await client.query('INSERT INTO medication_logs(log_id,med_name,dose_text) VALUES($1,\'Earlier medicine\',\'Fixture\'),($2,\'Later medicine\',\'Fixture\')', [
        await addLog('medication', sameDay), await addLog('medication', before),
      ]);
      await client.query(
        `INSERT INTO symptom_logs(user_id,symptom_name,occurred_date,created_at)
         VALUES($1,'Same-day symptom','2026-12-17',$2),($1,'Next-day symptom','2026-12-18',$3)`,
        [userId, sameDay, before],
      );
      await client.query(
        `INSERT INTO doctor_patient_medical_records(user_id,source_task_id,title,recorded_at,created_at,updated_at)
         VALUES($1,$2,'Same-day record',$3,$3,$3),($1,$2,'Later edit',$3,$3,$4),($1,$2,'Later record',$4,$4,$4)`,
        [userId, input.task_id, sameDay, before],
      );
      await client.query(
        `INSERT INTO doctor_patient_files(user_id,source_task_id,name,mime_type,size_bytes,secure_url,created_at)
         VALUES($1,$2,'same-day.pdf','application/pdf',12,'https://fixture.invalid/same.pdf',$3),
               ($1,$2,'next-day.pdf','application/pdf',12,'https://fixture.invalid/next.pdf',$4)`,
        [userId, input.task_id, sameDay, before],
      );
      const fetchProfile = async (cutoff) => {
        const body = { task_id: input.task_id, app_user_id: String(userId), tenant_id: input.tenant_id,
          history_task_ids: [input.task_id], ...(cutoff && { history_before: cutoff }) };
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = crypto.createHmac('sha256', secret).update(timestamp + '.' + JSON.stringify(body)).digest('hex');
        return profile(pool, { body, headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature } });
      };
      const historical = await fetchProfile(before);
      expect(historical).toMatchObject({ history_before: before, height_cm: null, declared_weight_kg: null,
        medical_conditions: [], shared_checkin: { checkin_id: checkin.checkin_id } });
      expect(Number(historical.weight_kg)).toBe(70);
      expect(historical.vitals.blood_pressure.map(({ systolic }) => systolic)).toEqual([120]);
      expect(historical.vitals.glucose.map(({ value }) => Number(value))).toEqual([110]);
      expect(historical.medications.map(({ med_name }) => med_name)).toEqual(['Earlier medicine']);
      expect(historical.recent_symptoms.map(({ symptom_name }) => symptom_name)).toEqual(['Same-day symptom']);
      expect(historical.medical_records.map(({ title }) => title)).toEqual(['Same-day record']);
      expect(historical.attachments.map(({ name }) => name)).toEqual(['same-day.pdf']);
      const live = await fetchProfile();
      expect(Number(live.height_cm)).toBe(178);
      expect(live.medical_records).toHaveLength(3);
    });

    test('an expired follow-up accepts only a signed Doctor reply to a patient message', async () => {
      const { sendDoctorMessage, sendPatientMessage } = require('../src/services/integrations/doctor-messaging.service');
      const { doctorMessageSendSchema } = require('../src/services/integrations/doctor-task.policy');
      expect(await requestTask(pool, userId, schema.parse(input))).toMatchObject({ kind: 'CREATED' });
      await client.query(
        `INSERT INTO doctor_task_lifecycle_events
          (event_id, tenant_id, task_id, app_user_id, event_type, status, occurred_at, payload)
         VALUES ($1,$2,$3,$4,'doctor.task.completed','completed',NOW()-INTERVAL '11 minutes',
                 jsonb_build_object('follow_up_until',NOW()-INTERVAL '1 minute'))`,
        [crypto.randomUUID(), input.tenant_id, input.task_id, userId]
      );
      const { rows: [patient, doctor] } = await client.query(
        `INSERT INTO doctor_task_messages
          (tenant_id, task_id, user_id, sender_type, sender_ref, message_type, content, client_message_id, created_at)
         VALUES ($1,$2,$3,'patient',$3::integer::text,'reply','Fixture question',gen_random_uuid(),NOW()-INTERVAL '2 minutes'),
                ($1,$2,$3,'doctor','doctor-fixture','follow_up','Earlier answer',gen_random_uuid(),NOW()-INTERVAL '2 minutes')
         RETURNING id`,
        [input.tenant_id, input.task_id, userId]
      );
      const base = {
        tenant_id: input.tenant_id,
        app_user_id: String(userId),
        task_id: input.task_id,
        sender_ref: 'doctor-fixture',
        content: 'Fixture answer to the last question',
        message_type: 'follow_up',
        client_message_id: crypto.randomUUID(),
      };
      const send = (changes) => {
        const body = doctorMessageSendSchema.parse({ ...base, ...changes });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = crypto.createHmac('sha256', secret).update(timestamp + '.' + JSON.stringify(body)).digest('hex');
        return sendDoctorMessage(pool, {
          body,
          headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
        }, body);
      };
      expect(doctorMessageSendSchema.safeParse({ ...base, late_patient_reply: true }).success).toBe(false);
      await expect(sendPatientMessage(pool, {
        userId, taskId: input.task_id,
        input: { tenant_id: input.tenant_id, message_type: 'reply', content: 'Too late', client_message_id: crypto.randomUUID() },
      })).rejects.toMatchObject({ code: 'TASK_NOT_MESSAGEABLE' });
      await expect(send({ reply_to_message_id: patient.id })).rejects.toMatchObject({ code: 'TASK_NOT_MESSAGEABLE' });
      await expect(send({ late_patient_reply: true, reply_to_message_id: doctor.id })).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
      const lateReply = { late_patient_reply: true, reply_to_message_id: patient.id };
      const sent = await send(lateReply);
      expect(sent).toMatchObject({ content: base.content, reply_to_message_id: patient.id, duplicate: false });
      await expect(send(lateReply)).resolves.toMatchObject({ id: sent.id, duplicate: true });
    });

    test('opens the exact consented snapshot through the Doctor profile and reuses it after a new phase', async () => {
      const valid = schema.parse(input);
      expect(
        schema.safeParse({ ...input, checkin: { ...checkin, share_health_record: false } }).success
      ).toBe(false);
      expect(schema.safeParse({ ...input, clinical_intake: { severity: 'mild' } }).success).toBe(
        false
      );
      expect(await readCheckin(pool, otherId, checkin)).toEqual({ kind: 'CHECKIN_UNAVAILABLE' });
      await client.query(
        `INSERT INTO health_checkin_occurrences
          (user_id, checkin_id, session_date, initial_status, current_status, flow_state, triage_summary,
           started_at, completed_at, snapshot_updated_at)
         VALUES ($1,$2,CURRENT_DATE,'tired','tired','follow_up','Earlier same-day result',
                 now() - interval '3 hours',now() - interval '2 hours',now() - interval '1 hour')`,
        [userId, checkin.checkin_id]
      );
      await client.query("UPDATE user_onboarding_profiles SET water_intake='Private water habit', meals_per_day='Private meal habit' WHERE user_id=$1", [userId]);
      const privateRows = await client.query(
        "INSERT INTO logs_common(user_id,log_type,occurred_at) VALUES ($1,'water',now()),($1,'meal',now()),($1,'glucose',now()) RETURNING id,log_type",
        [userId]
      );
      const byType = Object.fromEntries(privateRows.rows.map(({ id, log_type }) => [log_type, id]));
      await client.query('INSERT INTO water_logs(log_id,volume_ml) VALUES($1,427)', [byType.water]);
      await client.query("INSERT INTO meal_logs(log_id,meal_text) VALUES($1,'Private meal entry')", [byType.meal]);
      await client.query("INSERT INTO glucose_logs(log_id,value,context,meal_tag) VALUES($1,109,'post_meal','Private meal tag')", [byType.glucose]);
      await client.query("UPDATE logs_common SET note='Private meal note' WHERE id=$1", [byType.glucose]);
      const { buildHealthTimeline } = require('../src/services/health/health-timeline.service');
      const patientTimeline = (await buildHealthTimeline(pool, userId)).markdown;
      expect(patientTimeline).toMatch(/water 427 ml/);
      expect(patientTimeline).toContain('Private meal entry');
      expect(patientTimeline).toContain('Private meal note');
      expect(await requestTask(pool, userId, valid)).toMatchObject({ kind: 'CREATED' });
      await client.query(
        "UPDATE health_checkins SET triage_summary='Changed', triage_state='{}' WHERE id=$1",
        [checkin.checkin_id]
      );
      expect(await requestTask(pool, userId, valid)).toMatchObject({ kind: 'CREATED' });
      const events = await client.query(
        'SELECT payload, checkin_attachment FROM doctor_task_outbox WHERE event_id=$1',
        ['doctor.task.requested:' + input.task_id]
      );
      expect(events.rowCount).toBe(1);
      expect(events.rows[0].checkin_attachment).toMatch(/^asinu:enc:v1:/);
      expect(events.rows[0].payload.payload).toMatchObject({
        priority: 'high',
        clinical_intake: {
          source: 'checkin',
          severity: 'high',
          share_health_record: true,
        },
        legal_screening: { screening_version: 'checkin-review-v1', suitable_for_remote_care: null },
      });
      expect(JSON.stringify(events.rows[0].payload)).not.toContain('Fixture conclusion');
      const { listMessages } = require('../src/services/integrations/doctor-messaging.service');
      const patientThread = await listMessages(pool, input.tenant_id, input.task_id, userId);
      expect(patientThread.initial_request).toEqual({
        description: events.rows[0].payload.payload.summary,
        answers: [{
          step: 'checkin_0',
          question: 'Fixture question?',
          answer: 'Fixture symptom, detail; note; Other symptom',
          selected_options: ['Fixture symptom, detail; note', 'Other symptom'],
        }],
      });
      await expect(listMessages(pool, input.tenant_id, input.task_id, otherId)).rejects.toMatchObject({
        code: 'DOCTOR_TASK_NOT_FOUND',
      });
      const body = {
        task_id: input.task_id,
        app_user_id: String(userId),
        tenant_id: input.tenant_id,
      };
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = crypto
        .createHmac('sha256', secret)
        .update(timestamp + '.' + JSON.stringify(body))
        .digest('hex');
      const result = await profile(pool, {
        body,
        headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
      });
      expect(result.shared_checkin).toMatchObject({
        checkin_id: checkin.checkin_id,
        phase_id: phase,
        status: 'tired',
        answers: [{
          question: 'Fixture question?',
          answer: 'Fixture symptom, detail; note; Other symptom',
          selected_options: ['Fixture symptom, detail; note', 'Other symptom'],
        }],
        health_timeline: expect.stringContaining('Fixture condition'),
      });
      expect(result.medical_conditions).toEqual(['Fixture condition']);
      expect(result.shared_checkin.health_timeline).toContain('glucose 109.00 mg/dL');
      expect(result.vitals.glucose[0]).toMatchObject({ context: 'post_meal' });
      expect(result.vitals.glucose[0]).not.toHaveProperty('meal_tag');
      expect(result.shared_checkin.health_timeline).not.toMatch(/water_intake|Private (?:water|meal)|427 ml/);
      expect(result.shared_checkin).not.toHaveProperty('conclusion');
      expect(result.shared_checkin).not.toHaveProperty('severity');
      expect(result.shared_checkin.health_timeline).not.toMatch(/Fixture conclusion|Earlier same-day result|^- (Summary|Severity):/m);

      const { openAttachment, sealAttachment } = require('../src/services/integrations/doctor-checkin-attachment.service');
      const stored = openAttachment(userId, events.rows[0].checkin_attachment);
      expect(stored).not.toHaveProperty('conclusion');
      const oldSnapshot = {
        ...stored,
        conclusion: 'Legacy conclusion',
        recommendation: 'Legacy recommendation',
        health_timeline: [
          '## Check-in 2026-12-02', '- Summary: Legacy assessment', '- Severity: high',
          '- Answers:', '  - Summary: Patient’s own words',
          '## Patient profile and declared health information',
          '- Lifestyle and goals: {"walk":"old format","water_intake":"Private water habit","meals_per_day":"Private meal habit","walking_habit":"every day"}',
          '## Health measurements and symptom logs',
          '- Tue Dec 22 2026 16:18:00 GMT+0700: water 427 ml',
          '- Tue Dec 22 2026 16:19:00 GMT+0700: meal Private meal entry',
          '- Tue Dec 22 2026 16:20:00 GMT+0700: metadata {"food":"Private meal metadata"}',
          '- Tue Dec 22 2026 16:21:00 GMT+0700: glucose 109.00 mg/dL; note Private meal note',
          '## Consultation conversation timeline',
          '- 2026-12-22T09:00:00Z | task fixture | Patient: Tôi đã uống nước trước khi đo.',
        ].join('\n'),
      };
      await client.query('UPDATE doctor_task_outbox SET checkin_attachment=$2 WHERE event_id=$1', [
        'doctor.task.requested:' + input.task_id, sealAttachment(userId, oldSnapshot),
      ]);
      const legacy = await profile(pool, {
        body,
        headers: { 'x-doctor-timestamp': timestamp, 'x-doctor-signature': signature },
      });
      expect(legacy.shared_checkin.answers).toEqual(result.shared_checkin.answers);
      expect(legacy.shared_checkin.health_timeline).toContain('Summary: Patient’s own words');
      expect(legacy.shared_checkin.health_timeline).toContain('glucose 109.00 mg/dL');
      expect(legacy.shared_checkin.health_timeline).toContain('walking_habit');
      expect(legacy.shared_checkin.health_timeline).toContain('Tôi đã uống nước trước khi đo.');
      expect(JSON.stringify(legacy.shared_checkin)).not.toMatch(/Legacy|Severity:|water_intake|meals_per_day|427 ml|Private (?:water|meal)/);

      const { loadDoctorClinicalContext } = require('../src/services/integrations/doctor-context.service');
      const context = await loadDoctorClinicalContext(pool, body);
      expect(context.shared_checkin.answers).toEqual(result.shared_checkin.answers);
      expect(context.health_timeline_markdown).not.toMatch(/^- (Summary|Severity):/m);
      expect(JSON.stringify(context)).not.toMatch(/Legacy conclusion|triage_summary|triage_severity|427 ml|Private (?:water|meal)/);
      expect(context.health_timeline_markdown).toContain('glucose 109.00 mg/dL');
      expect(context.glucose).toEqual(expect.arrayContaining([expect.objectContaining({ context: 'post_meal' })]));
      const summary = await loadDoctorClinicalContext(pool, { ...body, touchpoint: 'patient_summary' });
      expect(summary.health_timeline_markdown).toContain('glucose 109.00 mg/dL');
      expect(JSON.stringify(summary)).not.toMatch(/water_intake|meals_per_day|427 ml|Private (?:water|meal)/);
    });

    test('recovers the original topic for an older matching snapshot', async () => {
      const { loadSharedCheckin, sealAttachment } = require('../src/services/integrations/doctor-checkin-attachment.service');
      const { attachment } = await readCheckin(pool, userId, checkin);
      const original = attachment.answers[0];
      const legacy = { ...attachment, answers: [{ question: original.question, answer: original.answer }] };
      const restored = await loadSharedCheckin(pool, userId, sealAttachment(userId, legacy));
      expect(restored.answers[0]).toMatchObject({
        section: 'symptoms', selected_options: original.selected_options,
      });
      const different = { ...legacy, answers: [{ question: original.question, answer: 'Older wording' }] };
      const unmatched = await loadSharedCheckin(pool, userId, sealAttachment(userId, different));
      expect(unmatched.answers).toEqual(different.answers);

      await client.query(
        `INSERT INTO health_checkin_occurrences
          (user_id, checkin_id, session_date, initial_status, current_status, flow_state,
           triage_state, triage_messages, triage_summary, triage_severity, started_at,
           completed_at, snapshot_updated_at)
         SELECT user_id, id, session_date, initial_status, current_status, flow_state,
                triage_state, triage_messages, triage_summary, triage_severity, created_at,
                triage_completed_at, updated_at FROM health_checkins WHERE id=$1`,
        [checkin.checkin_id]
      );
      await client.query("UPDATE health_checkins SET triage_state='{}', triage_completed_at=NULL WHERE id=$1", [checkin.checkin_id]);
      const archived = await loadSharedCheckin(pool, userId, sealAttachment(userId, legacy));
      expect(archived.phase_id).toBe(legacy.phase_id);
      expect(archived.answers).toEqual(restored.answers);
    });

    test('declines stale and incomplete assessments without sending a task', async () => {
      expect(
        await requestTask(pool, userId, { ...input, checkin: { ...checkin, phase_id: 'older' } })
      ).toMatchObject({ kind: 'CHECKIN_UNAVAILABLE' });
      await client.query('UPDATE health_checkins SET triage_completed_at=NULL WHERE id=$1', [
        checkin.checkin_id,
      ]);
      expect(await requestTask(pool, userId, input)).toMatchObject({ kind: 'CHECKIN_UNAVAILABLE' });
      expect(
        (
          await client.query('SELECT 1 FROM doctor_task_outbox WHERE event_id=$1', [
            'doctor.task.requested:' + input.task_id,
          ])
        ).rowCount
      ).toBe(0);
    });

    test.each([
      ['high', 'Khó thở', true, 'reported', 'high'],
      ['medium', 'Không chắc', false, 'uncertain', 'normal'],
      ['emergency', 'Khó thở', true, 'reported', 'urgent'],
    ])('queues a %s check-in for review with the original answer %s', async (
      severity, answer, hasRedFlag, warningSigns, priority
    ) => {
      await client.query(
        `UPDATE health_checkins SET triage_severity=$2,
            triage_state=jsonb_set(triage_state,'{completed,result,hasRedFlag}',$3::jsonb),
            triage_messages=$4::jsonb WHERE id=$1`,
        [
          checkin.checkin_id, severity, JSON.stringify(hasRedFlag),
          JSON.stringify([{ step: 'compact_red_flags', question: 'Dấu hiệu nguy hiểm?', answer }]),
        ]
      );
      expect(await readCheckin(pool, userId, checkin)).toMatchObject({
        attachment: { severity, warning_signs: warningSigns, answers: [{ answer }] },
      });
      expect(await requestTask(pool, userId, schema.parse(input))).toMatchObject({ kind: 'CREATED' });
      const { rows: [event] } = await client.query(
        'SELECT payload FROM doctor_task_outbox WHERE event_id=$1',
        ['doctor.task.requested:' + input.task_id]
      );
      expect(event.payload.payload).toMatchObject({
        priority,
        clinical_intake: { severity, warning_signs: warningSigns, share_health_record: true },
        legal_screening: {
          emergency: severity === 'emergency',
          suitable_for_remote_care: null,
          reason: 'checkin_review_requested',
        },
      });
    });

    test('offers distinct same-day results and attaches only the selected owned snapshot', async () => {
      const { getHealthReport } = require('../src/services/checkin/checkin.service');
      const { rows: [archived] } = await client.query(
        `INSERT INTO health_checkin_occurrences
          (user_id, checkin_id, session_date, initial_status, current_status, flow_state,
           triage_summary, triage_severity, triage_messages,
           started_at, completed_at, snapshot_updated_at)
         VALUES ($1,$2,CURRENT_DATE,'tired','tired','follow_up','Earlier result','medium',$3,
                 now() - interval '3 hours',now() - interval '2 hours',now() - interval '1 hour')
         RETURNING id`,
        [
          userId, checkin.checkin_id,
          JSON.stringify([{ question: 'Earlier question', answer: 'Earlier answer' }]),
        ]
      );
      const report = await getHealthReport(pool, userId, 7, null, { includeOccurrences: true });
      const archivePhase = 'archive:' + archived.id;
      expect(report.sessions).toMatchObject([
        { id: checkin.checkin_id, phaseId: phase, summary: 'Fixture conclusion' },
        { id: checkin.checkin_id, phaseId: archivePhase, summary: 'Earlier result' },
      ]);
      const reference = { ...checkin, phase_id: archivePhase };
      expect(await readCheckin(pool, otherId, reference)).toEqual({ kind: 'CHECKIN_UNAVAILABLE' });
      expect(await readCheckin(pool, userId, { ...reference, checkin_id: checkin.checkin_id + 1 }))
        .toEqual({ kind: 'CHECKIN_UNAVAILABLE' });
      expect(await readCheckin(pool, userId, reference)).toMatchObject({
        attachment: { phase_id: archivePhase, status: 'tired',
          answers: [{ question: 'Earlier question', answer: 'Earlier answer' }] },
      });
      expect(await requestTask(pool, userId, schema.parse({ ...input, checkin: reference })))
        .toMatchObject({ kind: 'CREATED' });
    });
  }
);
