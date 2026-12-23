/**
 * Profile Controller
 * Handles user profile operations
 */

const { t, getLang } = require('../i18n');
const profileService = require('../services/profile/profile.service');
const nationalIdentifiers = require('../services/profile/national-identifier.service');
const passwordService = require('../services/profile/password.service');
const { planDefinition } = require('../services/payment/subscription-catalog');
const { uploadAvatar } = require('../services/media/cloudinary.service');

async function changePassword(pool, req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ ok: false, error: t('error.password_invalid', getLang(req)) });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ ok: false, error: t('error.password_too_short', getLang(req)) });
  }
  if (newPassword === currentPassword) {
    return res
      .status(400)
      .json({ ok: false, error: t('error.password_same_as_old', getLang(req)) });
  }

  const outcome = await passwordService.changePassword(
    pool,
    req.user.id,
    currentPassword,
    newPassword
  );
  if (outcome === 'PASSWORD_NOT_SET') {
    return res.status(400).json({ ok: false, error: t('error.password_not_set', getLang(req)) });
  }
  if (outcome === 'CURRENT_PASSWORD_WRONG') {
    return res
      .status(401)
      .json({ ok: false, error: t('error.password_current_wrong', getLang(req)) });
  }

  return res
    .status(200)
    .json({ ok: true, token: outcome.token, message: t('success.password_changed', getLang(req)) });
}

async function getProfile(pool, req, res) {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }

  const result = await profileService.getProfile(pool, req.user.id);

  if (!result.ok) {
    const statusCode = result.statusCode || 500;
    return res.status(statusCode).json(result);
  }

  return res.status(200).json(result);
}

async function updateNationalIdentifier(pool, req, res) {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }

  const result = await nationalIdentifiers.updateNationalIdentifier(pool, req.user.id, req.body?.nationalIdentifier);
  if (!result.ok) {
    return res.status(result.statusCode).json({ ok: false, error: t(result.errorKey, getLang(req)) });
  }
  return res.status(200).json(result);
}

async function updateProfile(pool, req, res) {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }

  const {
    name,
    phone,
    address,
    dateOfBirth,
    gender,
    heightCm,
    weightKg,
    bloodType,
    chronicDiseases,
    language,
  } = req.body || {};
  const result = await profileService.updateProfile(pool, req.user.id, {
    name,
    phone,
    address,
    dateOfBirth,
    gender,
    heightCm,
    weightKg,
    bloodType,
    chronicDiseases,
    language,
  });

  if (!result.ok) {
    return res.status(result.statusCode || 500).json(result);
  }

  return res.status(200).json(result);
}

async function uploadAvatarHandler(pool, req, res) {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }
  if (!req.file?.buffer) {
    return res.status(400).json({ ok: false, error: t('error.no_image_uploaded', getLang(req)) });
  }

  try {
    const uploaded = await uploadAvatar(req.file.buffer, req.user.id);
    const result = await profileService.updateAvatar(pool, req.user.id, uploaded.secureUrl);

    if (!result.ok) {
      return res.status(result.statusCode || 500).json(result);
    }

    return res.status(200).json({
      ok: true,
      profile: result.profile,
      avatar: {
        url: uploaded.secureUrl,
        publicId: uploaded.publicId,
        width: uploaded.width,
        height: uploaded.height,
        format: uploaded.format,
      },
    });
  } catch (error) {
    if (error?.code === 'CLOUDINARY_NOT_CONFIGURED') {
      return res.status(503).json({
        ok: false,
        error: t('error.avatar_upload_not_configured', getLang(req)),
        code: error.code,
      });
    }
    console.error('[uploadAvatar] failed:', { code: error?.code, message: error?.message });
    return res.status(502).json({
      ok: false,
      error: t('error.avatar_upload_failed', getLang(req)),
      code: 'AVATAR_UPLOAD_FAILED',
    });
  }
}

async function deleteAccount(pool, req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }

  const result = await profileService.deleteAccount(pool, req.user.id);

  if (result.code === 'WALLET_BALANCE_OUTSTANDING') {
    return res.status(409).json({ ...result, error: t('error.wallet_balance_outstanding', getLang(req)) });
  }
  if (!result.ok) {
    return res.status(500).json(result);
  }

  return res.status(200).json(result);
}

