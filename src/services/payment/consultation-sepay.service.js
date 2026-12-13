const { randomBytes } = require('node:crypto');

const consultationPrice = 100_000;
const checkoutEnabled = () => process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED === 'true';
const paymentError = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });

async function prepareConsultationCheckout(db, userId, tenantId, taskId, allowNew = checkoutEnabled()) {
  const read = () => db.query(
    `SELECT user_id, consultation_tenant_id, order_code, status, amount, qr_url
       FROM payments WHERE consultation_task_id = $1 FOR UPDATE`,
    [taskId]
  );
  let payment = (await read()).rows[0];
  if (!payment) {
    if (!allowNew) return null;
    const account = process.env.SEPAY_ACCOUNT_NUMBER?.trim();
    const bank = process.env.SEPAY_BANK_CODE?.trim();
    if (!account || !bank || !process.env.SEPAY_API_KEY)
      throw paymentError('Consultation payments are unavailable.', 'DOCTOR_PAYMENT_UNAVAILABLE', 503);
    const code = `ASINUDR${randomBytes(10).toString('hex').toUpperCase()}`;
    const url = new URL('https://qr.sepay.vn/img');
    url.search = new URLSearchParams({ acc: account, bank, amount: String(consultationPrice), des: code }).toString();
    payment = (await db.query(
      `INSERT INTO payments (order_code, user_id, amount, qr_url, consultation_task_id, consultation_tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (consultation_task_id) DO NOTHING
       RETURNING user_id, consultation_tenant_id, order_code, status, amount, qr_url`,
      [code, userId, consultationPrice, url.href, taskId, tenantId]
    )).rows[0] || (await read()).rows[0];
  }
  if (String(payment.user_id) !== String(userId) || payment.consultation_tenant_id !== tenantId)
    throw paymentError('Consultation payment does not match this request.', 'DOCTOR_PAYMENT_SCOPE_CONFLICT', 409);
  return {
    paid: payment.status === 'completed',
    order_code: payment.order_code,
    amount: Number(payment.amount),
    qr_url: payment.qr_url,
  };
}

function consultationOrderCode(body) {
  const found = new Set();
  for (const value of [body.code, body.content]) {
    for (const match of String(value || '').matchAll(/(?:^|[^A-Z0-9])(ASINUDR[A-F0-9]{20})(?![A-Z0-9])/gi))
      found.add(match[1].toUpperCase());
  }
  return found.size === 1 ? found.values().next().value : found.size === 0 ? null : '';
}

function sepayBankedAt(value) {
  if (typeof value !== 'string') return null;
  const local = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;
  const raw = local.test(value) ? `${value.replace(' ', 'T')}+07:00` : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw))
    return null;
  const instant = Date.parse(raw);
  return Number.isFinite(instant) ? new Date(instant) : null;
}

// Called only after the main payment webhook's provider authentication.
async function recordConsultationTransfer(pool, body, orderCode, amount, payloadHash) {
  const transactionId = String(body.id ?? '');
  const bankedAt = sepayBankedAt(body.transactionDate || body.transaction_date);
  const account = String(body.accountNumber ?? '').trim();
  if (
    !orderCode || !/^\d{1,24}$/.test(transactionId) ||
    (typeof body.id === 'number' && !Number.isSafeInteger(body.id)) || !bankedAt ||
    !account || body.transferType !== 'in'
  ) return { ok: false, statusCode: 400, message: 'invalid_consultation_transfer' };

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const claim = await db.query(
      `INSERT INTO processed_webhooks (webhook_id, provider, payload_hash) VALUES ($1, 'sepay', $2)
       ON CONFLICT (webhook_id) DO NOTHING RETURNING webhook_id`,
      [transactionId, payloadHash]
    );
    if (!claim.rowCount) {
      await db.query('COMMIT');
      return { ok: true, message: 'duplicate_ignored' };
    }
    const payment = (await db.query(
      `SELECT id, amount, status, created_at, qr_url FROM payments
        WHERE order_code = $1 AND consultation_task_id IS NOT NULL FOR UPDATE`,
      [orderCode]
    )).rows[0];
    if (!payment || bankedAt.getTime() < Math.floor(new Date(payment.created_at).getTime() / 1000) * 1000) {
      await db.query('ROLLBACK');
      return { ok: false, statusCode: 404, message: 'consultation_order_not_found' };
    }
    if (new URL(payment.qr_url).searchParams.get('acc') !== account) {
      await db.query('ROLLBACK');
      return { ok: false, statusCode: 400, message: 'invalid_consultation_transfer' };
    }
    const state = Number(payment.amount) !== amount ? 'amount_mismatch'
      : payment.status === 'completed' ? 'extra_transfer' : 'matched';
    const receipt = await db.query(
      `INSERT INTO doctor_consultation_payment_receipts (transaction_id, payment_id, received_vnd, banked_at, state)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (transaction_id) DO NOTHING RETURNING transaction_id`,
      [transactionId, payment.id, amount, bankedAt, state]
    );
    if (receipt.rowCount && state === 'matched') {
      await db.query("UPDATE payments SET status = 'completed', completed_at = $2 WHERE id = $1", [payment.id, bankedAt]);
    }
    await db.query('COMMIT');
    return { ok: true, message: receipt.rowCount ? state : 'duplicate_ignored' };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

module.exports = { checkoutEnabled, prepareConsultationCheckout, consultationOrderCode, recordConsultationTransfer };
