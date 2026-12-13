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
const { emitCrmEventAsync } = require('../integrations/crm-event.service');
const { consultationOrderCode, recordConsultationTransfer } = require('./consultation-sepay.service');

const WEBHOOK_MAX_AGE_MS = 15 * 60 * 1000; // 15 minutes — reject older webhooks

const SEPAY_ACCOUNT = process.env.SEPAY_ACCOUNT_NUMBER;
const SEPAY_BANK = process.env.SEPAY_BANK_CODE;
const SEPAY_API_KEY = process.env.SEPAY_API_KEY;

// Timing-safe comparison to defeat timing attacks against the API key.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPayload(body) {
  try {
    const json = JSON.stringify(body || {});
    return crypto.createHash('sha256').update(json).digest('hex');
  } catch {
    return null;
  }
}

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

function parseDescription(content) {
  const userMatch = content.match(/asinupay(\d+)/);
  const orderMatch = content.match(/order([a-zA-Z0-9]+)/);
  if (!userMatch || !orderMatch) return null;
  return { userId: Number(userMatch[1]), orderCode: orderMatch[1] };
}

// ─── createQR ───────────────────────────────────────────────────

/**
 * Tạo QR nạp tiền cho user.
 * @param {object} pool  - pg Pool
 * @param {number} userId
 * @param {number} amount - VND
 * @returns {{ orderCode, qrUrl }}
 */
async function createQR(pool, userId, amount) {
  if (!Number.isSafeInteger(amount) || amount < 1000) {
    throw Object.assign(new Error(t('error.min_amount')), { statusCode: 400 });
  }

  const orderCode = generateOrderCode();
  const description = buildDescription(userId, orderCode);
  const qrUrl = `https://qr.sepay.vn/img?acc=${SEPAY_ACCOUNT}&bank=${SEPAY_BANK}&amount=${amount}&des=${description}`;

  const { rows: inserted } = await pool.query(
    `INSERT INTO payments (order_code, user_id, amount, qr_url, status, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', NOW() + INTERVAL '5 minutes')
     RETURNING expires_at`,
    [orderCode, userId, amount, qrUrl]
  );

  return {
    order_code: orderCode,
    qr_url: qrUrl,
    amount,
    description,
    expires_at: inserted[0].expires_at,
  };
}

// ─── handleWebhook ──────────────────────────────────────────────

/**
 * Xử lý webhook từ SePay sau khi user chuyển tiền.
 * SePay gửi POST với header: Authorization: Apikey {SEPAY_API_KEY}
 */
