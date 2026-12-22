'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { encryptHealthField, decryptHealthField } = require('../../security/health-field-encryption');
const logger = require('../../lib/logger');
const { normalizeSpecialty, usesAutomaticConsultationRouting } = require('./doctor-task.policy');
const {
  enqueueDoctorTask, assertDoctorTaskConfig, assertTenantAllowed, stableJson,
  resolveAutomaticConsultationTenant, isConsultationDoctorAvailable,
} = require('./doctor-task.service');
const { enqueueCrmEvent } = require('./crm-event.service');
const { evaluateConsultationScreening } = require('./doctor-screening.service');
const { buildHealthTimeline } = require('../health/health-timeline.service');
const {
  readCompletedCheckin,
  openAttachment,
  sealAttachment,
} = require('./doctor-checkin-attachment.service');
const { t } = require('../../i18n');
const { reserveConsultationCredit } = require('../payment/consultation-credit.service');
const { reserveConsultationPaymentReuse, reservePaidConsultationRetry } = require('../payment/consultation-payment-reuse.service');
const { checkoutEnabled, consultationPrice, consultationPaymentUnavailable, prepareConsultationCheckout } = require('../payment/consultation-sepay.service');
const { insertNotificationRecord, deliverNotification } = require('../notification/notification-dispatch.service');

async function loadPatientProjection(pool, userId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.display_name, u.language_preference,
            u.consent_accepted_at, u.consent_version,
            u.updated_at AS profile_version, p.age AS age_group, p.gender,
            p.birth_year, p.medical_conditions
       FROM users u
       LEFT JOIN user_onboarding_profiles p ON p.user_id = u.id
      WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId]
  );
  return rows[0] || null;
}

function screenPatientIntake(patient, input) {
  if (!input.clinical_intake?.screening_answers) return { kind: 'CONSULTATION_SCREENING_REQUIRED' };
  const assessment = evaluateConsultationScreening(
    {
      summary: input.summary,
      answers: input.clinical_intake.screening_answers,
      locale: input.clinical_intake.screening_locale || 'vi',
    },
    patient
  );
  if (!assessment.isDone) {
    return { kind: 'CONSULTATION_SCREENING_REQUIRED', screening: assessment };
  }
  const record = assessment.recorded_answers
    .map((answer) => `${answer.question}: ${answer.answers.join('; ')}`)
    .join('\n');
  const riskLabel = t(
    `doctor.screening.risk.${assessment.risk_level}`,
    input.clinical_intake.screening_locale || 'vi'
  );
  const summary = `${input.summary.trim()}\n\n${assessment.message}\n${record}\n${riskLabel}`;
  if (summary.length > 5000) {
    const error = new Error('Consultation description is too long.');
    error.statusCode = 400;
    error.code = 'INVALID_SCREENING_ANSWER';
    throw error;
  }
  const emergency = assessment.risk_level === 'emergency';
  const forReview = assessment.advisory !== null;
  return {
    input: {
      ...input,
      summary,
      priority: emergency ? 'urgent' : assessment.risk_level === 'high' ? 'high' : 'normal',
      clinical_intake: { ...input.clinical_intake, ...assessment.intake },
      screening_result: {
        emergency,
        suitable_for_remote_care: forReview ? null : true,
        reason: forReview ? 'consultation_review_requested' : `consultation_screened_${assessment.risk_level}`,
        screened_at: assessment.screened_at,
        screening_version: forReview ? 'consultation-review-v1' : assessment.screening_version,
      },
    },
  };
}

