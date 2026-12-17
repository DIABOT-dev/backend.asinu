/**
 * Payment Service — SePay QR
 *
 * Flow:
 *  1. createQR  → sinh order_code, lưu payments (pending), trả về qr_url
 *  2. handleWebhook → SePay gọi vào, validate, cộng wallet_balance, mark completed
 *  3. getBalance / getHistory → truy vấn thông tin ví
 */

const crypto = require('crypto');
const subscriptionService = require('./subscription.service');
const { t } = require('../../i18n');
const { sendAndSave } = require('../notification/basic.notification.service');
const { captureWalletTransfer } = require('./wallet-topup.service');
const { recordConsultationTransfer } = require('./consultation-sepay.service');
const {
  sepayTransfer, matchesTransferRecipient, withSePayTransfer, storeTransferReceipt, recordUnallocatedTransfer,
} = require('./sepay-receipt');
const {
  MAX_ORDER_VND, vndAmount, sepayConfiguration, sepayRequestAuthenticated, paymentReference,
  paymentQrPayee, beforeOrder, bankTimeInFuture,
} = require('./sepay-input');

// ─── Helpers ────────────────────────────────────────────────────

function generateOrderCode() {
  return crypto.randomUUID().replace(/-/g, '');
}

/**
 * Mô tả giao dịch nhúng vào QR:
 *   asinupay{userId}order{orderCode}
 * SePay sẽ trả về chuỗi này trong content của webhook.
 */
function buildDescription(userId, orderCode) {
  return `asinupay${userId}order${orderCode}`;
}

// ─── createQR ───────────────────────────────────────────────────

/**
 * Tạo QR nạp tiền cho user.
 * @param {object} pool  - pg Pool
 * @param {number} userId
 * @param {number} amount - VND
 * @returns {{ orderCode, qrUrl }}
 */
async function createQR(pool, userId, inputAmount, key = null) {
  const amount = vndAmount(inputAmount, 1000, MAX_ORDER_VND);
  if (amount === null) {
    throw Object.assign(new Error('Invalid amount in whole VND'), { statusCode: 400, code: 'INVALID_PAYMENT_AMOUNT' });
  }
  if (key !== null && (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key))) {
    throw Object.assign(new Error('Invalid idempotency key'), {
      statusCode: 400,
      code: 'INVALID_PAYMENT_IDEMPOTENCY_KEY',
    });
  }
  const { account, bank, recipient, apiKey, signingSecret } = sepayConfiguration();
  if (!recipient || (!apiKey && !signingSecret)) {
    // A retry can still return a previously issued QR when checkout is paused.
    const existing = key === null ? null : await readIssuedQr(pool, userId, key);
    if (existing) return formatPaymentQr(existing, userId, amount);
    throw Object.assign(new Error('SePay checkout is unavailable'), {
      statusCode: 503, code: 'PAYMENT_UNAVAILABLE',
    });
  }
  const orderCode = generateOrderCode();
  const description = buildDescription(userId, orderCode);
  const qr = new URL('https://qr.sepay.vn/img');
  qr.search = new URLSearchParams({ acc: account, bank, amount: String(amount), des: description });
  const insert = await pool.query(
    `INSERT INTO payments (order_code, user_id, amount, qr_url, status, expires_at, idempotency_key)
     SELECT $1, id, $3, $4, 'pending', NOW() + INTERVAL '5 minutes', $5
     FROM users WHERE id = $2 AND deleted_at IS NULL FOR SHARE
     ON CONFLICT (payer_id, idempotency_key) DO NOTHING
     RETURNING order_code, qr_url, amount, status, expires_at`,
    [orderCode, userId, amount, qr.href, key]
  );
  // After a competing insert commits, a new statement sees the original QR.
  const payment = insert.rows[0] || (key === null ? null : await readIssuedQr(pool, userId, key));
  if (!payment) throw Object.assign(new Error('Payment owner is unavailable'), { statusCode: 404 });
  return formatPaymentQr(payment, userId, amount);
}

async function readIssuedQr(pool, userId, key) {
  const { rows } = await pool.query(
    `SELECT order_code, qr_url, amount, status, expires_at
       FROM payments WHERE payer_id = $1 AND user_id = $1 AND idempotency_key = $2`,
    [userId, key]
  );
  return rows[0];
}

function formatPaymentQr(payment, userId, amount) {
  if (Number(payment.amount) !== amount) {
    throw Object.assign(new Error('The payment key already identifies a different amount.'), {
      statusCode: 409,
      code: 'PAYMENT_IDEMPOTENCY_CONFLICT',
    });
  }
  return {
    ...payment,
    amount,
    description: buildDescription(userId, payment.order_code),
  };
}

// ─── handleWebhook ──────────────────────────────────────────────

/**
 * Xử lý webhook từ SePay sau khi user chuyển tiền.
 * SePay gửi POST với header: Authorization: Apikey {SEPAY_API_KEY}
 */
