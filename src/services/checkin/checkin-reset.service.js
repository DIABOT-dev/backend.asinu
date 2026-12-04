'use strict';

const { cacheDel } = require('../../lib/redis');
const { rebuildPatientHealthTimeline } = require('../health/health-timeline.service');
const { balanceLock } = require('../v21/common');
const { phaseIdOf } = require('./checkin-cancellation.service');
const { updateSymptomFrequency } = require('./symptom-tracker.service');

const changed = () => Object.assign(new Error('Check-in changed'), {
  code: 'TRIAGE_CHANGED', statusCode: 409,
});

async function resetDailyCredit(db, userId, day) {
  // The reward worker takes the outbox lock before the account balance lock.
  const event = await db.query(
    "SELECT id FROM coin_event_outbox WHERE user_id=$1 AND reason='CHECKIN' AND ref_id=$2 FOR UPDATE",
    [userId, day]
  );
  if (!event.rowCount) return;
  const credit = (await db.query(
    "SELECT id, delta FROM coin_ledger WHERE user_id=$1 AND reason='CHECKIN' AND ref_id=$2",
    [userId, day]
  )).rows[0];
  if (credit) {
    const balance = await balanceLock(db, userId);
    const lot = (await db.query(
      'SELECT remaining FROM coin_lots WHERE ledger_id=$1 AND user_id=$2 FOR UPDATE',
      [credit.id, userId]
    )).rows[0];
    if (lot?.remaining !== credit.delta || balance.balance < credit.delta) return;
    await db.query('DELETE FROM coin_ledger WHERE id=$1 AND user_id=$2', [credit.id, userId]);
    await db.query(
      'UPDATE coin_balances SET balance=balance-$2, updated_at=NOW() WHERE user_id=$1',
      [userId, credit.delta]
    );
  }
  await db.query('DELETE FROM coin_event_outbox WHERE id=$1', [event.rows[0].id]);
}

async function resetCheckinForDay(pool, userId, day, expected, isBusy) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [session] } = await db.query(
      'SELECT * FROM health_checkins WHERE user_id=$1 AND session_date=$2 FOR UPDATE',
      [userId, day]
    );
    if (!session) {
      await db.query('COMMIT');
      return { reset: false };
    }
    if ((expected?.checkinId !== undefined && String(session.id) !== expected.checkinId) ||
      (expected?.phaseId && phaseIdOf(session) !== expected.phaseId) || isBusy(session.id)) {
      throw changed();
    }

    const checkinId = String(session.id);
    const checkin = [userId, checkinId];
    const { rows: symptoms } = await db.query(
      'DELETE FROM symptom_logs WHERE user_id=$1 AND checkin_id=$2 RETURNING symptom_name',
      checkin
    );
    if (symptoms.length) {
      await db.query('DELETE FROM symptom_frequency WHERE user_id=$1 AND symptom_name=ANY($2::text[])',
        [userId, symptoms.map(({ symptom_name: name }) => name)]);
      await updateSymptomFrequency(db, userId);
    }
    const signalRef = `checkin:${checkinId}:%`;
    await db.query(
      `DELETE FROM notifications
       WHERE ((data->>'checkinId'=$2 OR data->>'checkin_id'=$2)
          AND (user_id=$1::integer OR data->>'patientId'=$1::integer::text))
          OR data->>'assessmentId' IN (
            SELECT id::text FROM early_signal_assessments WHERE user_id=$1 AND trigger_ref LIKE $3
          )`,
      [...checkin, signalRef]
    );
    await db.query(
      `WITH removed AS (
         DELETE FROM early_signal_assessments WHERE user_id=$1 AND trigger_ref LIKE $2 RETURNING id
       )
       DELETE FROM crm_event_outbox
       WHERE event_type='early_signal.updated' AND status IN ('pending','failed') AND sent_at IS NULL
         AND payload->>'user_id'=$1::integer::text
         AND payload->>'resource_id' IN (SELECT id::text FROM removed)`,
      [userId, signalRef]
    );
    await db.query('DELETE FROM health_checkin_cancellations WHERE user_id=$1 AND checkin_id=$2', checkin);
    await resetDailyCredit(db, userId, day);
    await db.query('DELETE FROM health_checkins WHERE user_id=$1 AND id=$2', checkin);
    await rebuildPatientHealthTimeline(db, userId);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
  await cacheDel(`health:score:${userId}`);
  return { reset: true };
}

module.exports = { resetCheckinForDay };
