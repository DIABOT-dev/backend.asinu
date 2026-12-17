const { enqueueCrmEvent } = require('../integrations/crm-event.service');
const { withSePayTransfer, storeTransferReceipt, allocateReceipt, matchesTransferRecipient } = require('./sepay-receipt');
const { beforeOrder, bankTimeInFuture, paymentQrPayee } = require('./sepay-input');

function classifyTransfer(payment, owner, transfer) {
  if (!payment) return 'payment_not_found';
  if (payment.status === 'completed') return 'extra_transfer';
  if (!owner) return 'account_closed';
  if (payment.status !== 'pending') return 'payment_closed';
  if (Number(payment.amount) !== transfer.amount) return 'amount_mismatch';
  if (beforeOrder(transfer.bankedAt, payment.created_at) || bankTimeInFuture(transfer.bankedAt) ||
      transfer.bankedAt >= payment.expires_at)
    return 'outside_payment_window';
  return 'matched';
}

async function captureWalletTransfer(pool, transfer, parsed, configuredPayee) {
  const { userId, orderCode } = parsed;
  const { amount } = transfer;
  return withSePayTransfer(pool, transfer, async (db) => {
    // Account closure takes the same user lock before detaching payments.
    const { rows: [owner] } = await db.query(
      'SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId]
    );
    const { rows: [payment] } = await db.query(
      `SELECT id, amount, status, qr_url, created_at, expires_at FROM payments
       WHERE order_code = $1 AND payer_id = $2 AND consultation_task_id IS NULL FOR UPDATE`,
      [orderCode, userId]
    );
    const matchesOrder = payment && matchesTransferRecipient(paymentQrPayee(payment.qr_url), transfer);
    if (!matchesOrder && !matchesTransferRecipient(configuredPayee, transfer))
      return { ok: false, statusCode: 400, message: 'invalid_wallet_recipient' };

    const state = payment && !matchesOrder ? 'recipient_mismatch' : classifyTransfer(payment, owner, transfer);
    await storeTransferReceipt(db, transfer, { scope: 'wallet', state, paymentId: payment?.id });
    let balance;
    if (state === 'matched') {
      await allocateReceipt(db, transfer, payment.id, userId);
      const { rows } = await db.query(
        `UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2
         RETURNING wallet_balance, push_token, language_preference`, [amount, userId]
      );
      if (!rows[0]) throw new Error('Payment owner is unavailable');
      balance = rows[0];
      await db.query(
        `UPDATE payments SET status = 'completed', completed_at = $2, sepay_transaction_id = $3 WHERE id = $1`,
        [payment.id, transfer.bankedAt, transfer.id]
      );
      await enqueueCrmEvent(db, 'payment.completed', {
        user_id: String(userId),
        external_ref: orderCode,
        transaction_id: transfer.id,
        provider: 'sepay',
        status: 'completed',
        amount_minor: amount,
        currency: 'VND',
        paid_at: transfer.bankedAt.toISOString(),
        state: 'paid',
        payer_user_id: String(userId),
        beneficiary_user_id: String(userId),
        is_gift: false,
        txn_type: 'wallet_topup',
      }, { event_id: `payment.completed:${orderCode}`, strict: true });
    }
    return { ok: true, message: state === 'matched' ? 'completed' : state, balance };
  });
}

module.exports = { captureWalletTransfer };
