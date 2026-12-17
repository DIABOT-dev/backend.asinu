const { createHash } = require('node:crypto');

const { sepayId, vndAmount, payee, bankedTime, samePayee } = require('./sepay-input');

function sepayTransfer(body, reference, config) {
  const id = sepayId(body.id);
  const amount = vndAmount(body.transferAmount);
  const bankedAt = bankedTime(body.transactionDate);
  const recipient = payee(body.accountNumber, body.gateway);
  if (!id || !amount || !bankedAt || !recipient || body.transferType !== 'in') return null;
  if (body.referenceCode != null && (typeof body.referenceCode !== 'string' || body.referenceCode.length > 128)) return null;
  // A subaccount identifies a receiving VA only under the configured parent account.
  const virtualRecipient = samePayee(config.virtualAccountParent, recipient)
    ? payee(body.subAccount, body.gateway) : null;
  const bankReference = body.referenceCode?.trim() || null;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([reference, recipient, amount, bankedAt.toISOString(), bankReference]))
    .digest('hex');
  return { id, amount, bankedAt, recipient, virtualRecipient, fingerprint, reference: bankReference };
}

const matchesTransferRecipient = (expected, transfer) =>
  samePayee(expected, transfer.recipient) || samePayee(expected, transfer.virtualRecipient);

async function recordedTransferResult(db, transfer) {
  const { rows: [recorded] } = await db.query(
    'SELECT provider, transfer_fingerprint, sepay_gateway FROM processed_webhooks WHERE webhook_id = $1', [transfer.id]
  );
  return !recorded || recorded.provider !== 'sepay' ||
    (recorded.sepay_gateway && recorded.transfer_fingerprint !== transfer.fingerprint)
    ? { ok: false, statusCode: 409, message: 'sepay_transaction_conflict' }
    : { ok: true, message: 'duplicate_ignored' };
}

const claimTransfer = (db, transfer) => db.query(
  `INSERT INTO processed_webhooks (webhook_id, provider, transfer_fingerprint, sepay_gateway, sepay_account)
   VALUES ($1, 'sepay', $2, $3, $4)
   ON CONFLICT (webhook_id) DO NOTHING RETURNING webhook_id`,
  [transfer.id, transfer.fingerprint, transfer.recipient.bank, transfer.recipient.account]
);

async function postBankReceipt(db, transfer, paymentId, legacySubscriptionId = null) {
  await db.query(
    `INSERT INTO vnd_payment_journal (transaction_id, payment_id, kind, debit_account, credit_account, amount_vnd, legacy_subscription_id)
     VALUES ($1, $2, 'bank_receipt', 'sepay_bank', 'sepay_clearing', $3, $4)`,
    [transfer.id, paymentId, transfer.amount, legacySubscriptionId]
  );
}

async function allocateReceipt(db, transfer, paymentId, walletUserId = null) {
  const account = walletUserId === null ? 'consultation_advances' : `wallet:${walletUserId}`;
  const kind = walletUserId === null ? 'consultation_advance' : 'wallet_credit';
  await db.query(
    `INSERT INTO vnd_payment_journal
       (transaction_id, payment_id, kind, debit_account, credit_account, amount_vnd, wallet_adjustment_user_id)
     VALUES ($1, $2, $3, 'sepay_clearing', $4, $5, $6)`,
    [transfer.id, paymentId, kind, account, transfer.amount, walletUserId]
  );
}

async function storeTransferReceipt(db, transfer, { scope, state, paymentId = null, legacySubscriptionId = null }) {
  await db.query(
    `INSERT INTO sepay_transfer_receipts
      (transaction_id, payment_id, received_vnd, banked_at, bank_reference, scope, state, legacy_subscription_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [transfer.id, paymentId, transfer.amount, transfer.bankedAt, transfer.reference, scope, state, legacySubscriptionId]
  );
  await postBankReceipt(db, transfer, paymentId, legacySubscriptionId);
}

async function recordUnallocatedTransfer(pool, transfer, configuredPayee, options) {
  if (!matchesTransferRecipient(configuredPayee, transfer))
    return { ok: false, statusCode: 400, message: 'invalid_sepay_recipient' };
  return withSePayTransfer(pool, transfer, async (db) => {
    await storeTransferReceipt(db, transfer, options);
    return { ok: true, message: options.state };
  });
}

async function withSePayTransfer(pool, transfer, work) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const claim = await claimTransfer(db, transfer);
    const result = claim.rowCount ? await work(db) : await recordedTransferResult(db, transfer);
    await db.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

module.exports = {
  sepayTransfer, matchesTransferRecipient, postBankReceipt, allocateReceipt,
  storeTransferReceipt, recordUnallocatedTransfer, withSePayTransfer,
};
