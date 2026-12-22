'use strict';

const { t } = require('../../i18n');
const { insertNotificationRecord } = require('../notification/notification-dispatch.service');
const { cacheDel } = require('../../lib/redis');
const { planDefinition, localizedPlanName } = require('./subscription-catalog');
const { lockPurchaseOwner } = require('./iap-revocation.service');

function isActiveHousehold(row) {
  if (!row || !['active', 'grace_period'].includes(row.status)) return false;
  if (row.plan_code === 'free') return true;
  return Boolean(row.current_period_end && new Date(row.current_period_end) > new Date());
}

function isExpiredHousehold(row) {
  if (!row || row.plan_code === 'free' || !['active', 'grace_period'].includes(row.status))
    return false;
  const expiry = Date.parse(row.current_period_end || '');
  return Number.isFinite(expiry) && expiry <= Date.now();
}

async function reconcileExpiredHousehold(pool, household) {
  if (!isExpiredHousehold(household)) return false;
  const ownsClient = typeof pool.connect === 'function' && typeof pool.release !== 'function';
  const db = ownsClient ? await pool.connect() : pool;
  let downgraded = null;
  try {
    if (ownsClient) await db.query('BEGIN');
    // Serialize with Store activation/refund, then re-read after acquiring the
    // lock: a renewal may have arrived since the initial expiry lookup.
    await lockPurchaseOwner(db, household.owner_user_id);
    const locked = await db.query(
      'SELECT * FROM subscription_households WHERE owner_user_id = $1 FOR UPDATE',
      [household.owner_user_id]
    );
    if (isExpiredHousehold(locked.rows[0])) {
      const expired = locked.rows[0];
      await require('../integrations/crm-event.service').enqueueCrmEvent(
        db,
        'subscription.expired',
        {
          user_id: String(expired.owner_user_id),
          beneficiary_user_id: String(expired.owner_user_id),
          plan_code: expired.plan_code,
          state: 'churn',
          status: 'expired',
          expires_at: new Date(expired.current_period_end).toISOString(),
        },
        {
          event_id: `subscription.expired:${expired.id}:${new Date(expired.current_period_end).toISOString()}`,
          strict: true,
        }
      );
      downgraded = await downgradeHouseholdToFree(db, household.owner_user_id);
    }
    if (ownsClient) await db.query('COMMIT');
  } catch (error) {
    if (ownsClient) await db.query('ROLLBACK');
    throw error;
  } finally {
    if (ownsClient) db.release();
  }
  if (downgraded) {
    await invalidateHouseholdEntitlements(pool, downgraded.id);
  }
  return Boolean(downgraded);
}

