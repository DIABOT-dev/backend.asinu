const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.JWT_SECRET ||= 'api-contract-regression-test-secret';

const checkinService = require('../src/services/checkin/checkin.service');
const careCircleService = require('../src/services/care-circle/careCircle.service');
const profileService = require('../src/services/profile/profile.service');
const healthAlertService = require('../src/services/health/health-alert.service');
const wellnessController = require('../src/controllers/wellness.controller');
const authService = require('../src/services/auth/auth.service');
const notificationRoutes = require('../src/routes/notifications.routes');
const mobileRoutes = require('../src/routes/mobile.routes');
const { featureFlagsHandler } = require('../src/controllers/profile.controller');
const { requireAuth } = require('../src/middleware/auth.middleware');
const { bindController } = require('../src/middleware/controller-handler.middleware');
const { invalidateEntitlement } = require('../src/services/payment/entitlement.service');

const testDatabaseUrl =
  process.env.CHECKIN_TEST_DATABASE_URL ||
  (process.env.RUN_DB_REGRESSION_TESTS === '1' ? process.env.DATABASE_URL : null);
const describeDatabase = testDatabaseUrl ? describe : describe.skip;

test('startup can read the global Christmas appearance without a session', async () => {
  const app = express();
  app.use('/api/mobile', mobileRoutes({}));
  const previous = process.env.CHRISTMAS_THEME_ENABLED;
  const read = () => request(app).get('/api/mobile/appearance').expect('Cache-Control', 'no-store').expect(200);
  try {
    delete process.env.CHRISTMAS_THEME_ENABLED;
    expect((await read()).body).toEqual({ christmas_theme: { enabled: true } });
    process.env.CHRISTMAS_THEME_ENABLED = 'true';
    expect((await read()).body).toEqual({ christmas_theme: { enabled: true } });
    process.env.CHRISTMAS_THEME_ENABLED = 'false';
    expect((await read()).body).toEqual({ christmas_theme: { enabled: false } });
  } finally {
    if (previous === undefined) delete process.env.CHRISTMAS_THEME_ENABLED;
    else process.env.CHRISTMAS_THEME_ENABLED = previous;
  }
});