async function handleWebhook(pool, req) {
  const config = sepayConfiguration();
  if (!sepayRequestAuthenticated(req, config))
    return { ok: false, statusCode: 401, message: t('error.unauthorized') };

  const body = req.body;
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      (body.transferType !== 'in' && body.transferType !== 'out'))
    return { ok: false, statusCode: 400, message: 'invalid_sepay_transfer' };
  if (body.transferType === 'out') return { ok: true, message: 'ignored' };
  if (typeof body.content !== 'string' || body.content.length > 8192 ||
      (body.code != null && (typeof body.code !== 'string' || body.code.length > 128)))
    return { ok: false, statusCode: 400, message: 'invalid_sepay_reference' };
  const parsed = paymentReference(body);
  const transfer = sepayTransfer(body, parsed, config);
  if (!transfer) return { ok: false, statusCode: 400, message: 'invalid_sepay_transfer' };
  if (!parsed) return { ok: true, message: 'ignored' };
  if (parsed.type === 'review') {
    return recordUnallocatedTransfer(pool, transfer, config.recipient, { scope: 'unknown', state: parsed.reason });
  }
  if (parsed.type === 'consultation')
    return recordConsultationTransfer(pool, transfer, parsed.orderCode, config.recipient);
  if (parsed.type === 'legacy_subscription')
    return recordLegacySubscription(pool, transfer, parsed, config.recipient);

  const result = await captureWalletTransfer(pool, transfer, parsed, config.recipient);
  if (!result.balance) return result;
  const { userId, orderCode } = parsed;
  const { balance } = result;
  const transferAmount = transfer.amount;
  const lang = balance.language_preference || 'vi';
  const numberLocale = lang === 'en' ? 'en-US' : 'vi-VN';
  sendAndSave(
    pool,
    { id: userId, push_token: balance.push_token },
    'wallet_topup_success',
    t('push.wallet_topup_title', lang),
    t('push.wallet_topup_body', lang, {
      amount: transferAmount.toLocaleString(numberLocale),
      balance: Number(balance.wallet_balance).toLocaleString(numberLocale),
    }),
    { amount: String(transferAmount), balance: String(balance.wallet_balance), orderCode }
  ).catch(() => {});
  return { ok: true, message: 'completed', userId, orderCode, amount: transferAmount };
}

async function recordLegacySubscription(pool, transfer, { userId, orderCode }, configuredPayee) {
  const result = await withSePayTransfer(pool, transfer, async (db) => {
    const { rows: [owner] } = await db.query(
      'SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId]
    );
    const { rows: [subscription] } = await db.query(
      `SELECT * FROM subscriptions WHERE original_user_id = $1 AND order_code = $2 FOR UPDATE`, [userId, orderCode]
    );
    const matchesOrder = subscription && matchesTransferRecipient(paymentQrPayee(subscription.qr_url), transfer);
    if (!matchesOrder && !matchesTransferRecipient(configuredPayee, transfer))
      return { ok: false, statusCode: 400, message: 'invalid_subscription_recipient' };

    let state = 'matched';
    if (!subscription) state = 'payment_not_found';
    else if (!matchesOrder) state = 'recipient_mismatch';
    else if (subscription.status === 'completed') state = 'extra_transfer';
    else if (!owner) state = 'account_closed';
    else if (subscription.status !== 'pending') state = 'payment_closed';
    else if (Number(subscription.amount) !== transfer.amount) state = 'amount_mismatch';
    else if (beforeOrder(transfer.bankedAt, subscription.created_at) || bankTimeInFuture(transfer.bankedAt) ||
        transfer.bankedAt >= subscription.qr_expires_at) state = 'outside_payment_window';

    await storeTransferReceipt(db, transfer, { scope: 'legacy_subscription', state, legacySubscriptionId: subscription?.id });
    if (state !== 'matched') return { ok: true, message: state };

    const activated = await subscriptionService.activateSubscription(db, userId, subscription, transfer);
    return { ok: true, message: 'subscription_activated', activated };
  });
  if (!result.activated) return result;
  subscriptionService.notifyLegacyActivated(pool, userId, orderCode, result.activated).catch(() => {});
  return { ok: true, message: result.message };
}

// ─── getBalance ─────────────────────────────────────────────────

async function getBalance(pool, userId) {
  const { rows } = await pool.query(`SELECT wallet_balance FROM users WHERE id = $1`, [userId]);
  return { balance: Number(rows[0]?.wallet_balance ?? 0) };
}

// ─── getHistory ─────────────────────────────────────────────────

async function getHistory(pool, userId, { page = 1, limit = 20 } = {}) {
  const offset = (page - 1) * limit;

  const { rows } = await pool.query(
    `SELECT id, order_code, amount, status, qr_url, expires_at, created_at, completed_at
     FROM payments
     WHERE user_id = $1 AND consultation_task_id IS NULL
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  const { rows: countRows } = await pool.query(`SELECT COUNT(*) FROM payments WHERE user_id = $1 AND consultation_task_id IS NULL`, [
    userId,
  ]);

  return {
    payments: rows.map((row) => ({
      ...row,
      description: buildDescription(userId, row.order_code),
    })),
    total: Number(countRows[0].count),
    page,
    limit,
  };
}

module.exports = { createQR, handleWebhook, getBalance, getHistory };