async function enqueueConsultation(db, patient, input, newAttachment) {
  if (usesAutomaticConsultationRouting(input)) input = { ...input, preferred_doctor_id: null };
  const result = await enqueueDoctorTask(db, { user: patient, input });
  if (newAttachment) {
    const saved = await db.query(
      'UPDATE doctor_task_outbox SET checkin_attachment=$2 WHERE event_id=$1 AND checkin_attachment IS NULL',
      [result.event_id, newAttachment]
    );
    if (saved.rowCount !== 1) throw new Error('Could not attach the consented check-in');
  }
  // Queue the CRM service-order projection beside the Doctor task.
  await enqueueCrmEvent(
    db,
    'service.requested',
    {
      user_id: String(patient.id),
      app_user_id: String(patient.id),
      app_order_id: result.task_id,
      tenant_id: input.tenant_id,
      service_code: input.service_code,
      source_channel: input.source_channel,
      specialty: normalizeSpecialty(input.specialty),
      service_flow: input.service_flow,
      priority: input.priority,
      dispatch_owner: 'app',
      credit_state: input.credit_state,
      previous_task_id: input.previous_task_id || null,
      consent_status: 'accepted',
      consent_version: input.consent_version,
      profile_version: patient.profile_version
        ? new Date(patient.profile_version).toISOString()
        : null,
      doctor_ref: input.preferred_doctor_id || null,
      medical_record_ref: input.medical_record_ref || null,
      expires_at: null,
    },
    { event_id: `service.requested:${result.task_id}`, correlation_id: result.task_id }
  );
  return result;
}

async function routeAutomaticConsultation(db, userId, input) {
  if (input.previous_task_id) return { input: { ...input, preferred_doctor_id: null } };
  const { rows: [route] } = await db.query(
    `SELECT consultation_tenant_id AS tenant_id, 0 AS priority
        FROM payments WHERE consultation_task_id=$3 AND user_id=$2::int
     UNION ALL
     SELECT tenant_id, 1 AS priority FROM doctor_task_outbox WHERE event_id=$1
        AND payload->'payload'->>'app_user_id'=$2::text
     ORDER BY priority LIMIT 1`,
    [`doctor.task.requested:${input.task_id}`, String(userId), input.task_id]
  );
  const resolved = route ?? await resolveAutomaticConsultationTenant(input.tenant_id, input.priority);
  assertTenantAllowed(resolved.tenant_id);
  return {
    input: { ...input, tenant_id: resolved.tenant_id, specialty: 'general', preferred_doctor_id: null },
    doctorAvailable: resolved.doctor_available,
  };
}

const draftField = 'doctor_paid_checkout_drafts.sealed_request';

function assertCheckoutDraft(draft, fingerprint) {
  if (draft.request_fingerprint !== fingerprint || draft.cancelled_at)
    throw Object.assign(new Error('The payment already belongs to a different or closed request.'), {
      code: 'DOCTOR_TASK_IDEMPOTENCY_CONFLICT', statusCode: 409,
    });
}

async function reserveCheckoutDraft(db, checkout, patient, input, fingerprint, checkinAttachment) {
  const { rows: [draft] } = await db.query(
    `SELECT request_fingerprint, sealed_request, dispatched_at, dispatched_tenant_id,
            cancelled_at, wait_for_available_doctor
     FROM doctor_paid_checkout_drafts WHERE payment_id = $1 FOR UPDATE`, [checkout.paymentId]
  );
  if (draft) {
    assertCheckoutDraft(draft, fingerprint);
    return draft;
  }
  if (checkout.paid) return null;
  const waitForDoctor = input.auto_assign === true;
  const sealed = encryptHealthField(patient.id, draftField, JSON.stringify({ patient, input, checkinAttachment }));
  await db.query(
    `INSERT INTO doctor_paid_checkout_drafts
       (payment_id, user_id, sealed_request, request_fingerprint, wait_for_available_doctor)
     VALUES ($1,$2,$3,$4,$5)`,
    [checkout.paymentId, patient.id, sealed, fingerprint, waitForDoctor]
  );
  return { sealed_request: sealed, wait_for_available_doctor: waitForDoctor };
}