describeDatabase('API contract regressions', () => {
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const userIds = [];

  async function createUser(label) {
    const result = await pool.query(
      'INSERT INTO users (phone_number, display_name) VALUES ($1,$2) RETURNING id',
      [`ct${Date.now()}${Math.floor(Math.random() * 100000)}`, `Contract ${label}`]
    );
    const id = result.rows[0].id;
    userIds.push(id);
    return id;
  }

  async function connectUsers(patientId, caregiverId) {
    const result = await pool.query(
      `INSERT INTO user_connections
         (requester_id, addressee_id, requested_by, status, permissions, accepted_at)
       VALUES ($1,$2,$1,'accepted',$3::jsonb,now())
       RETURNING id`,
      [
        patientId,
        caregiverId,
        JSON.stringify({ can_receive_alerts: true, can_ack_escalation: true }),
      ]
    );
    return result.rows[0].id;
  }

  afterAll(async () => {
    if (userIds.length) {
      await pool.query('DELETE FROM user_engagement WHERE user_id = ANY($1::integer[])', [userIds]);
      await pool.query('DELETE FROM mission_history WHERE user_id = ANY($1::integer[])', [userIds]);
      await pool.query('DELETE FROM user_missions WHERE user_id = ANY($1::integer[])', [userIds]);
      await pool.query(
        'DELETE FROM caregiver_alerts WHERE user_id = ANY($1::integer[]) OR caregiver_user_id = ANY($1::integer[])',
        [userIds]
      );
      await pool.query(
        'DELETE FROM user_connections WHERE requester_id = ANY($1::integer[]) OR addressee_id = ANY($1::integer[])',
        [userIds]
      );
      await pool.query('DELETE FROM users WHERE id = ANY($1::integer[])', [userIds]);
    }
    await pool.end();
    const redis = require('../src/lib/redis').getRedis();
    if (redis.status !== 'end') await redis.quit();
  });

  test('notification summary, inbox and read mutations agree on the visible unread count', async () => {
    const userId = await createUser('notification-summary');
    const other = await createUser('notification-summary-other');
    const { rows } = await pool.query(
      `INSERT INTO notifications (user_id, type, title, message)
       VALUES ($1, 'general', 'First', 'First'), ($1, 'general', 'Second', 'Second'),
              ($1, 'doctor_care', 'Hidden', 'Hidden'), ($2, 'general', 'Other', 'Other')
       RETURNING id`,
      [userId, other]
    );

    const app = express();
    app.locals.authPool = pool;
    app.use('/api/notifications', notificationRoutes(pool));
    const auth = `Bearer ${jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    const path = '/api/notifications?include_doctor_care=false';

    await request(app).get(path + '&summary=unread').expect(401);
    await request(app).get(path + '&summary=unread').set('Authorization', auth)
      .expect('Cache-Control', 'private, no-store').expect(200, { ok: true, unreadCount: 2 });
    const list = await request(app).get(path).set('Authorization', auth).expect(200);
    expect(list.body.notifications.map(({ id }) => id)).toEqual([rows[1].id, rows[0].id]);
    expect(list.body.pagination).toMatchObject({ total: 2, unreadCount: 2 });
    const legacy = await request(app).get('/api/notifications').set('Authorization', auth).expect(200);
    expect(legacy.body.pagination).toMatchObject({ total: 3, unreadCount: 3 });
    const emptyPage = await request(app).get(path + '&page=2').set('Authorization', auth).expect(200);
    expect(emptyPage.body.notifications).toEqual([]);
    expect(emptyPage.body.pagination).toMatchObject({ total: 2, unreadCount: 2 });

    await request(app).put(`/api/notifications/${rows[1].id}/read`).set('Authorization', auth).expect(200);
    await request(app).get(path + '&summary=unread').set('Authorization', auth)
      .expect(200, { ok: true, unreadCount: 1 });
  });

  test('notification preferences return the inferred row and reflect later changes immediately', async () => {
    const userId = await createUser('notification-preferences');
    const app = express();
    app.locals.authPool = pool;
    app.use(express.json());
    app.use('/api/notifications', notificationRoutes(pool));
    const auth = `Bearer ${jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    const path = '/api/notifications/preferences';

    const initial = await request(app).get(path).set('Authorization', auth).expect(200);
    expect(initial.body).toMatchObject({
      reminders_enabled: false,
      health_feed_enabled: true,
      inferred_at: expect.any(String),
    });
    await request(app).put(path).set('Authorization', auth)
      .send({ health_feed_enabled: false, morning_time: '07:30' }).expect(200);
    const updated = await request(app).get(path).set('Authorization', auth).expect(200);
    expect(updated.body).toMatchObject({
      health_feed_enabled: false,
      effective_morning_time: '08:00',
      effective_afternoon_time: '14:00',
      effective_evening_time: '21:00',
      inferred_at: initial.body.inferred_at,
    });
  });

  test('feature flags reuse Redis and re-read entitlement after invalidation', async () => {
    const userId = await createUser('flags-cache');
    const app = express();
    app.locals.authPool = pool;
    const flagsPool = { query: jest.fn((...args) => pool.query(...args)), connect: () => pool.connect() };
    app.get('/api/mobile/flags', requireAuth, bindController(featureFlagsHandler, flagsPool));
    const auth = `Bearer ${jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    const readFlags = () => request(app).get('/api/mobile/flags').set('Authorization', auth).expect(200);
    const previousChristmasTheme = process.env.CHRISTMAS_THEME_ENABLED;
    await invalidateEntitlement(userId);
    try {
      delete process.env.CHRISTMAS_THEME_ENABLED;
      const first = await readFlags();
      expect(first.body).toMatchObject({ tier: 'free', plan_code: 'free', christmas_theme: { enabled: true } });
      expect(flagsPool.query).toHaveBeenCalled();
      flagsPool.query.mockClear();
      const cached = await readFlags();
      expect(cached.body).toEqual(first.body);
      expect(flagsPool.query).not.toHaveBeenCalled();
      process.env.CHRISTMAS_THEME_ENABLED = 'true';
      expect((await readFlags()).body.christmas_theme).toEqual({ enabled: true });
      process.env.CHRISTMAS_THEME_ENABLED = 'false';
      expect((await readFlags()).body.christmas_theme).toEqual({ enabled: false });
      expect(flagsPool.query).not.toHaveBeenCalled();
      await invalidateEntitlement(userId);
      await readFlags();
      expect(flagsPool.query).toHaveBeenCalled();
    } finally {
      if (previousChristmasTheme === undefined) delete process.env.CHRISTMAS_THEME_ENABLED;
      else process.env.CHRISTMAS_THEME_ENABLED = previousChristmasTheme;
      await invalidateEntitlement(userId);
    }
  });

  test('manual check-in cancels an active call, attempts, and deliveries', async () => {
    const userId = await createUser('manual-checkin');
    const episode = await pool.query(
      `INSERT INTO checkin_call_episodes
         (user_id, local_date, state, severity, scheduled_at, grace_until, next_action_at, config)
       VALUES ($1, DATE '2099-01-01', 'CONTACT_USER', 'NONE', now(), now(), now(), '{}'::jsonb)
       RETURNING id`,
      [userId]
    );
    const attempt = await pool.query(
      `INSERT INTO checkin_call_attempts
         (episode_id, target_user_id, target_role, room_name, ring_deadline)
       VALUES ($1,$2,'USER',$3,now() + interval '1 minute') RETURNING id`,
      [episode.rows[0].id, userId, `contract-room-${Date.now()}`]
    );
    await pool.query(
      `INSERT INTO checkin_call_deliveries
         (episode_id, attempt_id, target_user_id, kind)
       VALUES ($1,$2,$3,'INCOMING_CALL')`,
      [episode.rows[0].id, attempt.rows[0].id, userId]
    );

    await checkinService.startCheckin(pool, userId, 'fine');

    const state = await pool.query(
      `SELECT e.state AS episode_state, a.state AS attempt_state, d.state AS delivery_state
       FROM checkin_call_episodes e
       JOIN checkin_call_attempts a ON a.episode_id=e.id
       JOIN checkin_call_deliveries d ON d.attempt_id=a.id
       WHERE e.id=$1`,
      [episode.rows[0].id]
    );
    expect(state.rows[0]).toEqual({
      episode_state: 'CANCELLED',
      attempt_state: 'CANCELLED',
      delivery_state: 'CANCELLED',
    });
  });

  test('seen records a view but only a committed caregiver action confirms', async () => {
    const patientId = await createUser('seen-patient');
    const caregiverId = await createUser('seen-caregiver');
    await connectUsers(patientId, caregiverId);
    const checkin = await checkinService.startCheckin(pool, patientId, 'tired');
    const alert = await pool.query(
      `INSERT INTO caregiver_alert_confirmations (checkin_id, caregiver_id, patient_id)
       VALUES ($1,$2,$3) RETURNING id`,
      [checkin.id, caregiverId, patientId]
    );

    const viewed = await checkinService.confirmCaregiverAlert(
      pool,
      caregiverId,
      alert.rows[0].id,
      'seen'
    );
    expect(viewed).toMatchObject({ ok: true, confirmed: false });
    let row = await pool.query(
      'SELECT seen_at, confirmed_at, confirmed_action FROM caregiver_alert_confirmations WHERE id=$1',
      [alert.rows[0].id]
    );
    expect(row.rows[0].seen_at).not.toBeNull();
    expect(row.rows[0].confirmed_at).toBeNull();

    let pending = await checkinService.getPendingCaregiverAlerts(pool, caregiverId);
    expect(pending).toHaveLength(0);
    await pool.query(
      "UPDATE caregiver_alert_confirmations SET resent_at=seen_at + interval '1 second' WHERE id=$1",
      [alert.rows[0].id]
    );
    pending = await checkinService.getPendingCaregiverAlerts(pool, caregiverId);
    expect(pending.map((item) => String(item.alertId))).toContain(String(alert.rows[0].id));

    await checkinService.confirmCaregiverAlert(pool, caregiverId, alert.rows[0].id, 'on_my_way');
    row = await pool.query(
      'SELECT confirmed_at, confirmed_action FROM caregiver_alert_confirmations WHERE id=$1',
      [alert.rows[0].id]
    );
    expect(row.rows[0].confirmed_at).not.toBeNull();
    expect(row.rows[0].confirmed_action).toBe('on_my_way');
  });

  test('health alert insertion matches the notifications schema', async () => {
    const patientId = await createUser('health-patient');
    const caregiverId = await createUser('health-caregiver');
    await connectUsers(patientId, caregiverId);
    const connections = await healthAlertService.getActiveConnections(pool, patientId);

    const inserted = await healthAlertService.insertAlertNotifications(pool, connections, {
      type: 'health_alert',
      title: 'Test alert',
      message: 'Please check',
      data: { severity: 'warning' },
    });

    expect(inserted).toBe(1);
    const saved = await pool.query(
      "SELECT message FROM notifications WHERE user_id=$1 AND type='health_alert' ORDER BY id DESC LIMIT 1",
      [caregiverId]
    );
    expect(saved.rows[0].message).toBe('Please check');
  });

  test('wellness UUID alert can be acknowledged after its connection is removed', async () => {
    const patientId = await createUser('alert-patient');
    const caregiverId = await createUser('alert-caregiver');
    const connectionId = await connectUsers(patientId, caregiverId);
    const alert = await pool.query(
      `INSERT INTO caregiver_alerts
         (user_id, caregiver_user_id, connection_id, alert_type, title, message)
       VALUES ($1,$2,$3,'INFO','Contract alert','Contract message') RETURNING id`,
      [patientId, caregiverId, connectionId]
    );

    const removed = await careCircleService.deleteConnection(pool, connectionId, patientId);
    expect(removed.ok).toBe(true);
    const preserved = await pool.query('SELECT connection_id FROM caregiver_alerts WHERE id=$1', [
      alert.rows[0].id,
    ]);
    expect(preserved.rows[0].connection_id).toBeNull();

    let statusCode;
    let responseBody;
    const req = {
      params: { id: alert.rows[0].id },
      user: { id: caregiverId },
      headers: { 'accept-language': 'vi' },
    };
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(body) {
        responseBody = body;
        return this;
      },
    };
    await wellnessController.postAckAlert(pool, req, res);
    expect(statusCode).toBe(200);
    expect(responseBody).toMatchObject({ ok: true, alert: { id: alert.rows[0].id } });
  });

  test('account deletion handles engagement and legacy chat schema safely', async () => {
    const userId = await createUser('delete-account');
    await pool.query('INSERT INTO user_engagement (user_id,event_type) VALUES ($1,$2)', [
      userId,
      'contract_test',
    ]);

    const result = await profileService.deleteAccount(pool, userId);
    expect(result.ok).toBe(true);
    const remaining = await pool.query('SELECT 1 FROM users WHERE id=$1', [userId]);
    expect(remaining.rowCount).toBe(0);
  });

  test('email login returns the stored name and phone number', async () => {
    const userId = await createUser('email-login');
    const email = `contract-${Date.now()}@example.com`;
    const phone = `09${String(Date.now()).slice(-8)}`;
    const password = 'Contract123!';
    const passwordHash = await bcrypt.hash(password, 4);
    await pool.query(
      `UPDATE users
       SET email=$2, phone_number=$3, full_name='Nguyen Contract', password_hash=$4
       WHERE id=$1`,
      [userId, email, phone, passwordHash]
    );

    const result = await authService.loginByEmail(pool, email, password);
    expect(result).toMatchObject({
      ok: true,
      user: {
        id: userId,
        full_name: 'Nguyen Contract',
        phone_number: phone,
      },
    });
  });

  test('profile date of birth remains a date-only value', async () => {
    const userId = await createUser('date-of-birth');
    await pool.query(
      'INSERT INTO user_onboarding_profiles (user_id, date_of_birth) VALUES ($1,$2)',
      [userId, '1960-01-02']
    );

    const result = await profileService.getProfile(pool, userId);
    expect(result.profile.dateOfBirth).toBe('1960-01-02');
  });

  test('a national identifier is encrypted, editable only by its owner, and removed with the account', async () => {
    const userId = await createUser('national-identifier');
    const otherId = await createUser('national-identifier-other');
    const authFor = (id) => `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '1h' })}`;
    const profilePath = '/api/mobile/profile';
    const identifierPath = `${profilePath}/national-identifier`;
    const app = express();
    app.locals.authPool = pool;
    app.use(express.json());
    app.use('/api/mobile', require('../src/routes/mobile.routes')(pool));
    const auth = authFor(userId);
    const number = '000000004237';
    const keyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'asinu-profile-identifier-test-'));
    const environment = {
      HEALTH_FIELD_ENCRYPTION_ENABLED: process.env.HEALTH_FIELD_ENCRYPTION_ENABLED,
      HEALTH_FIELD_KEY_DIRECTORY: process.env.HEALTH_FIELD_KEY_DIRECTORY,
      OPENBAO_KEYRING_ENABLED: process.env.OPENBAO_KEYRING_ENABLED,
    };
    try {
      process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'false';
      process.env.OPENBAO_KEYRING_ENABLED = 'false';
      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: number }).expect(503);
      expect((await pool.query('SELECT 1 FROM user_national_identifiers WHERE user_id = $1', [userId])).rowCount).toBe(0);

      process.env.HEALTH_FIELD_ENCRYPTION_ENABLED = 'true';
      process.env.HEALTH_FIELD_KEY_DIRECTORY = keyDirectory;
      await request(app).put(identifierPath).send({ nationalIdentifier: number }).expect(401);
      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: 123456789012 }).expect(400);
      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: '1234567890123' }).expect(400);
      const original = await request(app).get(profilePath).set('Authorization', auth).expect(200);
      expect(original.body.profile.nationalIdentifierLast4).toBeNull();

      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: number, userId: otherId })
        .expect('Cache-Control', 'private, no-store').expect(200, { ok: true, nationalIdentifierLast4: '4237' });
      const stored = (await pool.query('SELECT encrypted_number, last_four FROM user_national_identifiers WHERE user_id = $1', [userId])).rows[0];
      expect(stored.encrypted_number).toMatch(/^asinu:enc:v1:/);
      expect(require('../src/security/health-field-encryption').decryptHealthField(
        userId, 'user_national_identifiers.encrypted_number', stored.encrypted_number,
      )).toBe(number);
      const saved = await request(app).get(profilePath).set('Authorization', auth).expect('Cache-Control', 'private, no-store').expect(200);
      expect(saved.body.profile.nationalIdentifierLast4).toBe('4237');
      expect(saved.text).not.toContain(number);
      expect(saved.text).not.toContain(stored.encrypted_number);
      const other = await request(app).get(profilePath).set('Authorization', authFor(otherId)).expect(200);
      expect(other.body.profile.nationalIdentifierLast4).toBeNull();
      const basic = await request(app).get(`${profilePath}/basic`).set('Authorization', auth).expect(200);
      expect(basic.body.profile).not.toHaveProperty('nationalIdentifierLast4');

      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: '000000001978' })
        .expect(200, { ok: true, nationalIdentifierLast4: '1978' });
      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: null })
        .expect(200, { ok: true, nationalIdentifierLast4: null });
      const cleared = await request(app).get(profilePath).set('Authorization', auth).expect(200);
      expect(cleared.body.profile.nationalIdentifierLast4).toBeNull();

      await request(app).put(identifierPath).set('Authorization', auth).send({ nationalIdentifier: number }).expect(200);
      await request(app).delete(profilePath).set('Authorization', auth).expect(200);
      expect((await pool.query('SELECT 1 FROM user_national_identifiers WHERE user_id = $1', [userId])).rowCount).toBe(0);
    } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(keyDirectory, { recursive: true, force: true });
    }
  });

  test('concurrent acceptances respect the sender’s Free connection limit', async () => {
    const sender = await createUser('concurrent-invite-sender');
    const first = await createUser('concurrent-invite-first');
    const second = await createUser('concurrent-invite-second');
    const { rows: invites } = await pool.query(
      `INSERT INTO user_connections (requester_id, addressee_id, requested_by, status)
       VALUES ($1,$2,$1,'pending'), ($1,$3,$1,'pending') RETURNING id, addressee_id`,
      [sender, first, second]
    );
    const accepted = await Promise.all(invites.map(row =>
      careCircleService.acceptInvitation(pool, row.id, row.addressee_id)
    ));
    expect(accepted.filter(result => result.ok)).toHaveLength(1);
    expect(accepted.find(result => !result.ok)).toMatchObject({ code: 'CARE_CIRCLE_LIMIT', statusCode: 403 });
    expect((await pool.query(
      "SELECT id FROM user_connections WHERE requester_id=$1 AND status='accepted'", [sender]
    )).rowCount).toBe(1);
  });

  test('an invitation sent by an An Tam account is rechecked after the sender expires', async () => {
    const sender = await createUser('expiring-invite-sender');
    const initial = await createUser('expiring-invite-connected');
    const addressee = await createUser('expiring-invite-pending');
    await connectUsers(sender, initial);
    const { activateHouseholdPlan } = require('../src/services/payment/entitlement.service');
    await activateHouseholdPlan(pool, sender, {
      planCode: 'antam_2', billingPeriod: 'monthly', platform: 'legacy',
      expiresAt: new Date(Date.now() + 86400000),
    });
    const invitation = await careCircleService.createInvitation(pool, sender, { addressee_id: addressee });
    expect(invitation.ok).toBe(true);
    await pool.query("UPDATE subscription_households SET current_period_end=NOW()-INTERVAL '1 minute' WHERE owner_user_id=$1", [sender]);
    expect(await careCircleService.acceptInvitation(pool, invitation.invitation.id, addressee))
      .toMatchObject({ ok: false, code: 'CARE_CIRCLE_LIMIT' });
  });

  test('family Early Signals use directional consent and stop routine alerts after expiry', async () => {
    const owner = await createUser('paid-signal-owner');
    const person = await createUser('paid-signal-member');
    const connectionId = await connectUsers(owner, person);
    const { activateHouseholdPlan } = require('../src/services/payment/entitlement.service');
    const { addProtectedMember } = require('../src/services/payment/household.service');
    const { latest, familyLatest } = require('../src/services/early-signal/early-signal.service');
    const { hasCurrentRecipientPermission } = require('../src/services/notification/notification-dispatch.service');
    await activateHouseholdPlan(pool, owner, {
      planCode: 'antam_2', billingPeriod: 'monthly', platform: 'legacy',
      expiresAt: new Date(Date.now() + 86400000),
    });
    await addProtectedMember(pool, owner, person);
    const createAssessment = async (trigger, severity, redFlag) => (await pool.query(
      `INSERT INTO early_signal_assessments (user_id, requested_by, trigger_type,
         window_start, window_end, input_snapshot, severity, is_red_flag, summary, disclaimer,
         output_snapshot, audit_hash)
       VALUES ($1,$1,$2,CURRENT_DATE-29,CURRENT_DATE,'{}',$3,$4,'Fixture','Fixture','{}','fixture')
       RETURNING id`, [person, trigger, severity, redFlag]
    )).rows[0];
    const assessment = await createAssessment('weekly', 'monitor', false);
    const notification = { user_id: owner, type: 'early_signal', data: {
      assessmentId: String(assessment.id), userId: String(person),
    } };
    await expect(latest(pool, person, owner)).rejects.toMatchObject({ statusCode: 403 });
    expect(await familyLatest(pool, owner)).toEqual([]);
    await careCircleService.updateHealthAccess(pool, connectionId, person, true);
    expect(await latest(pool, person, owner)).toMatchObject({ id: assessment.id });
    expect(await familyLatest(pool, owner)).toHaveLength(1);
    expect(await hasCurrentRecipientPermission(pool, notification)).toBe(true);
    await pool.query("UPDATE subscription_households SET current_period_end=NOW()-INTERVAL '1 minute' WHERE owner_user_id=$1", [owner]);
    expect(await hasCurrentRecipientPermission(pool, notification)).toBe(false);
    await expect(latest(pool, person, owner)).rejects.toMatchObject({ statusCode: 403 });
    expect(await latest(pool, person, person)).toMatchObject({ id: assessment.id });
    const urgent = await createAssessment('manual', 'urgent', true);
    const urgentNotice = { ...notification, data: { ...notification.data, assessmentId: String(urgent.id) } };
    expect(await hasCurrentRecipientPermission(pool, urgentNotice)).toBe(true);
    await pool.query('DELETE FROM user_connections WHERE id=$1', [connectionId]);
    expect(await hasCurrentRecipientPermission(pool, urgentNotice)).toBe(false);
  });

  test('rejected invitation response does not report the deleted row as pending', async () => {
    const requesterId = await createUser('invite-requester');
    const addresseeId = await createUser('invite-addressee');
    const invitation = await pool.query(
      `INSERT INTO user_connections (requester_id, addressee_id, requested_by, status)
       VALUES ($1,$2,$1,'pending') RETURNING id`,
      [requesterId, addresseeId]
    );

    const result = await careCircleService.rejectInvitation(
      pool,
      invitation.rows[0].id,
      addresseeId
    );
    expect(result).toMatchObject({ ok: true, invitation: { status: 'rejected' } });
    const remaining = await pool.query('SELECT 1 FROM user_connections WHERE id=$1', [
      invitation.rows[0].id,
    ]);
    expect(remaining.rowCount).toBe(0);
  });

  test('care circle QR stays fixed and reusable without exposing a user id', async () => {
    const ownerId = await createUser('qr-owner');
    const scannerId = await createUser('qr-scanner');

    const replaced = await careCircleService.createQrToken(pool, ownerId);
    const created = await careCircleService.createQrToken(pool, ownerId);
    expect(created).toEqual(replaced);
    expect(created.token).toHaveLength(43);
    expect(created.value).toContain('asinu-lite://care-circle/scan?token=');
    expect(created.value).toBe(`asinu-lite://care-circle/scan?token=${created.token}`);
    expect(created).not.toHaveProperty('expiresAt');

    const oldCode = await careCircleService.previewQrToken(pool, replaced.token, scannerId);
    expect(oldCode.ok).toBe(true);

    const selfScan = await careCircleService.previewQrToken(pool, created.token, ownerId);
    expect(selfScan).toMatchObject({ ok: false, code: 'CARE_CIRCLE_QR_SELF' });

    const preview = await careCircleService.previewQrToken(pool, created.token, scannerId);
    expect(preview).toMatchObject({
      ok: true,
      preview: { name: 'Contract qr-owner' },
    });

    const invitation = await careCircleService.createInvitationFromQr(pool, scannerId, {
      token: created.token,
      relationship_type: 'Bố',
      role: 'Người thân',
      permissions: {
        can_view_logs: true,
        can_receive_alerts: true,
        can_ack_escalation: true,
      },
    });
    expect(invitation).toMatchObject({
      ok: true,
      invitation: {
        requester_id: scannerId,
        addressee_id: ownerId,
        status: 'pending',
      },
    });

    const reused = await careCircleService.previewQrToken(pool, created.token, scannerId);
    expect(reused).toMatchObject({
      ok: false,
      code: 'CARE_CIRCLE_CONNECTION_EXISTS',
      statusCode: 409,
    });
    const otherScannerId = await createUser('qr-other-scanner');
    const otherPreview = await careCircleService.previewQrToken(pool, created.token, otherScannerId);
    expect(otherPreview.ok).toBe(true);
    expect(await careCircleService.createQrToken(pool, ownerId)).toEqual(created);
  });
});
