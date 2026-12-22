const { randomBytes } = require('node:crypto');
const { withSePayTransfer, storeTransferReceipt, postBankReceipt, allocateReceipt, matchesTransferRecipient } = require('./sepay-receipt');
const { sepayConfiguration, paymentQrPayee, beforeOrder, bankTimeInFuture } = require('./sepay-input');

const consultationPrice = 100_000;
const checkoutEnabled = () => process.env.DOCTOR_CONSULTATION_SEPAY_ENABLED === 'true';
const paymentError = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });

function consultationPaymentUnavailable() {
  return paymentError('Consultation payments are unavailable.', 'DOCTOR_PAYMENT_UNAVAILABLE', 503);
}

async function prepareConsultationCheckout(db, userId, tenantId, taskId, allowNew = checkoutEnabled()) {
  const read = () => db.query(
    `SELECT id, user_id, consultation_tenant_id, order_code, status, amount, qr_url
       FROM payments WHERE consultation_task_id = $1 FOR UPDATE`,
    [taskId]
  );
  let payment = (await read()).rows[0];
  if (!payment) {
    if (!allowNew) return null;
    const { account, bank, recipient, apiKey, signingSecret } = sepayConfiguration();
    if (!recipient || (!apiKey && !signingSecret))
      throw consultationPaymentUnavailable();
    const code = `ASINUDR${randomBytes(10).toString('hex').toUpperCase()}`;
    const url = new URL('https://qr.sepay.vn/img');
    url.search = new URLSearchParams({ acc: account, bank, amount: String(consultationPrice), des: code }).toString();
    payment = (await db.query(
      `INSERT INTO payments (order_code, user_id, amount, qr_url, consultation_task_id, consultation_tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (consultation_task_id) DO NOTHING
       RETURNING id, user_id, consultation_tenant_id, order_code, status, amount, qr_url`,
      [code, userId, consultationPrice, url.href, taskId, tenantId]
    )).rows[0] || (await read()).rows[0];
  }
  if (String(payment.user_id) !== String(userId) || payment.consultation_tenant_id !== tenantId)
    throw paymentError('Consultation payment does not match this request.', 'DOCTOR_PAYMENT_SCOPE_CONFLICT', 409);
  return {
    paymentId: payment.id,
    paid: payment.status === 'completed',
    order_code: payment.order_code,
    amount: Number(payment.amount),
    qr_url: payment.qr_url,
  };
}

async function readConsultationPayment(pool, userId, tenantId, taskId) {
  const { rows: [payment] } = await pool.query(
    `SELECT p.status = 'completed' AND d.dispatched_at IS NOT NULL AS confirmed,
            p.status = 'completed' AND d.sealed_request IS NOT NULL
              AND d.wait_for_available_doctor AS waiting_for_doctor,
            d.dispatched_tenant_id AS tenant_id
       FROM payments p LEFT JOIN doctor_paid_checkout_drafts d ON d.payment_id = p.id
      WHERE p.consultation_task_id = $1 AND p.consultation_tenant_id = $2 AND p.user_id = $3`,
    [taskId, tenantId, userId]
  );
  if (!payment) return null;
  return {
    confirmed: payment.confirmed,
    ...(payment.waiting_for_doctor && { waiting_for_doctor: true }),
    ...(payment.tenant_id && payment.tenant_id !== tenantId && { tenant_id: payment.tenant_id }),
  };
}

async function recordConsultationTransfer(pool, transfer, orderCode, configuredPayee) {
  return withSePayTransfer(pool, transfer, async (db) => {
    const { amount } = transfer;
    const { rows: [payment] } = await db.query(
      `SELECT id, user_id, amount, status, created_at, qr_url FROM payments
        WHERE order_code = $1 AND consultation_task_id IS NOT NULL FOR UPDATE`,
      [orderCode]
    );
    const matchesOrder = payment && matchesTransferRecipient(paymentQrPayee(payment.qr_url), transfer);
    if (!matchesOrder) {
      if (!matchesTransferRecipient(configuredPayee, transfer))
        return { ok: false, statusCode: 400, message: 'invalid_consultation_transfer' };
      if (!payment) {
        await storeTransferReceipt(db, transfer, { scope: 'consultation', state: 'payment_not_found' });
        return { ok: true, message: 'payment_not_found' };
      }
    }
    let state = 'matched';
    if (!matchesOrder) state = 'recipient_mismatch';
    else if (beforeOrder(transfer.bankedAt, payment.created_at) || bankTimeInFuture(transfer.bankedAt))
      state = 'outside_payment_window';
    else if (payment.status === 'completed') state = 'extra_transfer';
    else if (!payment.user_id || payment.status !== 'pending') state = 'unavailable_checkout';
    else if (Number(payment.amount) !== amount) state = 'amount_mismatch';
    if (state === 'matched') {
      const { rows: [draft] } = await db.query(
        'SELECT cancelled_at FROM doctor_paid_checkout_drafts WHERE payment_id = $1 FOR UPDATE', [payment.id]
      );
      if (draft?.cancelled_at) state = 'unavailable_checkout';
    }

    await db.query(
      `INSERT INTO doctor_consultation_payment_receipts
        (transaction_id, payment_id, received_vnd, banked_at, state, bank_reference)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [transfer.id, payment.id, amount, transfer.bankedAt, state, transfer.reference]
    );
    await postBankReceipt(db, transfer, payment.id);
    if (state === 'matched') {
      await allocateReceipt(db, transfer, payment.id);
      await db.query("UPDATE payments SET status = 'completed', completed_at = $2, sepay_transaction_id = $3 WHERE id = $1", [payment.id, transfer.bankedAt, transfer.id]);
    }
    return { ok: true, message: state };
  });
}

module.exports = { checkoutEnabled, consultationPaymentUnavailable, consultationPrice, prepareConsultationCheckout, readConsultationPayment, recordConsultationTransfer };