async function dispatchPaidDraft(db, paymentId, userId, draft, taskId) {
  if (draft.dispatched_at)
    return {
      tenantId: draft.dispatched_tenant_id,
      result: { queued: true, event_id: `doctor.task.requested:${taskId}`, task_id: taskId },
    };
  const { patient, input, checkinAttachment } = JSON.parse(decryptHealthField(userId, draftField, draft.sealed_request));
  let tenantId = input.tenant_id;
  if (draft.wait_for_available_doctor) {
    const route = input.previous_task_id
      ? { tenant_id: tenantId, doctor_available: await isConsultationDoctorAvailable(input) }
      : await resolveAutomaticConsultationTenant(tenantId, input.priority);
    if (!route.doctor_available) {
      await db.query(
        `UPDATE doctor_paid_checkout_drafts SET next_attempt_at = NOW() + INTERVAL '15 seconds' WHERE payment_id = $1`,
        [paymentId]
      );
      return { waitingForDoctor: true };
    }
    tenantId = route.tenant_id;
    assertTenantAllowed(tenantId);
  }
  const result = await enqueueConsultation(db, patient, { ...input, tenant_id: tenantId }, checkinAttachment);
  const type = 'doctor_consultation_payment_confirmed';
  const lang = patient.language_preference === 'en' ? 'en' : 'vi';
  // The locked draft is dispatched once. Its inbox notice and push job commit with the case.
  const notificationId = await insertNotificationRecord(db, {
    userId,
    type,
    title: t('notification.doctor_consultation_payment_title', lang),
    body: t(draft.wait_for_available_doctor
      ? 'notification.doctor_consultation_ready_body'
      : 'notification.doctor_consultation_payment_body', lang),
    data: { type, task_id: taskId, tenant_id: tenantId },
  });
  await db.query(
    `UPDATE doctor_paid_checkout_drafts
        SET dispatched_at = NOW(), sealed_request = NULL, dispatched_tenant_id = $2 WHERE payment_id = $1`,
    [paymentId, tenantId]
  );
  return { result, notificationId, tenantId };
}

function deliverPaymentNotice(pool, notificationId) {
  if (!notificationId) return;
  void deliverNotification(pool, notificationId).catch((error) => {
    logger.warn('doctor_paid_checkout_notification_deferred', { notification_id: notificationId, code: error.code });
  });
}

async function flushPaidConsultationDrafts(pool, limit = 20) {
  await flushPaidCheckoutDrafts(pool, limit);
  await flushPaidConsultationRetries(pool, limit);
}

async function flushPaidCheckoutDrafts(pool, limit) {
  for (let index = 0; index < limit; index++) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const { rows: [draft] } = await db.query(
        `SELECT d.payment_id, d.user_id, d.sealed_request, d.wait_for_available_doctor, p.consultation_task_id
         FROM doctor_paid_checkout_drafts d JOIN payments p ON p.id = d.payment_id
         JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
         WHERE p.status = 'completed' AND d.sealed_request IS NOT NULL AND d.next_attempt_at <= NOW()
         ORDER BY d.next_attempt_at, d.payment_id LIMIT 1
         FOR UPDATE OF p,d SKIP LOCKED FOR KEY SHARE OF u SKIP LOCKED`
      );
      if (!draft) {
        await db.query('COMMIT');
        return;
      }
      await db.query('SAVEPOINT doctor_dispatch');
      let notificationId;
      try {
        ({ notificationId } = await dispatchPaidDraft(db, draft.payment_id, draft.user_id, draft, draft.consultation_task_id));
      } catch (error) {
        await db.query('ROLLBACK TO SAVEPOINT doctor_dispatch');
        await db.query(
          `UPDATE doctor_paid_checkout_drafts SET next_attempt_at = NOW() + INTERVAL '5 minutes' WHERE payment_id = $1`,
          [draft.payment_id]
        );
        logger.warn('doctor_paid_checkout_dispatch_failed', { payment_id: draft.payment_id, code: error.code });
      }
      await db.query('COMMIT');
      deliverPaymentNotice(pool, notificationId);
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
}

async function loadRetryConsultation(db, userId, tenantId, taskId) {
  const { rows: [source] } = await db.query(
    `SELECT o.payload->'payload' AS intake, lifecycle.status
       FROM doctor_task_outbox o
       LEFT JOIN LATERAL (
         SELECT status FROM doctor_task_lifecycle_events
          WHERE tenant_id = $1 AND task_id = $2 AND app_user_id = $3::integer
          ORDER BY occurred_at DESC, created_at DESC LIMIT 1
       ) lifecycle ON TRUE
      WHERE o.event_id = 'doctor.task.requested:' || $2 AND o.tenant_id = $1
        AND o.payload->'payload'->>'app_user_id' = $3::integer::text`,
    [tenantId, taskId, String(userId)]
  );
  return source;
}

