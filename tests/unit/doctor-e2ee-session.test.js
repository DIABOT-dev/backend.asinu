const { createHmac, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const patientAuthSecret = randomBytes(32).toString('base64url');
const doctorIntegrationSecret = randomBytes(32).toString('base64url');
const doctorRef = randomUUID();
const tenantId = 'clinic-fixture';

process.env.JWT_SECRET = patientAuthSecret;
process.env.DOCTOR_ASINU_INTEGRATION_SECRET = doctorIntegrationSecret;
process.env.DOCTOR_ALLOWED_TENANT_IDS = tenantId;

const doctorE2eeRoutes = require('../../src/routes/doctor-e2ee.routes');
const {
  createDoctorE2eeSessionIssuer,
  loadDoctorE2eeSessionIssuer,
} = require('../../src/services/integrations/doctor-e2ee-session.service');

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const config = {
  identity_key: randomBytes(32).toString('base64url'),
  matrix: {
    origin: 'https://matrix.example.org',
    server_name: 'matrix.example.org',
    issuer: 'https://api.example.org',
    audience: 'asinu-matrix',
    signing_key: keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  },
  recovery: {
    threshold: 2,
    realms: ['first', 'second'].map((name) => ({
      id: randomBytes(16).toString('hex'),
      address: `https://${name}.example.org`,
      public_key: randomBytes(32).toString('hex'),
      issuer: 'asinu',
      key_version: 1,
      signing_secret: randomBytes(32).toString('base64url'),
    })),
  },
};
const issuer = createDoctorE2eeSessionIssuer(config);

function appWithIssuer(issuer, taskDoctorRef = doctorRef) {
  const app = express();
  app.locals.authPool = {
    query: jest.fn(async (sql) => {
      if (sql.includes('doctor_task_outbox')) return { rows: [{ app_user_id: '42' }] };
      if (sql.includes('doctor_task_lifecycle_events')) {
        return { rows: [{ doctor_ref: taskDoctorRef, status: 'in_progress' }] };
      }
      return { rows: [{ auth_token_version: 1 }] };
    }),
  };
  app.use(express.json());
  app.use('/api/doctor', doctorE2eeRoutes(issuer));
  app.use((error, _req, res, _next) => {
    res.status(error.statusCode ?? 500).json({ code: error.code });
  });
  return app;
}

test('issues short-lived service credentials for the same identity across devices', () => {
  const doctor = { role: 'doctor', id: doctorRef, tenantId };
  const first = issuer(doctor);
  const second = issuer(doctor);
  const matrix = jwt.verify(first.matrix.login_token, keyPair.publicKey, {
    algorithms: ['RS256'],
    issuer: config.matrix.issuer,
    audience: config.matrix.audience,
  });
  expect(first.matrix.user_id).toBe(`@${matrix.sub}:${config.matrix.server_name}`);
  expect(matrix.exp - matrix.iat).toBe(first.expires_in);
  expect(first.matrix.user_id).toBe(second.matrix.user_id);
  expect(first.matrix.login_token).not.toBe(second.matrix.login_token);
  expect(issuer({ ...doctor, tenantId: 'another-clinic' }).matrix.user_id).not.toBe(first.matrix.user_id);
  expect(issuer({ role: 'patient', id: '42' }).matrix.user_id).not.toBe(first.matrix.user_id);

  for (const realm of config.recovery.realms) {
    const token = first.recovery.tokens[realm.id];
    const claims = jwt.verify(token, Buffer.from(realm.signing_secret, 'base64url'), {
      algorithms: ['HS256'],
      issuer: realm.issuer,
      audience: realm.id,
      subject: matrix.sub,
    });
    expect(claims.scope).toBe('user');
    expect(claims.exp - claims.iat).toBe(first.expires_in);
    expect(jwt.decode(token, { complete: true }).header.kid).toBe(`${realm.issuer}:${realm.key_version}`);
    expect(JSON.stringify(first)).not.toContain(realm.signing_secret);
  }
  expect(JSON.stringify(first)).not.toContain(config.identity_key);
});

test('only the current consultation participants receive the same encrypted room', async () => {
  const room = {
    tenant_id: tenantId,
    task_id: 'local-fixture',
    patient_id: '42',
    doctor_ref: doctorRef,
    doctor_lifecycle_ref: doctorRef,
    room_id: '!example-room:matrix.example.org',
  };
  const boundIssuer = createDoctorE2eeSessionIssuer({ ...config, rooms: [room] });
  const actor = (id) => `Bearer ${jwt.sign({ id, auth_version: 1 }, patientAuthSecret, { expiresIn: 60 })}`;
  const path = `/api/doctor/e2ee/tasks/${room.task_id}/session`;
  const app = appWithIssuer(boundIssuer);
  const patient = await request(app).post(path).set('Authorization', actor(42)).send({ tenant_id: tenantId })
    .expect('Cache-Control', 'private, no-store').expect(200);
  expect(patient.body.data).toMatchObject({
    mode: 'encrypted',
    room_id: room.room_id,
    can_send: true,
    peer_user_id: boundIssuer.userIdForActor({ role: 'doctor', id: doctorRef, tenantId }),
  });
  await request(app).post(path).set('Authorization', actor(43)).send({ tenant_id: tenantId }).expect(403);
  await request(appWithIssuer(boundIssuer, randomUUID())).post(path).set('Authorization', actor(42))
    .send({ tenant_id: tenantId }).expect(403);
  const body = { tenant_id: tenantId, task_id: room.task_id, doctor_ref: doctorRef, app_user_id: '42' };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', doctorIntegrationSecret)
    .update(`${timestamp}.${JSON.stringify(body)}`).digest('hex');
  const doctor = await request(app).post('/api/doctor/e2ee/doctor-task-session')
    .set('x-doctor-timestamp', timestamp).set('x-doctor-signature', signature).send(body).expect(200);
  expect(doctor.body.data).toMatchObject({
    mode: 'encrypted',
    room_id: room.room_id,
    peer_user_id: patient.body.data.matrix.user_id,
  });
  await request(app).post('/api/doctor/e2ee/tasks/legacy-case/session')
    .set('Authorization', actor(42)).send({ tenant_id: tenantId })
    .expect(200, { ok: true, data: { mode: 'legacy' } });
});

test('requires independent realms and hardware participation in the recovery quorum', () => {
  const withoutHardware = config.recovery.realms.map(({ public_key, ...realm }) => realm);
  expect(() =>
    createDoctorE2eeSessionIssuer({ ...config, recovery: { threshold: 2, realms: withoutHardware } })
  ).toThrow(/hardware realm/);
  expect(() =>
    createDoctorE2eeSessionIssuer({
      ...config,
      recovery: { threshold: 2, realms: [config.recovery.realms[0], config.recovery.realms[0]] },
    })
  ).toThrow(/distinct realms/);
  expect(() =>
    createDoctorE2eeSessionIssuer({ ...config, matrix: { ...config.matrix, origin: 'http://matrix.example.org' } })
  ).toThrow();
  expect(loadDoctorE2eeSessionIssuer('')).toBeNull();
});

test('patient credentials follow the authenticated account and current session', async () => {
  const app = appWithIssuer(issuer);
  const path = '/api/doctor/e2ee/session';
  const currentToken = jwt.sign({ id: 42, auth_version: 1 }, patientAuthSecret, { expiresIn: 60 });
  const revokedToken = jwt.sign({ id: 42, auth_version: 0 }, patientAuthSecret, { expiresIn: 60 });
  await request(app).post(path).expect('Cache-Control', 'private, no-store').expect(401);
  await request(app).post(path).set('Authorization', `Bearer ${revokedToken}`).expect(401);
  await request(app).post(path).set('Authorization', `Bearer ${currentToken}`).send({ id: 43 }).expect(400);

  const reply = await request(app).post(path).set('Authorization', `Bearer ${currentToken}`)
    .expect('Cache-Control', 'private, no-store').expect(200);
  expect(reply.body.data.matrix.user_id).toBe(issuer({ role: 'patient', id: '42' }).matrix.user_id);

  await request(appWithIssuer(null)).post(path).set('Authorization', `Bearer ${currentToken}`)
    .expect('Cache-Control', 'private, no-store').expect(503, { ok: false, code: 'DOCTOR_E2EE_UNAVAILABLE' });
});

test('doctor credentials require the signed integration and an allowed tenant', async () => {
  const app = appWithIssuer(issuer);
  const path = '/api/doctor/e2ee/doctor-session';
  const body = { tenant_id: tenantId, doctor_ref: doctorRef };
  const sendSigned = (body) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', doctorIntegrationSecret)
      .update(`${timestamp}.${JSON.stringify(body)}`)
      .digest('hex');
    return request(app).post(path).set('x-doctor-timestamp', timestamp).set('x-doctor-signature', signature).send(body);
  };
  await request(app).post(path).send(body).expect('Cache-Control', 'private, no-store').expect(401);
  await sendSigned({ ...body, tenant_id: 'another-clinic' }).expect(403);
  const reply = await sendSigned(body).expect('Cache-Control', 'private, no-store').expect(200);
  expect(reply.body.data.matrix.user_id).toBe(issuer({ role: 'doctor', id: doctorRef, tenantId }).matrix.user_id);
});
