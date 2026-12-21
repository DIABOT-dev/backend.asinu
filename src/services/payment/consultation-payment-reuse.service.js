'use strict';

async function reserveConsultationPaymentReuse(db, userId, tenantId, taskId) {
  const hasExistingReuse = async () => {
    const { rows: [existing] } = await db.query(
      `SELECT r.tenant_id, p.user_id
         FROM doctor_paid_consultation_reuses r JOIN payments p ON p.id = r.payment_id
        WHERE r.task_id = $1`,
      [taskId]
    );
    if (!existing) return false;
    if (existing.tenant_id !== tenantId || existing.user_id !== Number(userId)) {
      throw Object.assign(new Error('The consultation id belongs to another request.'), {
        statusCode: 409,
        code: 'DOCTOR_TASK_IDEMPOTENCY_CONFLICT',
      });
    }
    return true;
  };
  if (await hasExistingReuse()) return true;

  // A task with a QR or a committed outbox already has a financial path.
  const { rowCount } = await db.query(
    `INSERT INTO doctor_paid_consultation_reuses (task_id, tenant_id, payment_id)
     SELECT $1, $2, p.id
       FROM doctor_reusable_consultation_payments available JOIN payments p ON p.id = available.payment_id
      WHERE available.user_id = $3
        AND NOT EXISTS (SELECT 1 FROM payments issued WHERE issued.consultation_task_id = $1)
        AND NOT EXISTS (SELECT 1 FROM doctor_task_outbox o WHERE o.event_id = 'doctor.task.requested:' || $1)
      ORDER BY available.completed_at, p.id
      LIMIT 1 FOR UPDATE OF p SKIP LOCKED
     ON CONFLICT DO NOTHING`,
    [taskId, tenantId, userId]
  );
  return rowCount === 1 || await hasExistingReuse();
}

async function settleConsultationPaymentReuse(pool, userId, tenantId, taskId, status) {
  if (!['accepted', 'started', 'completed', 'expired'].includes(status)) return;
  await pool.query(
    `UPDATE doctor_paid_consultation_reuses r
        SET state = CASE WHEN $4 = 'expired' THEN 'released' ELSE 'consumed' END, settled_at = NOW()
       FROM payments p
      WHERE r.payment_id = p.id AND r.task_id = $1 AND r.tenant_id = $2 AND p.user_id = $3
        AND r.state = 'reserved'
        AND ($4 <> 'expired' OR NOT EXISTS (
          SELECT 1 FROM doctor_task_lifecycle_events e
           WHERE e.task_id = $1 AND e.tenant_id = $2 AND e.app_user_id = $3
             AND e.status IN ('accepted', 'started', 'completed')
        ))`,
    [taskId, tenantId, userId, status]
  );
}

async function reservePaidConsultationRetry(db, userId, tenantId, sourceTaskId, taskId) {
  const { rows: [existing] } = await db.query(
    `SELECT retry.task_id, retry.tenant_id, retry.retry_next_attempt_at, retry.state
       FROM doctor_paid_consultation_reuses retry JOIN payments p ON p.id = retry.payment_id
      WHERE retry.retry_source_task_id = $1 AND retry.retry_source_tenant_id = $2 AND p.user_id = $3`,
    [sourceTaskId, tenantId, userId]
  );
  if (existing) return { retry: existing };

  const { rows: [payment] } = await db.query(
    `SELECT p.id, previous.task_id IS NULL OR previous.state = 'released' AS source_reusable
       FROM payments p
       LEFT JOIN doctor_paid_consultation_reuses previous
         ON previous.payment_id = p.id AND previous.task_id = $1 AND previous.tenant_id = $2
      WHERE p.user_id = $3 AND p.status = 'completed'
        AND (p.consultation_task_id = $1 OR previous.task_id IS NOT NULL)
      FOR UPDATE OF p`,
    [sourceTaskId, tenantId, userId]
  );
  if (!payment) return { unpaid: true };
  if (!payment.source_reusable) return {};

  const { rows: [retry] } = await db.query(
    `INSERT INTO doctor_paid_consultation_reuses
       (task_id, tenant_id, payment_id, retry_source_task_id, retry_source_tenant_id, retry_next_attempt_at)
     SELECT $1, $2, available.payment_id, $3, $2, NOW()
       FROM doctor_reusable_consultation_payments available WHERE available.payment_id = $4
     ON CONFLICT DO NOTHING
     RETURNING task_id, tenant_id, retry_next_attempt_at, state`,
    [taskId, tenantId, sourceTaskId, payment.id]
  );
  return { retry };
}

module.exports = {
  reserveConsultationPaymentReuse, settleConsultationPaymentReuse, reservePaidConsultationRetry,
};
