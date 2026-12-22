require('dotenv').config();
const {
  initSentry,
  sentryRequestHandler,
  sentryErrorHandler,
  captureException,
} = require('./src/lib/sentry');
// Start fatal error monitoring before loading application modules.
initSentry();
const http = require('http');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const logger = require('./src/lib/logger');
const { createPool } = require('./src/lib/db');
const { t, getLang } = require('./src/i18n');
const authRoutes = require('./src/routes/auth.routes');
const mobileRoutes = require('./src/routes/mobile.routes');
const carePulseRoutes = require('./src/routes/carePulse.routes');
const careCircleRoutes = require('./src/routes/careCircle.routes');
const wellnessRoutes = require('./src/routes/wellness.routes');
const healthRoutes = require('./src/routes/health.routes');
const notificationRoutes = require('./src/routes/notifications.routes');
const paymentRoutes = require('./src/routes/payment.routes');
const subscriptionRoutes = require('./src/routes/subscription.routes');
const householdRoutes = require('./src/routes/household.routes');
const earlySignalRoutes = require('./src/routes/early-signal.routes');
const logsRoutes = require('./src/routes/logs.routes');
const iapRoutes = require('./src/routes/iap.routes');
const healthFeedRoutes = require('./src/routes/healthFeed.routes');
const langMiddleware = require('./src/middleware/lang.middleware');
const { createRateLimitStore } = require('./src/middleware/rate-limit-store');
const { getRedis } = require('./src/lib/redis');
const { startScheduler } = require('./src/scheduler');
const { assertCrmIntegrationConfig } = require('./src/services/integrations/crm-event.service');
const { assertIapRuntimeConfig } = require('./src/services/payment/iap.service');
const doctorTaskRoutes = require('./src/routes/doctor-task.routes');
const doctorProfileRoutes = require('./src/routes/doctor-profile.routes');
const doctorE2eeRoutes = require('./src/routes/doctor-e2ee.routes');
const checkinCallRoutes = require('./src/routes/checkin-call.routes');
const checkinCallOpsRoutes = require('./src/routes/checkin-call.ops.routes');
const checkinGiftRoutes = require('./src/routes/checkin-gifts.routes');
const checkinGiftOpsRoutes = require('./src/routes/checkin-gifts.ops.routes');
const { prewarm: prewarmCheckinCallAudio } = require('./src/services/checkin-call/audio.service');
const {
  attachDoctorChatWebSocketServer,
} = require('./src/services/integrations/doctor-chat-realtime');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const path = require('path');
const app = express();
app.set('trust proxy', 1);
assertCrmIntegrationConfig();
assertIapRuntimeConfig();

// Observe error responses without collecting HTTP request payloads.
app.use(sentryRequestHandler());

app.post('/api/payments/webhook', ...paymentRoutes.webhookBodyParsers);

app.use(
  express.json({
    limit: '15mb',
    verify: (req, _res, buffer) => {
      req.rawBody = Buffer.from(buffer);
    },
  })
);
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'script-src': ["'self'"],
        'script-src-attr': ["'none'"],
      },
    },
  })
);
app.use(require('./src/security/json-budget').limitJsonComplexity);
app.use(express.static(path.join(__dirname, 'public')));

// --- OPS HEALTH CHECK ---
// Public endpoints: minimal info to avoid stack fingerprinting
app.get('/api/healthz', async (_req, res) => {
  // Still probe redis so container orchestrators get an accurate liveness signal,
  // but never expose the result to the response body.
  try {
    await getRedis().ping();
  } catch {
    /* ignore */
  }
  res.status(200).json({ status: 'ok' });
});
app.get('/healthz', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Detailed health requires HEALTH_CHECK_TOKEN header (set as env)
app.get('/api/healthz/detailed', async (req, res) => {
  const token = req.headers['x-health-token'];
  if (!process.env.HEALTH_CHECK_TOKEN || token !== process.env.HEALTH_CHECK_TOKEN) {
    return res.status(404).json({ status: 'not_found' });
  }
  let redisOk = false;
  try {
    redisOk = (await getRedis().ping()) === 'PONG';
  } catch {
    /* ignore */
  }
  res.status(200).json({
    status: 'ok',
    redis: redisOk ? 'connected' : 'disconnected',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});
// -------------------------

// General API allowance per IP. Authentication and feature limits are separate.
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3_000,
  message: { ok: false, error: t('error.too_many_requests', getLang(null)) },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore('general'),
  // Skip rate limiting for health checks
  skip: (req) => req.path === '/healthz' || req.path === '/api/healthz',
});

// Stricter rate limiting for auth endpoints (prevent brute force)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50, // 50 auth requests per 15 min
  handler: (req, res) =>
    res.status(429).json({
      ok: false,
      error: t('error.too_many_auth_attempts', getLang(req)),
    }),
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore('auth'),
});

