const express = require('express');
const { z } = require('zod');
const { requireAuth } = require('../middleware/auth.middleware');
const { requireDoctorSignature } = require('../middleware/doctor-signature.middleware');
const { assertTenantAllowed } = require('../services/integrations/doctor-task.service');
const { loadOwnedTask, isDoctorTaskMessageable } = require('../services/integrations/doctor-messaging.service');
const { getDoctorE2eeSessionIssuer } = require('../services/integrations/doctor-e2ee-session.service');

const doctorIdentity = z.strictObject({ tenant_id: z.string().min(1).max(128), doctor_ref: z.uuid() });
const emptySessionRequest = z.strictObject({});
const taskIdSchema = z.string().min(1).max(160);
const tenantSchema = z.string().min(1).max(120);
const doctorTaskIdentity = doctorIdentity.extend({
  task_id: taskIdSchema,
  app_user_id: z.string().regex(/^[1-9][0-9]{0,19}$/u),
});

function privateResponse(_req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

function respondWithSession(issuer, res, actor) {
  if (!issuer) return res.status(503).json({ ok: false, code: 'DOCTOR_E2EE_UNAVAILABLE' });
  return res.status(200).json({ ok: true, data: issuer(actor) });
}

function doctorE2eeRoutes(issuer = getDoctorE2eeSessionIssuer()) {
  const router = express.Router();

  const respondWithTask = async (req, res, { tenantId, taskId, patientId, doctorId }) => {
    assertTenantAllowed(tenantId);
    const binding = issuer?.roomForTask(tenantId, taskId);
    if (!binding) return res.json({ ok: true, data: { mode: 'legacy' } });
    if (binding.patient_id !== patientId || (doctorId && binding.doctor_ref !== doctorId)) {
      return res.status(403).json({ ok: false, code: 'DOCTOR_E2EE_TASK_ACCESS_DENIED' });
    }
    const task = await loadOwnedTask(req.app.locals.authPool, tenantId, taskId, patientId);
    if (task.doctor_ref !== binding.doctor_lifecycle_ref) {
      return res.status(403).json({ ok: false, code: 'DOCTOR_E2EE_TASK_ACCESS_DENIED' });
    }
    const patient = { role: 'patient', id: patientId };
    const doctor = { role: 'doctor', id: binding.doctor_ref, tenantId };
    return res.json({
      ok: true,
      data: {
        mode: 'encrypted',
        room_id: binding.room_id,
        peer_user_id: issuer.userIdForActor(doctorId ? patient : doctor),
        can_send: isDoctorTaskMessageable({
          status: task.lifecycle_status,
          followUpUntil: task.follow_up_until,
        }, 'follow_up'),
        ...issuer(doctorId ? doctor : patient),
      },
    });
  };

  router.post('/e2ee/tasks/:taskId/session', privateResponse, requireAuth, (req, res, next) => {
    const task = taskIdSchema.safeParse(req.params.taskId);
    const body = z.strictObject({ tenant_id: tenantSchema }).safeParse(req.body);
    if (!task.success || !body.success) {
      return res.status(400).json({ ok: false, code: 'INVALID_DOCTOR_E2EE_SESSION' });
    }
    return respondWithTask(req, res, {
      tenantId: body.data.tenant_id, taskId: task.data, patientId: String(req.user.id),
    }).catch(next);
  });

  router.post('/e2ee/doctor-task-session', privateResponse, requireDoctorSignature, (req, res, next) => {
    const body = doctorTaskIdentity.safeParse(req.body);
    if (!body.success) return res.status(400).json({ ok: false, code: 'INVALID_DOCTOR_E2EE_SESSION' });
    const { tenant_id: tenantId, task_id: taskId, app_user_id: patientId, doctor_ref: doctorId } = body.data;
    return respondWithTask(req, res, { tenantId, taskId, patientId, doctorId }).catch(next);
  });

  router.post('/e2ee/session', privateResponse, requireAuth, (req, res) => {
    if (!emptySessionRequest.safeParse(req.body ?? {}).success) {
      return res.status(400).json({ ok: false, code: 'INVALID_DOCTOR_E2EE_SESSION' });
    }
    return respondWithSession(issuer, res, { role: 'patient', id: String(req.user.id) });
  });

  router.post('/e2ee/doctor-session', privateResponse, requireDoctorSignature, (req, res) => {
    const parsed = doctorIdentity.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ ok: false, code: 'INVALID_DOCTOR_E2EE_SESSION' });
    const { tenant_id: tenantId, doctor_ref: id } = parsed.data;
    assertTenantAllowed(tenantId);
    return respondWithSession(issuer, res, { role: 'doctor', id, tenantId });
  });

  return router;
}

module.exports = doctorE2eeRoutes;