async function retryPaidConsultation(pool, userId, tenantId, sourceTaskId) {
  assertTenantAllowed(tenantId);
  const db = await pool.connect();
  let retry;
  try {
    await db.query('BEGIN');
    const { rows: [user] } = await db.query(
      'SELECT consent_accepted_at FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId]
    );
    const source = user && await loadRetryConsultation(db, userId, tenantId, sourceTaskId);
    if (!source) {
      await db.query('ROLLBACK');
      return { kind: 'DOCTOR_TASK_NOT_FOUND' };
    }
    if (source.status !== 'expired') {
      await db.query('ROLLBACK');
      return { kind: 'DOCTOR_PAID_RETRY_UNAVAILABLE' };
    }
    const reserved = await reservePaidConsultationRetry(db, userId, tenantId, sourceTaskId, randomUUID());
    if (reserved.unpaid) {
      await db.query('COMMIT');
      return { kind: 'UNPAID' };
    }
    if (!reserved.retry || !user.consent_accepted_at || !isRetryableIntake(source)) {
      await db.query('ROLLBACK');
      return { kind: 'DOCTOR_PAID_RETRY_UNAVAILABLE' };
    }
    retry = reserved.retry;
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }

  if (retry.retry_next_attempt_at) await flushPaidConsultationRetries(pool, 1, retry.task_id);
  const { rows: [current] } = await pool.query(
    `SELECT r.tenant_id, r.retry_next_attempt_at IS NOT NULL AS waiting_for_doctor,
            o.event_id
       FROM doctor_paid_consultation_reuses r
       JOIN payments p ON p.id = r.payment_id AND p.user_id = $2
       LEFT JOIN doctor_task_outbox o ON o.event_id = 'doctor.task.requested:' || r.task_id
      WHERE r.task_id = $1`,
    [retry.task_id, userId]
  );
  if (!current || (!current.event_id && !current.waiting_for_doctor)) return { kind: 'DOCTOR_PAID_RETRY_UNAVAILABLE' };
  return { kind: 'RETRIED', data: {
    task_id: retry.task_id,
    tenant_id: current.tenant_id,
    waiting_for_doctor: current.waiting_for_doctor,
    event_id: current.event_id,
  } };
}

function isRetryableIntake(source) {
  return source?.status === 'expired' && source.intake?.service_flow === 'clinical' &&
    source.intake.clinical_intake?.emergency_confirmation === true &&
    Boolean(source.intake.legal_screening && source.intake.summary);
}

async function dispatchPaidConsultationRetry(db, retry, background) {
  const patient = await loadPatientProjection(db, retry.user_id);
  const source = await loadRetryConsultation(db, retry.user_id, retry.retry_source_tenant_id, retry.retry_source_task_id);
  if (!patient?.consent_accepted_at || !isRetryableIntake(source)) {
    await db.query(
      `UPDATE doctor_paid_consultation_reuses SET retry_next_attempt_at = NULL, state = 'released', settled_at = NOW()
        WHERE task_id = $1`, [retry.task_id]
    );
    return;
  }
  const intake = source.intake;
  const route = await resolveAutomaticConsultationTenant(retry.retry_source_tenant_id, intake.priority, intake.specialty);
  if (!route.doctor_available) {
    await db.query(
      `UPDATE doctor_paid_consultation_reuses SET retry_next_attempt_at = NOW() + INTERVAL '15 seconds'
        WHERE task_id = $1`, [retry.task_id]
    );
    return;
  }

  await enqueueConsultation(db, patient, {
    task_id: retry.task_id,
    tenant_id: route.tenant_id,
    summary: intake.summary,
    clinical_intake: intake.clinical_intake,
    screening_result: intake.legal_screening,
    consent_version: patient.consent_version || intake.consent.version,
    service_code: intake.service_code,
    source_channel: 'asinu-mobile',
    specialty: intake.specialty,
    priority: intake.priority,
    service_flow: intake.service_flow,
    medical_record_ref: intake.medical_record_ref,
    credit_state: 'none',
  });
  await db.query(
    `UPDATE doctor_paid_consultation_reuses SET tenant_id = $2, retry_next_attempt_at = NULL WHERE task_id = $1`,
    [retry.task_id, route.tenant_id]
  );
  if (!background && !retry.waited_for_doctor) return;
  const type = 'doctor_consultation_retry_ready';
  const lang = patient.language_preference === 'en' ? 'en' : 'vi';
  return insertNotificationRecord(db, {
    userId: retry.user_id,
    type,
    title: t('notification.doctor_consultation_retry_title', lang),
    body: t('notification.doctor_consultation_retry_body', lang),
    data: { type, task_id: retry.task_id, tenant_id: route.tenant_id },
  });
}

