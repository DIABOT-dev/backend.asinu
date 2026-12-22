const { createHmac, createPrivateKey, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');

const sessionLifetime = 60;
const b64Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const patientId = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const httpsOrigin = z.url({ protocol: /^https$/u }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
});

const realmSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  address: httpsOrigin,
  public_key: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  issuer: z.string().regex(/^[a-zA-Z0-9]{1,64}$/u),
  key_version: z.number().int().nonnegative(),
  signing_secret: b64Key,
});

const profileSchema = z.strictObject({
  identity_key: b64Key,
  matrix: z.strictObject({
    origin: httpsOrigin,
    server_name: z.hostname(),
    issuer: z.string().min(1).max(128),
    audience: z.string().min(1).max(128),
    signing_key: z.string().min(1).max(12000),
  }),
  recovery: z.strictObject({
    realms: z.array(realmSchema).min(2).max(10),
    threshold: z.number().int().min(2),
    loopback_test_realms: z.boolean().default(false),
  }),
  rooms: z.array(z.strictObject({
    tenant_id: z.string().min(1).max(120),
    task_id: z.string().min(1).max(160),
    patient_id: patientId,
    doctor_ref: z.uuid(),
    doctor_lifecycle_ref: z.string().min(1).max(160),
    room_id: z.string().min(2).max(255).regex(/^![A-Za-z0-9_:+.-]+$/u),
  })).default([]),
});

const actorSchema = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('patient'), id: patientId }),
  z.strictObject({ role: z.literal('doctor'), id: z.uuid(), tenantId: z.string().min(1).max(128) }),
]);

function asKey(encoded) {
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encoded) {
    throw new Error('Invalid E2EE key encoding');
  }
  return key;
}

function createDoctorE2eeSessionIssuer(value) {
  const { matrix, identity_key: identityKey, recovery, rooms } = profileSchema.parse(value);
  const identitySecret = asKey(identityKey);
  const matrixSigningKey = createPrivateKey(matrix.signing_key);
  if (matrixSigningKey.asymmetricKeyType !== 'rsa' || matrixSigningKey.asymmetricKeyDetails.modulusLength < 2048) {
    throw new Error('Matrix JWT signing requires an RSA key of at least 2048 bits');
  }

  const realmIds = new Set(recovery.realms.map(({ id }) => id));
  const softwareRealms = recovery.realms.filter(({ public_key: publicKey }) => !publicKey).length;
  const loopback = (address) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname);
  const testRealms = recovery.loopback_test_realms &&
    process.env.NODE_ENV !== 'production' &&
    loopback(matrix.origin) &&
    recovery.realms.every(({ address }) => loopback(address));
  if (
    realmIds.size !== recovery.realms.length ||
    recovery.threshold > realmIds.size ||
    (recovery.threshold <= softwareRealms && !testRealms) ||
    (recovery.loopback_test_realms && !testRealms)
  ) {
    throw new Error('E2EE recovery requires distinct realms and a hardware realm in every recovery quorum');
  }
  const recoveryConfig = {
    realms: recovery.realms.map(({ id, address, public_key: publicKey }) => ({
      id, address, ...(publicKey ? { public_key: publicKey } : {}),
    })),
    register_threshold: recovery.threshold,
    recover_threshold: recovery.threshold,
    pin_hashing_mode: 'Standard2019',
  };
  const signingSecrets = recovery.realms.map(({ signing_secret: secret }) => asKey(secret));

  const roomKey = (tenantId, taskId) => JSON.stringify([tenantId, taskId]);
  const roomsByTask = new Map(rooms.map((room) => [roomKey(room.tenant_id, room.task_id), room]));
  if (roomsByTask.size !== rooms.length || new Set(rooms.map(({ room_id }) => room_id)).size !== rooms.length) {
    throw new Error('Each E2EE consultation requires its own Matrix room');
  }
  // The initial allowlist is for isolated consultation fixtures. A production room
  // needs lifecycle-driven membership and write revocation in the homeserver.
  if (rooms.length && process.env.NODE_ENV === 'production') {
    throw new Error('Static E2EE consultation rooms are unavailable in production');
  }

  const subjectForActor = (actor) => {
    const input = actorSchema.parse(actor);
    const namespace = input.role === 'doctor' ? input.tenantId : '';
    const identifier = createHmac('sha256', identitySecret)
      .update(JSON.stringify([input.role, namespace, input.id]))
      .digest('hex');
    return `asinu_${identifier}`;
  };
  const userIdForSubject = (subject) => `@${subject}:${matrix.server_name}`;
  const issue = (actor) => {
    const subject = subjectForActor(actor);
    const matrixToken = jwt.sign({}, matrixSigningKey, {
      algorithm: 'RS256', issuer: matrix.issuer, audience: matrix.audience,
      subject, jwtid: randomUUID(), expiresIn: sessionLifetime,
    });
    const recoveryTokens = Object.fromEntries(recovery.realms.map((realm, index) => [
      realm.id,
      jwt.sign({ scope: 'user' }, signingSecrets[index], {
        algorithm: 'HS256', issuer: realm.issuer, audience: realm.id,
        keyid: `${realm.issuer}:${realm.key_version}`, subject,
        jwtid: randomUUID(), expiresIn: sessionLifetime,
      }),
    ]));
    return {
      matrix: { base_url: matrix.origin, user_id: userIdForSubject(subject), login_token: matrixToken },
      recovery: { config: recoveryConfig, tokens: recoveryTokens },
      expires_in: sessionLifetime,
    };
  };
  issue.roomForTask = (tenantId, taskId) => roomsByTask.get(roomKey(tenantId, taskId));
  issue.userIdForActor = (actor) => userIdForSubject(subjectForActor(actor));
  return issue;
}

function loadDoctorE2eeSessionIssuer(path = process.env.DOCTOR_E2EE_CONFIG_FILE) {
  if (!path) return null;
  try {
    return createDoctorE2eeSessionIssuer(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    // Do not surface parsers' error payloads because the input contains keys.
    throw new Error('Invalid Doctor E2EE session configuration');
  }
}

let configuredIssuer;
function getDoctorE2eeSessionIssuer() {
  if (configuredIssuer === undefined) configuredIssuer = loadDoctorE2eeSessionIssuer();
  return configuredIssuer;
}

function assertLegacyDoctorChatWriteAllowed(tenantId, taskId) {
  if (getDoctorE2eeSessionIssuer()?.roomForTask(tenantId, taskId)) {
    const error = new Error('This consultation requires an end-to-end encrypted chat client.');
    error.statusCode = 409;
    error.code = 'DOCTOR_E2EE_REQUIRED';
    throw error;
  }
}

module.exports = {
  createDoctorE2eeSessionIssuer,
  loadDoctorE2eeSessionIssuer,
  getDoctorE2eeSessionIssuer,
  assertLegacyDoctorChatWriteAllowed,
};