async function expireDueSubscriptions(pool, limit = 100) {
  const due = await pool.query(
    `SELECT * FROM subscription_households
      WHERE plan_code <> 'free' AND status IN ('active', 'grace_period')
        AND current_period_end <= NOW()
      ORDER BY current_period_end, id LIMIT $1`,
    [limit]
  );
  let expired = 0;
  const errors = [];
  for (const household of due.rows) {
    try {
      if (await reconcileExpiredHousehold(pool, household)) expired++;
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Subscription expiry reconciliation failed');
  return { scanned: due.rows.length, expired };
}

async function ensureHousehold(pool, ownerUserId) {
  // A checked-out pg PoolClient still exposes connect(), but calling it again
  // fails with "Client has already been connected". Only acquire/release when
  // we were given the Pool rather than a client inside an existing transaction.
  const ownsClient = typeof pool.connect === 'function' && typeof pool.release !== 'function';
  const client = ownsClient ? await pool.connect() : pool;
  try {
    if (ownsClient) await client.query('BEGIN');
    const created = await client.query(
      `INSERT INTO subscription_households (owner_user_id)
       VALUES ($1)
       ON CONFLICT (owner_user_id) DO UPDATE SET updated_at = subscription_households.updated_at
       RETURNING *`,
      [ownerUserId]
    );
    const household = created.rows[0];
    await client.query(
      `INSERT INTO subscription_household_members (household_id, user_id, added_by)
       SELECT $1, $2, $2
        WHERE NOT EXISTS (
          SELECT 1 FROM subscription_household_members
           WHERE user_id = $2 AND status = 'active'
        )
       ON CONFLICT (household_id, user_id) DO NOTHING`,
      [household.id, ownerUserId]
    );
    if (ownsClient) await client.query('COMMIT');
    return household;
  } catch (error) {
    if (ownsClient) await client.query('ROLLBACK');
    throw error;
  } finally {
    if (ownsClient) client.release();
  }
}

async function householdOwnedBy(pool, ownerUserId) {
  const result = await pool.query(
    `SELECT h.*,
            (SELECT COUNT(*)::integer FROM subscription_household_members m WHERE m.household_id = h.id AND m.status = 'active') AS protected_member_count,
            EXISTS (SELECT 1 FROM subscription_household_members m WHERE m.household_id = h.id AND m.user_id = $1 AND m.status = 'active') AS is_protected_member
       FROM subscription_households h
      WHERE h.owner_user_id = $1`,
    [ownerUserId]
  );
  if (result.rows[0]) return result.rows[0];
  return { ...(await ensureHousehold(pool, ownerUserId)), is_protected_member: true };
}

async function householdProtecting(pool, userId) {
  const result = await pool.query(
    `SELECT h.*, m.added_at, true AS is_protected_member,
            (SELECT COUNT(*)::integer FROM subscription_household_members x WHERE x.household_id = h.id AND x.status = 'active') AS protected_member_count
       FROM subscription_household_members m
       JOIN subscription_households h ON h.id = m.household_id
      WHERE m.user_id = $1 AND m.status = 'active'
      ORDER BY (h.owner_user_id = $1) ASC, h.updated_at DESC
      LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

async function getConsultationAllowance(db, household, userId) {
  if (!isActiveHousehold(household) || household.plan_code === 'free' ||
      household.billing_period !== 'yearly' || !household.current_consultation_grant)
    return { available: 0, reserved: 0, personalAvailable: false };

  const { rows: [allowance] } = await db.query(
    `SELECT GREATEST(0, LEAST(g.delta, $4::int) - COUNT(r.task_id)::int) AS available,
            COUNT(*) FILTER (WHERE r.state='reserved')::int AS reserved,
            COALESCE(BOOL_OR(r.user_id=$3), false) AS already_used
       FROM consultation_credit_ledger g
       LEFT JOIN doctor_consultation_credit_reservations r
         ON r.household_id=g.household_id AND r.grant_reference=g.reference_id
        AND r.state IN ('reserved','consumed')
      WHERE g.household_id=$1 AND g.reference_id=$2 AND g.reason='annual_grant'
      GROUP BY g.delta`,
    [household.id, household.current_consultation_grant, userId, planDefinition(household.plan_code).annualConsultationCredits]
  );
  const available = allowance?.available || 0;
  return {
    available,
    reserved: allowance?.reserved || 0,
    personalAvailable: household.is_protected_member === true && available > 0 && !allowance.already_used,
  };
}

function toEntitlement(household, userId, allowance) {
  const active = isActiveHousehold(household);
  const planCode = active ? household.plan_code : 'free';
  const plan = planDefinition(planCode);
  const isProtectedMember = household?.is_protected_member === true;
  return {
    planCode,
    planName: localizedPlanName(planCode),
    tier: planCode === 'free' ? 'free' : 'antam',
    isAnTam: planCode !== 'free',
    ownerUserId: Number(household?.owner_user_id || userId),
    isOwner: Number(household?.owner_user_id || userId) === Number(userId),
    householdId: household?.id || null,
    protectedMemberLimit: plan.protectedMemberLimit,
    protectedMemberCount: Number(household?.protected_member_count ?? 1),
    isProtectedMember,
    connectionLimit: plan.connectionLimit,
    billingPeriod: planCode === 'free' ? null : household?.billing_period || null,
    expiresAt: planCode === 'free' ? null : household?.current_period_end || null,
    expiredPlanCode: planCode === 'free' ? household?.expired_plan_code || null : null,
    expiredAt: planCode === 'free' ? household?.expired_at || null : null,
    consultationCredits: allowance?.available || 0,
    consultationCreditsAvailable: allowance?.personalAvailable ? 1 : 0,
    callCenterEnabled: planCode !== 'free' && isProtectedMember,
    automaticEarlySignals: planCode !== 'free' && isProtectedMember,
  };
}

async function getEntitlement(pool, userId) {
  let household = await householdProtecting(pool, userId);
  if (!household) household = await householdOwnedBy(pool, userId);
  if (isExpiredHousehold(household)) {
    await reconcileExpiredHousehold(pool, household);
    // Former members now belong to their own household; never return the
    // expired family's count or ownership from the previous snapshot.
    household = await householdProtecting(pool, userId);
    if (!household) household = await householdOwnedBy(pool, userId);
  }
  return toEntitlement(household, userId, await getConsultationAllowance(pool, household, userId));
}

async function activateHouseholdPlan(
  db,
  ownerUserId,
  { planCode, billingPeriod, platform, productId, originalTransactionId, startsAt, expiresAt, grantReference }
) {
  const plan = planDefinition(planCode);
  if (plan.code === 'free')
    throw new Error('A paid Store transaction cannot activate the free plan');

  const household = await ensureHousehold(db, ownerUserId);
  // Renewal webhooks and restored receipts may arrive out of order.
  if (isActiveHousehold(household) && household.plan_code !== 'free' &&
      new Date(household.current_period_end) > new Date(expiresAt))
    return household;
  const updated = await db.query(
    `UPDATE subscription_households
        SET plan_code = $2,
            status = 'active',
            billing_period = $3,
            protected_member_limit = $4,
            platform = $5,
            product_id = $6,
            original_transaction_id = COALESCE($7, original_transaction_id),
            current_period_start = COALESCE($8, current_period_start, NOW()),
            current_period_end = $9,
            current_consultation_grant = $10,
            expired_plan_code = NULL,
            expired_at = NULL,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      household.id,
      plan.code,
      billingPeriod,
      plan.protectedMemberLimit,
      platform,
      productId,
      originalTransactionId || null,
      startsAt || null,
      expiresAt,
      grantReference || null,
    ]
  );
  const affectedUserIds = await trimProtectedMembership(db, household.id, ownerUserId, plan.protectedMemberLimit);
  return { ...updated.rows[0], affectedUserIds };
}

async function downgradeHouseholdToFree(db, ownerUserId, status = 'expired') {
  const household = await ensureHousehold(db, ownerUserId);
  const updated = await db.query(
    `UPDATE subscription_households
        SET plan_code = 'free', status = $2, billing_period = NULL,
            protected_member_limit = 1,
            expired_plan_code = CASE WHEN $2 = 'expired' AND plan_code <> 'free' THEN plan_code ELSE expired_plan_code END,
            expired_at = CASE WHEN $2 = 'expired' AND plan_code <> 'free' THEN current_period_end ELSE expired_at END,
            current_period_end = NULL, current_consultation_grant = NULL, updated_at = NOW()
      WHERE owner_user_id = $1
      RETURNING *`,
    [ownerUserId, status]
  );

  const affectedUserIds = await trimProtectedMembership(db, household.id, ownerUserId, 1, true);
  await db.query(
    `INSERT INTO subscription_household_members (household_id, user_id, added_by)
     SELECT $1, $2, $2
      WHERE NOT EXISTS (
        SELECT 1 FROM subscription_household_members
         WHERE user_id = $2 AND status = 'active'
      )
     ON CONFLICT (household_id, user_id) DO UPDATE
       SET status = 'active', added_at = NOW(), removed_at = NULL`,
    [household.id, ownerUserId]
  );
  await require('../integrations/crm-domain-events.service').enqueueHouseholdEntitlements(
    db,
    household.id,
    affectedUserIds
  );
  if (status === 'expired' && household.plan_code !== 'free' && household.current_period_end) {
    const { rows: [owner] } = await db.query(
      'SELECT language_preference FROM users WHERE id=$1 AND deleted_at IS NULL',
      [ownerUserId]
    );
    if (owner) {
      const lang = owner.language_preference || 'vi';
      await insertNotificationRecord(db, {
        userId: ownerUserId,
        type: 'subscription_expired',
        priority: 'high',
        title: t('push.subscription_expired_title', lang),
        body: t('push.subscription_expired_body', lang),
        data: { type: 'subscription_expired', expiresAt: new Date(household.current_period_end).toISOString() },
      });
    }
  }
  return { ...updated.rows[0], affectedUserIds };
}

async function trimProtectedMembership(db, householdId, ownerUserId, limit, keepOwnerOnly = false) {
  const excess = await db.query(
    `UPDATE subscription_household_members m
        SET status = 'removed', removed_at = NOW()
      WHERE m.household_id = $1 AND m.status = 'active'
        AND m.user_id IN (
          SELECT user_id FROM subscription_household_members
           WHERE household_id = $1 AND status = 'active'
           ORDER BY (user_id = $2) DESC, added_at, id OFFSET $3
        ) AND m.user_id <> $2
      RETURNING m.user_id`,
    [householdId, ownerUserId, keepOwnerOnly ? 0 : limit]
  );
  for (const row of excess.rows) {
    const own = await ensureHousehold(db, Number(row.user_id));
    await db.query(
      `INSERT INTO subscription_household_members (household_id, user_id, added_by)
       VALUES ($1, $2, $2)
       ON CONFLICT (household_id, user_id) DO UPDATE
         SET status = 'active', added_at = NOW(), removed_at = NULL`,
      [own.id, row.user_id]
    );
  }
  return excess.rows.map((row) => Number(row.user_id));
}

async function grantAnnualConsultationCredits(
  db,
  householdId,
  credits,
  referenceId,
  metadata = {}
) {
  if (!credits) return false;
  const result = await db.query(
    `INSERT INTO consultation_credit_ledger (household_id, delta, reason, reference_id, metadata)
     VALUES ($1, $2, 'annual_grant', $3, $4::jsonb)
     ON CONFLICT (reason, reference_id) DO NOTHING`,
    [householdId, credits, referenceId, JSON.stringify(metadata)]
  );
  return result.rowCount > 0;
}

async function invalidateEntitlement(userId) {
  await cacheDel(`subscription:${userId}`);
}

async function invalidateHouseholdEntitlements(db, householdId) {
  // Include former members: a refund retry must clear snapshots left behind
  // if cache invalidation failed after their membership was removed.
  const result = await db.query(
    `SELECT owner_user_id AS user_id FROM subscription_households WHERE id = $1
     UNION
     SELECT user_id FROM subscription_household_members
      WHERE household_id = $1`,
    [householdId]
  );
  await Promise.all(result.rows.map((row) => invalidateEntitlement(Number(row.user_id))));
}

module.exports = {
  isActiveHousehold,
  ensureHousehold,
  householdOwnedBy,
  householdProtecting,
  getEntitlement,
  getConsultationAllowance,
  activateHouseholdPlan,
  downgradeHouseholdToFree,
  grantAnnualConsultationCredits,
  invalidateEntitlement,
  invalidateHouseholdEntitlements,
  isExpiredHousehold,
  reconcileExpiredHousehold,
  expireDueSubscriptions,
  _test: { isActiveHousehold, isExpiredHousehold, toEntitlement },
};