async function flushPaidConsultationRetries(pool, limit, taskId = null) {
  for (let index = 0; index < limit; index++) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const { rows: [retry] } = await db.query(
        `SELECT r.task_id, r.retry_source_tenant_id, r.retry_source_task_id, p.user_id,
                r.retry_next_attempt_at > r.created_at AS waited_for_doctor
           FROM doctor_paid_consultation_reuses r JOIN payments p ON p.id = r.payment_id
           JOIN users u ON u.id = p.user_id AND u.deleted_at IS NULL
          WHERE r.state = 'reserved' AND r.retry_next_attempt_at <= NOW()
            AND ($1::text IS NULL OR r.task_id = $1)
          ORDER BY r.retry_next_attempt_at, r.task_id LIMIT 1
          FOR UPDATE OF r SKIP LOCKED FOR KEY SHARE OF u SKIP LOCKED`, [taskId]
      );
      if (!retry) {
        await db.query('COMMIT');
        return;
      }
      await db.query('SAVEPOINT paid_retry');
      let notificationId;
      try {
        notificationId = await dispatchPaidConsultationRetry(db, retry, taskId === null);
      } catch (error) {
        await db.query('ROLLBACK TO SAVEPOINT paid_retry');
        await db.query(
          `UPDATE doctor_paid_consultation_reuses SET retry_next_attempt_at = NOW() + INTERVAL '1 minute'
            WHERE task_id = $1`, [retry.task_id]
        );
        logger.warn('doctor_paid_retry_deferred', { task_id: retry.task_id, code: error.code });
      }
      await db.query('COMMIT');
      deliverPaymentNotice(pool, notificationId);
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
}