app.use(generalLimiter);
app.use(langMiddleware);

// Postgres connection pool (instrumented with slow-query logging)
require('./src/security/health-field-encryption').assertHealthEncryptionReady();
const pool = createPool({
  connectionString: DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 20), // Tối đa 20 kết nối đồng thời cho tải MVP
  idleTimeoutMillis: 30000, // Đóng kết nối nhàn rỗi sau 30 giây
  connectionTimeoutMillis: 2000, // Ngắt kết nối và báo lỗi sau 2 giây nếu DB nghẽn
});
// Auth middleware checks the persisted token version on this application's DB.
app.locals.authPool = pool;
app.get('/api/readyz', async (_req, res) => {
  try {
    if (!require('./src/security/openbao-keyring.cjs').keyringReady())
      throw new Error('Encryption keys unavailable');
    await pool.query('SELECT 1');
    await getRedis().ping();
    res.status(200).json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

app.use('/api/auth', authLimiter, authRoutes(pool));
app.use('/api/mobile/auth/login', authLimiter);
app.use('/api/mobile', mobileRoutes(pool));
app.use('/api/mobile/gift', checkinGiftRoutes(pool));
app.use('/api/mobile', require('./src/routes/v21.routes')(pool));
app.get('/draw-results/:id', require('./src/services/checkin-gifts/draw.service').publicPage(pool));
app.use('/api/mobile/checkin-call', checkinCallRoutes(pool));
app.use('/api/internal/checkin-call', checkinCallOpsRoutes(pool));
app.use('/api/internal/gifts', checkinGiftOpsRoutes(pool));
app.use('/api/integrations/crm', require('./src/routes/crm-commands.routes')(pool));
app.use('/api/internal', require('./src/routes/v21.ops.routes')(pool));
app.use('/api/care-pulse', carePulseRoutes(pool));
app.use('/api/care-circle', careCircleRoutes(pool));
app.use('/api/wellness', wellnessRoutes(pool));
app.use('/api/health', healthRoutes(pool));
app.use('/api/health-feed', healthFeedRoutes(pool));
app.use('/api/doctor', doctorTaskRoutes(pool));
app.use('/api/doctor', doctorProfileRoutes(pool));
app.use('/api/doctor', doctorE2eeRoutes());
app.use('/api/doctor', require('./src/routes/doctor-ivr.routes')(pool));
app.use('/api/notifications', notificationRoutes(pool));
app.use('/api/payments', paymentRoutes(pool));
app.use('/api/subscriptions', subscriptionRoutes(pool));
app.use('/api/subscription-household', householdRoutes(pool));
app.use('/api/early-signals', earlySignalRoutes(pool));
app.use('/api/logs', logsRoutes(pool));
app.use('/api/iap', iapRoutes(pool));

// Sentry error handler must run BEFORE our custom one
app.use(sentryErrorHandler());

const GLOBAL_ERROR_MESSAGE_KEYS = {
  UNAUTHORIZED: 'error.unauthenticated',
  TOKEN_EXPIRED: 'error.invalid_token',
  VALIDATION_FAILED: 'error.invalid_data',
  INVALID_INPUT: 'error.invalid_data',
  MISSING_FIELD: 'error.invalid_data',
  NOT_FOUND: 'error.resource_not_found',
  CONFLICT: 'error.conflict',
  ALREADY_EXISTS: 'error.conflict',
  RATE_LIMITED: 'error.rate_limited',
  QUOTA_EXCEEDED: 'error.quota_exceeded',
  PAYMENT_FAILED: 'error.payment_failed',
  PAYMENT_NOT_FOUND: 'error.payment_not_found',
  DOCTOR_PAYMENT_UNAVAILABLE: 'doctor.payment_unavailable',
  AMOUNT_MISMATCH: 'error.amount_mismatch',
  AN_TAM_REQUIRED: 'error.an_tam_required',
  INVALID_FILE: 'error.invalid_data',
  FILE_TOO_LARGE: 'error.file_too_large',
  UPSTREAM_FAILED: 'error.service_unavailable',
  SERVICE_UNAVAILABLE: 'error.service_unavailable',
  DOCTOR_AI_INVALID_RESPONSE: 'error.service_unavailable',
  DOCTOR_AI_CITATION_INVALID: 'error.service_unavailable',
  DOCTOR_AI_PROVIDER_UNAVAILABLE: 'error.service_unavailable',
  DOCTOR_AI_SUMMARY_TIMEOUT: 'error.doctor_ai_summary_timeout',
  IVR_CALL_DEVICE_NOT_READY: 'doctor_ivr.call_device_not_ready',
  IVR_GENERATION_FAILED: 'doctor_ivr.generation_failed',
  IVR_GENERATION_TIMEOUT: 'doctor_ivr.generation_timeout',
  IVR_QUESTION_ALREADY_ANSWERED: 'doctor_ivr.question_already_answered',
  IVR_SUPPLEMENT_DURATION_LIMIT: 'doctor_ivr.supplement_duration_limit',
  IVR_INVALID_REPLY_DRAFT: 'doctor_ivr.invalid_reply_draft',
  IVR_REPLY_DRAFT_UNAVAILABLE: 'doctor_ivr.reply_draft_unavailable',
  IVR_PREVIEW_UNAVAILABLE: 'doctor_ivr.preview_unavailable',
  IVR_AUDIO_TOO_SHORT: 'doctor_ivr.audio_too_short',
  AI_CONSENT_REQUIRED: 'error.ai_consent_required',
  AI_CONTEXT_STALE: 'error.conflict',
  AI_CITATION_REQUIRED: 'error.invalid_data',
  CONSULTATION_CONVERSATION_CLOSED: 'doctor.conversation_closed',
  TASK_NOT_MESSAGEABLE: 'doctor.conversation_closed',
  MESSAGE_NOT_FOUND: 'doctor.message_not_found',
  MESSAGE_NOT_OWNED: 'doctor.message_not_owned',
  MESSAGE_ACTION_EXPIRED: 'doctor.message_action_expired',
  MESSAGE_ALREADY_DELETED: 'doctor.message_already_deleted',
  INTERNAL_ERROR: 'error.server',
};

const fallbackErrorCodeForStatus = (statusCode) => {
  const statusCodes = {
    401: 'UNAUTHORIZED',
    403: 'UNAUTHORIZED',
    404: 'NOT_FOUND',
    409: 'CONFLICT',
  };
  if (statusCodes[statusCode]) return statusCodes[statusCode];
  return statusCode >= 400 && statusCode < 500 ? 'INVALID_INPUT' : 'INTERNAL_ERROR';
};

// Global error handler — suppress client-aborted requests and return a
// localized, safe explanation instead of leaking a stack or raw DB error.
app.use((err, req, res, _next) => {
  if (err.type === 'request.aborted' || err.code === 'ECONNRESET') return;
  logger.error('unhandled_error', { err, path: req?.path, method: req?.method });
  if (!res.headersSent) {
    const rawCode = err.code && typeof err.code === 'string' ? err.code : '';
    const statusCode = Number(err.statusCode) || 500;
    const code = Object.prototype.hasOwnProperty.call(GLOBAL_ERROR_MESSAGE_KEYS, rawCode)
      ? rawCode
      : fallbackErrorCodeForStatus(statusCode);
    const key = GLOBAL_ERROR_MESSAGE_KEYS[code] || 'error.server';
    res.status(statusCode).json({
      ok: false,
      error: t(key, getLang(req)),
      code,
    });
  }
});

// Connect Redis then start server
getRedis()
  .connect()
  .catch((err) => {
    logger.warn('redis.connect_failed', { err });
    captureException(err, { component: 'redis', operation: 'connect' });
  });

const server = http.createServer(app);
attachDoctorChatWebSocketServer(server, pool);

server.listen(PORT, () => {
  logger.info('server.listening', { port: PORT });
});

startScheduler(pool);
require('./src/services/doctor-ivr/ivr.worker').startDoctorIvrWorker(pool);
prewarmCheckinCallAudio(pool).catch((err) => {
  logger.error('checkin_call.audio_prewarm_failed', { err });
  captureException(err, { job: 'checkin_audio_prewarm' });
});
