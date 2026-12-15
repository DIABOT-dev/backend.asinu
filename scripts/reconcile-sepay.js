'use strict';

const { readFileSync } = require('node:fs');
const { Client } = require('pg');
const { databaseOptions } = require('../src/lib/database-options');
const { sepayId, bankedTime, payee, samePayee } = require('../src/services/payment/sepay-input');

function paymentTransfers(statement) {
  if (!Array.isArray(statement?.transactions)) throw new Error('Expected SePay API transaction-list JSON.');
  const transfers = new Map();
  for (const row of statement.transactions) {
    const content = [row.code, row.transaction_content].join(' ');
    if (!/asinupay|asinudr|asinusub/i.test(content)) continue;
    const amount = /^(\d+)(?:\.0+)?$/.exec(String(row.amount_in));
    const id = sepayId(row.id);
    if (!amount || !id)
      throw new Error('Invalid ID or VND amount in SePay statement.');
    const amountVnd = BigInt(amount[1]).toString();
    if (amountVnd === '0') continue;
    const recipient = payee(row.account_number, row.bank_brand_name);
    const bankedAt = bankedTime(row.transaction_date);
    if (!recipient || !bankedAt) throw new Error('A SePay statement transfer is missing bank, account or timestamp.');
    const evidence = { amountVnd, recipient, bankedAt };
    const previous = transfers.get(id);
    if (previous && (previous.amountVnd !== amountVnd || !samePayee(previous.recipient, recipient) ||
        previous.bankedAt.getTime() !== bankedAt.getTime())) throw new Error('Conflicting data for a SePay ID.');
    transfers.set(id, evidence);
  }
  return transfers;
}

async function reconcileSePay(db, statement) {
  const transfers = paymentTransfers(statement);
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout = '15s'");
    const { rows } = await db.query(
      `WITH receipts AS (
         SELECT transaction_id, received_vnd, state, payment_id, banked_at, scope
           FROM sepay_transfer_receipts WHERE transaction_id = ANY($1)
         UNION ALL
         SELECT transaction_id, received_vnd, state, payment_id, banked_at, 'consultation'
           FROM doctor_consultation_payment_receipts WHERE transaction_id = ANY($1)
       )
       SELECT r.transaction_id, r.received_vnd::text, r.state, r.banked_at,
              j.amount_vnd::text AS journal_vnd, webhook.sepay_gateway, webhook.sepay_account,
              CASE WHEN r.scope = 'consultation' AND r.state = 'matched' THEN
                CASE WHEN o.status = 'sent' THEN 'sent'
                     WHEN d.cancelled_at IS NOT NULL OR p.user_id IS NULL THEN 'dispatch_cancelled'
                     WHEN o.status = 'dead' THEN 'dispatch_failed'
                     WHEN o.event_id IS NOT NULL OR (d.sealed_request IS NOT NULL AND d.dispatched_at IS NULL)
                       THEN 'dispatch_pending'
                     ELSE 'dispatch_missing' END
              END AS consultation_delivery
         FROM receipts r LEFT JOIN vnd_payment_journal j ON j.transaction_id = r.transaction_id AND j.kind = 'bank_receipt'
         LEFT JOIN processed_webhooks webhook ON webhook.webhook_id = r.transaction_id
         LEFT JOIN payments p ON p.id = r.payment_id
         LEFT JOIN doctor_paid_checkout_drafts d ON d.payment_id = r.payment_id
         LEFT JOIN doctor_task_outbox o ON o.event_id = 'doctor.task.requested:' || p.consultation_task_id`,
      [[...transfers.keys()]]
    );
    const dbTransfers = new Map(rows.map((row) => [row.transaction_id, row]));
    const differences = [];
    let pendingConsultations = 0;
    for (const [transactionId, { amountVnd, recipient, bankedAt }] of transfers) {
      const receipt = dbTransfers.get(transactionId);
      let state = receipt?.state ?? 'receipt_missing';
      if (receipt) {
        const recordedPayee = payee(receipt.sepay_account, receipt.sepay_gateway);
        if (receipt.received_vnd !== amountVnd || receipt.journal_vnd !== amountVnd) state = 'amount_or_journal_mismatch';
        else if (!recordedPayee) state = 'unverified_recipient';
        else if (!samePayee(recordedPayee, recipient) || receipt.banked_at.getTime() !== bankedAt.getTime())
          state = 'bank_details_mismatch';
        else if (['dispatch_cancelled', 'dispatch_failed', 'dispatch_missing'].includes(receipt.consultation_delivery))
          state = receipt.consultation_delivery;
        else if (receipt.consultation_delivery === 'dispatch_pending') pendingConsultations++;
      }
      if (state !== 'matched') {
        differences.push({
          transactionId, bankVnd: amountVnd, receiptVnd: receipt?.received_vnd ?? null,
          journalVnd: receipt?.journal_vnd ?? null, state,
        });
      }
    }
    const { rows: [wallets] } = await db.query(
      `WITH ledger AS (
         SELECT wallet_adjustment_user_id AS user_id,
                SUM(CASE WHEN credit_account = 'wallet:' || wallet_adjustment_user_id THEN amount_vnd ELSE -amount_vnd END) AS balance
         FROM vnd_payment_journal WHERE wallet_adjustment_user_id IS NOT NULL GROUP BY wallet_adjustment_user_id
       ) SELECT COUNT(*)::int AS mismatched_wallets FROM users u LEFT JOIN ledger l ON l.user_id = u.id
         WHERE u.wallet_balance <> COALESCE(l.balance, 0)`
    );
    return { statementTransfers: transfers.size, matching: transfers.size - differences.length, pendingConsultations, ...wallets, differences };
  } finally {
    await db.query('ROLLBACK');
  }
}

async function main() {
  if (!process.env.DATABASE_URL || !process.argv[2])
    throw new Error('Usage: DATABASE_URL=<read-only database connection> node scripts/reconcile-sepay.js statement.json');
  const statement = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const db = new Client(databaseOptions(process.env.DATABASE_URL));
  await db.connect();
  try {
    const report = await reconcileSePay(db, statement);
    console.log(JSON.stringify(report, null, 2));
    if (report.differences.length || report.mismatched_wallets) process.exitCode = 2;
  } finally {
    await db.end();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { reconcileSePay };
