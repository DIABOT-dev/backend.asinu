'use strict';

async function enqueueVerifiedConsultationReceipts(pool, scope) {
  const match = scope ? 'AND p.consultation_task_id=$1 AND p.consultation_tenant_id=$2' : '';
  return pool.query(`
    INSERT INTO doctor_task_outbox (event_id, idempotency_key, tenant_id, payload)
    SELECT item.event_id, item.event_id, p.consultation_tenant_id,
           jsonb_build_object('event_type', 'doctor.consultation.payment_verified',
             'tenant_id', p.consultation_tenant_id, 'task_id', p.consultation_task_id,
             'receipt_id', r.transaction_id, 'received_vnd', r.received_vnd::text)
      FROM payments p
      JOIN doctor_consultation_payment_receipts r ON r.payment_id = p.id AND r.state = 'matched'
      JOIN vnd_payment_journal j ON j.transaction_id = r.transaction_id AND j.payment_id = p.id
        AND j.kind = 'consultation_advance' AND j.amount_vnd = r.received_vnd
      CROSS JOIN LATERAL (SELECT 'doctor.consultation.payment_verified:' || p.id AS event_id) item
     WHERE p.status = 'completed' AND p.consultation_task_id IS NOT NULL
       ${match}
       AND EXISTS (SELECT 1 FROM doctor_task_lifecycle_events e
                    WHERE e.tenant_id = p.consultation_tenant_id AND e.task_id = p.consultation_task_id
                      AND e.app_user_id = p.payer_id AND e.status IN ('accepted', 'started', 'completed'))
       AND NOT EXISTS (SELECT 1 FROM doctor_task_outbox o WHERE o.event_id = item.event_id)
     ORDER BY p.id
     LIMIT 100
    ON CONFLICT DO NOTHING`, scope ? [scope.taskId, scope.tenantId] : []);
}

module.exports = { enqueueVerifiedConsultationReceipts };