async function updatePushToken(pool, req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }

  const {
    push_token,
    fcm_token,
    voip_token,
    voip_environment,
    clear_voip_token,
    clear_push_tokens,
  } = req.body || {};

  if (
    !push_token &&
    !fcm_token &&
    !voip_token &&
    clear_voip_token !== true &&
    clear_push_tokens !== true
  ) {
    return res.status(400).json({ ok: false, error: t('error.push_token_required', getLang(req)) });
  }
  if (voip_token && !['sandbox', 'production'].includes(voip_environment)) {
    return res
      .status(400)
      .json({ ok: false, error: t('error.invalid_voip_environment', getLang(req)) });
  }

  const result = await profileService.updatePushToken(
    pool,
    req.user.id,
    push_token,
    fcm_token,
    voip_token,
    voip_environment,
    clear_voip_token === true,
    clear_push_tokens === true
  );

  if (!result.ok) {
    return res.status(500).json(result);
  }

  return res.status(200).json({ ok: true, message: t('success.push_token_updated', getLang(req)) });
}

async function clearPushToken(pool, req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }
  await profileService.clearPushToken(pool, req.user.id);
  return res.status(200).json({ ok: true });
}

async function getBasicProfile(pool, req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ ok: false, error: t('error.unauthenticated', getLang(req)) });
  }
  const result = await profileService.getBasicProfile(pool, req.user.id);
  if (!result.ok) {
    return res.status(result.statusCode || 500).json(result);
  }
  return res.status(200).json(result);
}

function envBool(name, fallback) {
  const raw = process.env[name];
  return raw == null ? fallback : ['true', '1', 'yes', 'on'].includes(raw.toLowerCase());
}

function mobileAppearanceHandler(_req, res) {
  return res.set('Cache-Control', 'no-store').json({
    christmas_theme: { enabled: envBool('CHRISTMAS_THEME_ENABLED', false) },
  });
}

async function featureFlagsHandler(pool, req, res) {
  res.set('Cache-Control', 'private, no-store');
  let plan = planDefinition('free');
  try {
    const { planCode } = await require('../services/payment/subscription.service').getStatus(
      pool,
      req.user?.id
    );
    plan = planDefinition(planCode);
  } catch {}

  const chatbotEnabled = envBool('CHATBOT_ENABLED', true);

  return res.json({
    // Legacy keys — keep so older FE builds don't break.
    FEATURE_MOOD_TRACKER: false,
    FEATURE_JOURNAL: false,
    FEATURE_AUDIO: false,
    FEATURE_DAILY_CHECKIN: true,
    FEATURE_AI_FEED: false,
    FEATURE_AI_CHAT: chatbotEnabled,

    // New structured payload (MVP audit FIX #1 + #6).
    chatbot: {
      enabled: chatbotEnabled,
      available: chatbotEnabled,
      daily_limit: null,
      unlimited: true,
    },
    care_circle: {
      enabled: envBool('CARE_CIRCLE_ENABLED', true),
      connection_limit: plan.connectionLimit,
      caregiver_alert_enabled: envBool('CAREGIVER_ALERT_ENABLED', true),
      caregiver_view_logs_enabled: envBool('CAREGIVER_VIEW_LOGS_ENABLED', true),
      caregiver_ack_enabled: envBool('CAREGIVER_ACK_ENABLED', true),
    },
    // Check-in flow selector (MVP audit lỗi 7). FE currently calls
    // /checkin/start + /checkin/triage (the AI-driven flow). The
    // backend also exposes /checkin/script/* which is 0 AI calls per
    // check-in — much cheaper. The full FE migration is tracked
    // separately; this flag lets us A/B test once the FE picker lands.
    checkin: {
      mode: (process.env.CHECKIN_MODE || 'ai').toLowerCase() === 'script' ? 'script' : 'ai',
    },
    christmas_theme: { enabled: envBool('CHRISTMAS_THEME_ENABLED', false) },
    tier: plan.code === 'free' ? 'free' : 'antam',
    plan_code: plan.code,
  });
}

module.exports = {
  getProfile,
  getBasicProfile,
  updateProfile,
  updateNationalIdentifier,
  uploadAvatarHandler,
  deleteAccount,
  updatePushToken,
  clearPushToken,
  featureFlagsHandler,
  mobileAppearanceHandler,
  changePassword,
};