async function handleWebhook(pool, req) {
  // 1. Xác thực API key (timing-safe)
  const authHeader = req.headers['authorization'] || '';
  const incoming = /^Apikey\s+(\S+)\s*$/i.exec(authHeader)?.[1];
  if (!SEPAY_API_KEY || !safeEqual(incoming, SEPAY_API_KEY)) {
    return { ok: false, statusCode: 401, message: t('error.unauthorized') };
  }

  const body = req.body || {};
  const transferAmount = Number(body.transferAmount);
  const content = String(body.content || '');
  if (body.transferType && body.transferType !== 'in') {
    return { ok: true, message: 'ignored' };
  }
  if (!Number.isSafeInteger(transferAmount) || transferAmount <= 0) {
    return { ok: false, statusCode: 400, message: t('error.payment_amount_mismatch') };
  }
  const consultationCode = consultationOrderCode(body);
  if (consultationCode !== null)
    return recordConsultationTransfer(pool, body, consultationCode, transferAmount, hashPayload(body));

  // 2. Timestamp check — reject webhooks older than WEBHOOK_MAX_AGE_MS
  const rawDate = body.transactionDate || body.transaction_date;
  if (rawDate) {
    const txTime = Date.parse(rawDate);
    if (Number.isFinite(txTime) && Date.now() - txTime > WEBHOOK_MAX_AGE_MS) {
      return { ok: false, statusCode: 400, message: 'webhook_too_old' };
    }
  }

  // 3. Idempotency — skip if we've already processed this webhook id
  const webhookId = body.id != null ? String(body.id) : null;
  const db = await pool.connect();
  let payment;
  let balance;
  let parsed;
  try {
    await db.query('BEGIN');
    if (webhookId) {
      const insert = await db.query(
        `INSERT INTO processed_webhooks (webhook_id, provider, payload_hash)
         VALUES ($1, 'sepay', $2)
         ON CONFLICT (webhook_id) DO NOTHING
         RETURNING webhook_id`,
        [webhookId, hashPayload(body)]
      );
      if (insert.rowCount === 0) {
        // Already processed — return 200 so SePay does not retry.
        await db.query('COMMIT');
        return { ok: true, message: 'duplicate_ignored' };
      }
    }

    // 2. Kiểm tra loại giao dịch dựa vào nội dung chuyển khoản
    // asinusub → subscription payment
    if (content.includes('asinusub')) {
      const subParsed = subscriptionService.parseSubDescription(content);
      if (!subParsed) {
        await db.query('ROLLBACK');
        return { ok: true, message: 'ignored' };
      }

      const result = await subscriptionService.activateSubscription(
        db,
        subParsed.userId,
        subParsed.orderCode,
        { transferAmount, deferEffects: true }
      );
      await db.query(result.ok ? 'COMMIT' : 'ROLLBACK');
      if (result.ok)
        subscriptionService
          .notifyLegacyActivated(pool, subParsed.userId, subParsed.orderCode, result)
          .catch(() => {});
      return { ok: result.ok, message: result.ok ? 'subscription_activated' : result.message };
    }

    // 3. Parse mô tả để lấy userId và orderCode (wallet top-up)
    parsed = parseDescription(content);
    if (!parsed) {
      // Không phải giao dịch của Asinu — trả 200 để SePay không retry

      await db.query('ROLLBACK');
      return { ok: true, message: 'ignored' };
    }

    const { userId, orderCode } = parsed;

    // 3. Atomically claim the pending payment (prevents double-credit on webhook retry)
    const { rows } = await db.query(
      `SELECT * FROM payments
     WHERE order_code = $1 AND user_id = $2 AND status = 'pending' AND expires_at > NOW()
       AND consultation_task_id IS NULL
     FOR UPDATE`,
      [orderCode, userId]
    );

    if (!rows.length) {
      await db.query('ROLLBACK');
      return { ok: false, statusCode: 404, message: t('error.payment_not_found') };
    }

    payment = rows[0];

    // 4. Kiểm tra số tiền
    if (Number(payment.amount) !== transferAmount) {
      await db.query(`UPDATE payments SET status = 'failed' WHERE order_code = $1`, [orderCode]);
      await db.query('COMMIT');
      // Thông báo thanh toán thất bại
      notifyPaymentFailed(pool, userId, payment.amount).catch(() => {});
      return { ok: false, statusCode: 400, message: t('error.payment_amount_mismatch') };
    }

    // 5. Cộng wallet
    const { rows: balRows } = await db.query(
      `UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2 RETURNING wallet_balance, push_token, language_preference`,
      [transferAmount, payment.user_id]
    );
    if (!balRows[0]) throw new Error('Payment owner is unavailable');
    balance = balRows[0];
    await db.query(
      `UPDATE payments SET status = 'completed', completed_at = NOW() WHERE order_code = $1`,
      [orderCode]
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
  const userId = Number(payment.user_id);
  const { orderCode } = parsed;

  // Notify wallet topup success (non-blocking)
  if (balance) {
    const u = balance;
    const lang = u.language_preference || 'vi';
    const numberLocale = lang === 'en' ? 'en-US' : 'vi-VN';
    sendAndSave(
      pool,
      { id: userId, push_token: u.push_token },
      'wallet_topup_success',
      t('push.wallet_topup_title', lang),
      t('push.wallet_topup_body', lang, {
        amount: Number(transferAmount).toLocaleString(numberLocale),
        balance: Number(u.wallet_balance).toLocaleString(numberLocale),
      }),
      { amount: String(transferAmount), balance: String(u.wallet_balance), orderCode }
    ).catch(() => {});
  }

  emitCrmEventAsync(
    pool,
    'payment.completed',
    {
      user_id: String(userId),
      external_ref: String(orderCode),
      transaction_id: webhookId,
      provider: 'sepay',
      status: 'completed',
      amount_minor: Number(transferAmount),
      currency: 'VND',
      paid_at: new Date().toISOString(),
      state: 'paid',
      payer_user_id: String(userId),
      beneficiary_user_id: String(userId),
      is_gift: false,
      txn_type: 'wallet_topup',
    },
    { event_id: `payment.completed:${orderCode}` }
  );

  return { ok: true, message: 'completed', userId, amount: transferAmount, orderCode };
}

// Helper: gửi thông báo thanh toán thất bại
async function notifyPaymentFailed(pool, userId, amount) {
  const { rows } = await pool.query(
    `SELECT push_token, language_preference FROM users WHERE id = $1`,
    [userId]
  );
  if (!rows[0]) return;
  const u = rows[0];
  const lang = u.language_preference || 'vi';
  const numberLocale = lang === 'en' ? 'en-US' : 'vi-VN';
  return sendAndSave(
    pool,
    { id: userId, push_token: u.push_token },
    'payment_failed',
    t('push.payment_failed_title', lang),
    t('push.payment_failed_body', lang, { amount: Number(amount).toLocaleString(numberLocale) }),
    { amount: String(amount) }
  );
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