async function requestDoctorTask(pool, userId, input) {
  const patient = await loadPatientProjection(pool, userId);
  if (!patient) return { kind: 'PATIENT_NOT_FOUND' };

  const { allow_prepay_without_doctor: allowPrepay, ...requestInput } = input;
  input = requestInput;
  const fingerprint = createHash('sha256').update(JSON.stringify(stableJson(input))).digest('hex');
  const paymentRequiredWithoutCredit = input.service_flow === 'clinical';
  // Use the original request to look up any checkout created before this routing change.
  if (usesAutomaticConsultationRouting(input))
    input = { ...input, auto_assign: true, preferred_doctor_id: null };
  if (!input.checkin) {
    const screened = screenPatientIntake(patient, input);
    if (!screened.input) return screened;
    input = screened.input;
  }
  const canCreateCheckout = checkoutEnabled();
  if (canCreateCheckout) {
    assertDoctorTaskConfig();
    if (!input.auto_assign || input.previous_task_id) assertTenantAllowed(input.tenant_id);
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const activePatient = await db.query(
      `SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL FOR ${input.checkin || canCreateCheckout || input.auto_assign ? 'UPDATE' : 'SHARE'}`,
      [userId]
    );
    if (!activePatient.rows[0]) {
      await db.query('ROLLBACK');
      return { kind: 'PATIENT_NOT_FOUND' };
    }
    let newAttachment;
    if (input.checkin) {
      if (input.checkin.share_health_record !== true)
        throw new Error('Check-in sharing consent is required');
      const existing = await db.query(
        `SELECT checkin_attachment FROM doctor_task_outbox WHERE event_id=$1 AND ($4::boolean OR tenant_id=$2)
           AND payload->'payload'->>'app_user_id'=$3`,
        [`doctor.task.requested:${input.task_id}`, input.tenant_id, String(userId), input.auto_assign === true]
      );
      let attachment = openAttachment(userId, existing.rows[0]?.checkin_attachment);
      if (
        existing.rows.length &&
        (attachment?.checkin_id !== input.checkin.checkin_id ||
          attachment?.phase_id !== input.checkin.phase_id)
      ) {
        throw Object.assign(new Error('The request already refers to another intake'), {
          statusCode: 409,
          code: 'DOCTOR_TASK_IDEMPOTENCY_CONFLICT',
        });
      }
      if (!attachment) {
        const { rows: [draft] } = await db.query(
          `SELECT d.sealed_request, d.request_fingerprint, d.cancelled_at
             FROM doctor_paid_checkout_drafts d JOIN payments p ON p.id=d.payment_id
            WHERE p.consultation_task_id=$1 AND p.user_id=$2`,
          [input.task_id, userId]
        );
        if (draft) {
          assertCheckoutDraft(draft, fingerprint);
          if (draft.sealed_request) {
            const stored = JSON.parse(decryptHealthField(userId, draftField, draft.sealed_request));
            attachment = openAttachment(userId, stored.checkinAttachment);
          }
        }
      }
      if (!attachment) {
        const source = await readCompletedCheckin(db, userId, input.checkin, true);
        if (!source.attachment) {
          await db.query('ROLLBACK');
          return source;
        }
        attachment = source.attachment;
        const { markdown } = await buildHealthTimeline(db, userId, { forConsultation: true });
        newAttachment = sealAttachment(userId, { ...attachment, health_timeline: markdown });
      }
      // Keep the original signed facts for retries of tasks submitted before review intake.
      const review = attachment.warning_signs !== undefined;
      const emergency = attachment.severity === 'emergency';
      const priority = emergency ? 'urgent'
        : attachment.severity === 'high' || attachment.warning_signs === 'reported' ? 'high' : 'normal';
      input = {
        ...input,
        summary: t('doctor.checkin.attached', patient.language_preference || 'vi'),
        priority,
        clinical_intake: {
          source: 'checkin',
          checkin_id: attachment.checkin_id,
          phase_id: attachment.phase_id,
          severity: attachment.severity,
          share_health_record: true,
          ...(review && { warning_signs: attachment.warning_signs }),
        },
        screening_result: {
          emergency,
          suitable_for_remote_care: review ? null : true,
          reason: review ? 'checkin_review_requested' : 'completed_checkin',
          screened_at: attachment.completed_at,
          screening_version: review ? 'checkin-review-v1' : 'checkin-v1',
        },
      };
    }
    if (input.previous_task_id) {
      const previous = await db.query(
        `SELECT payload FROM doctor_task_outbox WHERE tenant_id=$1
        AND payload->'payload'->>'task_id'=$2 AND payload->'payload'->>'app_user_id'=$3`,
        [input.tenant_id, input.previous_task_id, String(userId)]
      );
      if (!previous.rows[0])
        throw Object.assign(new Error('The previous consultation was not found.'), {
          statusCode: 404,
          code: 'DOCTOR_TASK_NOT_FOUND',
        });
      const { requestDoctorTaskStatus } = require('./doctor-task.service');
      const status = await requestDoctorTaskStatus({
        input: {
          tenant_id: input.tenant_id,
          app_user_id: String(userId),
          task_id: input.previous_task_id,
        },
      });
      if (status.status !== 'completed')
        throw Object.assign(new Error('Complete the previous consultation first.'), {
          statusCode: 409,
          code: 'DOCTOR_PREVIOUS_TASK_OPEN',
        });
      if (input.auto_assign) input = { ...input, specialty: normalizeSpecialty(previous.rows[0].payload.payload.specialty) };
    }
    let doctorAvailable;
    if (input.auto_assign) ({ input, doctorAvailable } = await routeAutomaticConsultation(db, userId, input));
    const assignedRoute = input.auto_assign ? { tenant_id: input.tenant_id } : {};
    // The form contains versioned consent. Persist it before creating the task
    // so the checkbox remains meaningful across devices and CRM projections.
    if (!patient.consent_accepted_at || patient.consent_version !== input.consent_version) {
      await db.query(
        `UPDATE users
          SET consent_accepted_at = NOW(), consent_version = $1, updated_at = NOW()
        WHERE id = $2 AND deleted_at IS NULL`,
        [input.consent_version, patient.id]
      );
      await enqueueCrmEvent(
        db,
        'consent.updated',
        {
          user_id: String(patient.id),
          consent_type: 'privacy_policy',
          status: 'accepted',
          version: input.consent_version,
        },
        { event_id: `consent.updated:privacy_policy:${patient.id}:${input.consent_version}` }
      );
    }

    let checkout = await prepareConsultationCheckout(db, userId, input.tenant_id, input.task_id, false);
    const reusedPayment = !checkout &&
      await reserveConsultationPaymentReuse(db, userId, input.tenant_id, input.task_id);
    const credit = checkout || reusedPayment
      ? { state: 'none' }
      : await reserveConsultationCredit(db, userId, input.tenant_id, input.task_id, {
        persistNone: !canCreateCheckout && !paymentRequiredWithoutCredit,
      });
    if (!reusedPayment && credit.state === 'none') {
      if (!checkout && (canCreateCheckout || paymentRequiredWithoutCredit)) {
        const existing = await db.query(
          `SELECT 1 FROM doctor_task_outbox WHERE event_id=$1 AND tenant_id=$2
              AND payload->'payload'->>'app_user_id'=$3`,
          [`doctor.task.requested:${input.task_id}`, input.tenant_id, String(userId)]
        );
        if (!existing.rowCount) {
          if (!canCreateCheckout)
            throw consultationPaymentUnavailable();
          if (input.auto_assign && !allowPrepay && !(doctorAvailable ?? await isConsultationDoctorAvailable(input))) {
            await db.query('COMMIT');
            return { kind: 'PREPAY_OFFER', prepay_offer: { amount: consultationPrice }, ...assignedRoute };
          }
          checkout = await prepareConsultationCheckout(db, userId, input.tenant_id, input.task_id, true);
        }
      }
      if (checkout) {
        const { paymentId, ...payment } = checkout;
        const draft = await reserveCheckoutDraft(
          db, checkout, patient, { ...input, credit_state: 'none' }, fingerprint, newAttachment
        );
        if (!checkout.paid) {
          await db.query('COMMIT');
          return { kind: 'PAYMENT_REQUIRED', payment, ...assignedRoute };
        }
        if (draft) {
          const { result, notificationId, waitingForDoctor, tenantId } =
            await dispatchPaidDraft(db, paymentId, userId, draft, input.task_id);
          await db.query('COMMIT');
          if (waitingForDoctor)
            return { kind: 'PAYMENT_REQUIRED', payment: { ...payment, waiting_for_doctor: true }, ...assignedRoute };
          deliverPaymentNotice(pool, notificationId);
          return { kind: 'CREATED', result: { ...result, credit, ...assignedRoute, ...(tenantId && { tenant_id: tenantId }) } };
        }
      }
    }
    if (['consumed', 'released'].includes(credit.state)) {
      const original = await db.query(
        `SELECT 1 FROM doctor_task_outbox WHERE tenant_id=$1
        AND payload->'payload'->>'task_id'=$2 AND payload->'payload'->>'app_user_id'=$3`,
        [input.tenant_id, input.task_id, String(userId)]
      );
      if (!original.rows[0])
        throw Object.assign(
          new Error(
            t('doctor.consultation_closed', input.clinical_intake.screening_locale || 'vi')
          ),
          { statusCode: 409, code: 'DOCTOR_TASK_CLOSED' }
        );
    }
    input = { ...input, credit_state: credit.state === 'none' ? 'none' : 'reserved' };
    const result = await enqueueConsultation(db, patient, input, newAttachment);
    if (credit.householdId)
      await require('./crm-domain-events.service').enqueueHouseholdEntitlements(
        db,
        credit.householdId
      );
    await db.query('COMMIT');
    if (credit.householdId) {
      const { invalidateHouseholdEntitlements } = require('../payment/entitlement.service');
      await invalidateHouseholdEntitlements(pool, credit.householdId);
    }
    return {
      kind: 'CREATED',
      result: { ...result, credit, ...assignedRoute, ...(reusedPayment && { reused_payment: true }) },
    };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

module.exports = { requestDoctorTask, retryPaidConsultation, loadPatientProjection, flushPaidConsultationDrafts };
