/**
 * Payment Controller
 * HTTP handlers for payment endpoints
 */

const { t, getLang } = require('../i18n');
const paymentService = require('../services/payment/payment.service');
const qrErrors = {
  INVALID_PAYMENT_AMOUNT: 'error.payment_amount_invalid',
  INVALID_PAYMENT_IDEMPOTENCY_KEY: 'error.payment_key_invalid',
  PAYMENT_IDEMPOTENCY_CONFLICT: 'error.payment_key_conflict',
};

/**
 * POST /api/payments/qr
 * Create QR code for deposit
 */
async function createQR(pool, req, res) {
  const userId = req.user?.id;
  try {
    const result = await paymentService.createQR(pool, userId, req.body?.amount, req.headers?.['idempotency-key'] ?? null);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res
      .status(err.statusCode || 500)
      .json({ ok: false, error: t(qrErrors[err.code] || 'error.server', getLang(req)), ...(err.code && err.statusCode && { code: err.code }) });
  }
}

/**
 * POST /api/payments/webhook
 * SePay webhook after user transfer
 */
async function handleWebhook(pool, req, res) {
  try {
    const result = await paymentService.handleWebhook(pool, req);
    if (result.ok) return res.status(200).json({ success: true });
    return res.status(result.statusCode || 400).json({ ok: false, success: false, message: result.message });
  } catch (err) {
    return res.status(500).json({ ok: false, error: t('error.server', getLang(req)) });
  }
}

/**
 * GET /api/payments/balance
 * Get user wallet balance
 */
async function getBalance(pool, req, res) {
  try {
    const result = await paymentService.getBalance(pool, req.user.id);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: t('error.server', getLang(req)) });
  }
}

/**
 * GET /api/payments/history
 * Get user transaction history
 */
async function getHistory(pool, req, res) {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.max(1, Math.min(50, parseInt(req.query.limit) || 20));
  try {
    const result = await paymentService.getHistory(pool, req.user.id, { page, limit });
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: t('error.server', getLang(req)) });
  }
}

module.exports = {
  createQR,
  handleWebhook,
  getBalance,
  getHistory,
};
