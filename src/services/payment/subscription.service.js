'use strict';

const { cacheGet, cacheSet } = require('../../lib/redis');
const { t } = require('../../i18n');
const { sendAndSave } = require('../notification/basic.notification.service');
const { enqueueCrmEvent } = require('../integrations/crm-event.service');
const entitlementService = require('./entitlement.service');
const revocations = require('./iap-revocation.service');
const { planDefinition, productForId, localizedPlanName } = require('./subscription-catalog');

function currentYearMonth() {
  return new Date().toISOString().slice(0, 7);
}

async function getStatus(pool, userId) {
  const cacheKey = `subscription:${userId}`;
  const cached = await cacheGet(cacheKey);
  // An entitlement must stop at the Store period end even if Redis still
  // holds an older paid snapshot (sandbox periods can be very short).
  const validCount =
    cached &&
    Number.isInteger(cached.protectedMemberCount) &&
    Number.isInteger(cached.protectedMemberLimit) &&
    cached.protectedMemberCount >= 0 &&
    cached.protectedMemberCount <= cached.protectedMemberLimit;
  if (
    cached &&
    validCount &&
    Number.isInteger(cached.consultationCreditsAvailable) &&
    Object.hasOwn(cached, 'expiredPlanCode') &&
    (!cached.isAnTam || Date.parse(cached.expiresAt || '') > Date.now())
  ) {
    return cached;
  }
  const status = await entitlementService.getEntitlement(pool, userId);
  const secondsUntilExpiry = status.expiresAt
    ? Math.floor((Date.parse(status.expiresAt) - Date.now()) / 1000)
    : 3600;
  if (!status.isAnTam || secondsUntilExpiry > 0) {
    await cacheSet(cacheKey, status, Math.min(3600, secondsUntilExpiry));
  }
  return status;
}

async function isAnTam(pool, userId) {
  return (await getStatus(pool, userId)).isAnTam;
}

async function getVoiceUsageThisMonth(pool, userId) {
  const result = await pool.query(
    'SELECT count FROM voice_usage WHERE user_id = $1 AND year_month = $2',
    [userId, currentYearMonth()]
  );
  return Number(result.rows[0]?.count || 0);
}

async function incrementVoiceUsage(pool, userId) {
  await pool.query(
    `INSERT INTO voice_usage (user_id, year_month, count) VALUES ($1, $2, 1)
     ON CONFLICT (user_id, year_month) DO UPDATE SET count = voice_usage.count + 1`,
    [userId, currentYearMonth()]
  );
}

async function notifyActivated(pool, userId, expiresAt) {
  const result = await pool.query(
    `SELECT push_token, COALESCE(language_preference, 'vi') AS lang
       FROM users WHERE id = $1`,
    [userId]
  );
  const user = result.rows[0];
  if (!user) return;
  const date = new Date(expiresAt).toLocaleDateString(user.lang === 'en' ? 'en-US' : 'vi-VN');
  await sendAndSave(
    pool,
    { id: userId, push_token: user.push_token },
    'subscription_activated',
    t('push.subscription_activated_title', user.lang),
    t('push.subscription_activated_body', user.lang, { date }),
    { expiresAt: new Date(expiresAt).toISOString() }
  );
}

async function emitSubscriptionEvent(pool, type, details) {
  return enqueueCrmEvent(
    pool,
    type,
    {
      user_id: String(details.userId),
      beneficiary_user_id: String(details.userId),
      plan_code: details.planCode,
      product_code: details.productId,
      status: details.status,
      state: details.status === 'active' ? 'paid' : 'churn',
      expires_at: details.expiresAt ? new Date(details.expiresAt).toISOString() : undefined,
      external_ref: details.transactionId,
      provider: details.platform,
      amount_minor: Number.isSafeInteger(details.amountMinor) ? details.amountMinor : null,
      amount_status: Number.isSafeInteger(details.amountMinor) ? 'verified' : 'unknown',
      currency: details.currency ?? null,
      payer_user_id: String(details.userId),
      original_external_ref: details.originalTransactionId || details.transactionId || null,
      parent_external_ref: details.refundParentRef || details.transactionId || null,
      txn_type: 'subscription',
    },
    {
      event_id: `${type}:${details.platform}:${details.transactionId || details.userId}`,
      strict: true,
    }
  );
}

async function publishVerifiedPayment(db, userId, options) {
  return require('../integrations/crm-domain-events.service').enqueueProjection(
    db,
    'payment.completed',
    `${options.platform}:${options.transactionId}`,
    {
      user_id: String(userId),
      payer_user_id: String(userId),
      beneficiary_user_id: String(userId),
      external_ref: options.transactionId,
      original_external_ref: options.originalTransactionId || options.transactionId,
      parent_external_ref: options.originalTransactionId || options.transactionId,
      provider: options.platform,
      product_code: options.productId,
      txn_type: 'subscription',
      status: 'completed',
      amount_minor: Number.isSafeInteger(options.amountMinor) ? options.amountMinor : null,
      amount_status: Number.isSafeInteger(options.amountMinor) ? 'verified' : 'unknown',
      currency: options.currency ?? null,
    }
  );
}

async function activateFromIap(pool, userId, options) {
  const plan = planDefinition(options.planCode);
  if (plan.code === 'free') {
    return { ok: false, code: 'UNKNOWN_PRODUCT', error: 'Unknown An Tam plan' };
  }
  const expiresAt = new Date(options.expiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())
    return { ok: false, code: 'IAP_SUBSCRIPTION_EXPIRED', error: 'This subscription has expired' };

  const grantReference = options.billingPeriod === 'yearly'
    ? `iap:${options.platform}:${options.transactionId}`
    : null;
  const db = await pool.connect();
  let household;
  let applied;
  let granted = false;
  try {
    await db.query('BEGIN');
    await revocations.lockPurchaseChain(db, options);
    await revocations.lockPurchaseOwner(db, userId);
    await revocations.assertNotRevoked(db, options);
    household = await entitlementService.activateHouseholdPlan(db, userId, {
      planCode: plan.code,
      billingPeriod: options.billingPeriod,
      platform: options.platform,
      productId: options.productId,
      originalTransactionId: options.originalTransactionId,
      startsAt: new Date(),
      expiresAt,
      grantReference,
    });
    applied = new Date(household.current_period_end).getTime() === expiresAt.getTime();
    if (applied && grantReference) {
      granted = await entitlementService.grantAnnualConsultationCredits(
        db,
        household.id,
        plan.annualConsultationCredits,
        grantReference,
        {
          productId: options.productId,
          offerId: options.offerId || null,
          basePlanId: options.basePlanId || null,
        }
      );
    }
    if (applied) await emitSubscriptionEvent(db, options.crmEventType || 'subscription.started', {
      userId,
      planCode: plan.code,
      productId: options.productId,
      transactionId: options.transactionId,
      originalTransactionId: options.originalTransactionId,
      platform: options.platform,
      expiresAt,
      status: 'active',
      amountMinor: options.amountMinor,
      currency: options.currency,
    });
    await publishVerifiedPayment(db, userId, options);
    if (applied)
      await require('../integrations/crm-domain-events.service').enqueueHouseholdEntitlements(
        db, household.id, household.affectedUserIds
      );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    return {
      ok: false,
      code: error.code === 'IAP_PURCHASE_REVOKED' ? error.code : 'ACTIVATION_FAILED',
      error: error.message,
    };
  } finally {
    db.release();
  }
  await entitlementService.invalidateHouseholdEntitlements(pool, household.id);
  if (applied) notifyActivated(pool, userId, expiresAt).catch(() => {});
  return {
    ok: true,
    planCode: household.plan_code,
    planName: localizedPlanName(household.plan_code),
    billingPeriod: household.billing_period,
    protectedMemberLimit: household.protected_member_limit,
    consultationCreditsGranted: granted ? plan.annualConsultationCredits : 0,
    expiresAt: household.current_period_end,
    platform: options.platform,
  };
}

async function applyIapWebhookEvent(pool, event) {
  if (!event.originalTransactionId) {
    return { ok: false, error: 'Missing originalTransactionId' };
  }
  if (['refund', 'revoke'].includes(event.action)) {
    // Record even if the webhook arrives before the app submits its receipt.
    await revocations.recordRevocation(pool, event);
  }
  const owner = await pool.query(
    `SELECT user_id FROM iap_receipts
      WHERE (original_transaction_id = $1 OR transaction_id = $1) AND platform = $2
      ORDER BY id ASC LIMIT 1`,
    [event.originalTransactionId, event.platform]
  );
  const userId = Number(owner.rows[0]?.user_id);
  if (!userId) return { ok: false, error: 'Unknown subscription chain' };

  const product = productForId(event.productId, event.platform);
  if (event.action === 'renew' && !product) {
    return { ok: false, error: `Unknown Asinu subscription product: ${event.productId}` };
  }
  if (event.transactionId) {
    await pool.query(
      `INSERT INTO iap_receipts (
         user_id, platform, product_id, transaction_id, original_transaction_id, expires_at,
         plan_code, billing_period, raw_payload
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       ON CONFLICT (transaction_id) DO NOTHING`,
      [
        userId,
        event.platform,
        event.productId || 'unknown',
        event.transactionId,
        event.originalTransactionId,
        event.expiresAt || null,
        product?.plan_code || null,
        product?.billing_period || null,
        JSON.stringify(event.rawPayload || {}),
      ]
    );
  }

  if (event.action === 'renew' && event.expiresAt) {
    return activateFromIap(pool, userId, {
      productId: event.productId,
      transactionId: event.transactionId,
      originalTransactionId: event.originalTransactionId,
      planCode: product.plan_code,
      billingPeriod: product.billing_period,
      expiresAt: event.expiresAt,
      platform: event.platform,
      amountMinor: event.amountMinor,
      currency: event.currency,
      crmEventType: 'subscription.renewed',
    });
  }

  if (!['revoke', 'refund', 'expire'].includes(event.action)) {
    return { ok: true, ignored: true };
  }
  const db = await pool.connect();
  let downgraded;
  let ignored = false;
  try {
    await db.query('BEGIN');
    await revocations.lockPurchaseOwner(db, userId);
    const current = await entitlementService.householdOwnedBy(db, userId);
    // Store notifications can arrive out of order. A refund/revocation for an
    // older transaction must not remove a newer upgrade or renewal entitlement.
    const currentExpiry = Date.parse(current.current_period_end || '');
    const eventExpiry = Date.parse(event.expiresAt || '');
    const mustDowngrade =
      event.action !== 'expire' ||
      !current.current_period_end ||
      new Date(current.current_period_end) <= new Date();
    if (
      current.plan_code === 'free' ||
      (current.original_transaction_id &&
        current.original_transaction_id !== event.originalTransactionId) ||
      (event.productId && current.product_id && current.product_id !== event.productId) ||
      (Number.isFinite(currentExpiry) &&
        Number.isFinite(eventExpiry) &&
        currentExpiry > eventExpiry) ||
      !mustDowngrade
    ) {
      downgraded = current;
      ignored = true;
    } else {
      downgraded = await entitlementService.downgradeHouseholdToFree(
        db,
        userId,
        event.action === 'refund' ? 'refunded' : event.action === 'revoke' ? 'revoked' : 'expired'
      );
    }
    if (event.action === 'refund')
      await emitSubscriptionEvent(db, 'payment.refunded', {
        userId,
        planCode: 'free',
        productId: event.productId,
        transactionId: event.transactionId,
        originalTransactionId: event.originalTransactionId,
        refundParentRef: event.transactionId,
        platform: event.platform,
        expiresAt: event.expiresAt,
        status: 'refunded',
        amountMinor: event.amountMinor,
        currency: event.currency,
      });
    if (!ignored) {
      await emitSubscriptionEvent(
        db,
        event.action === 'expire' ? 'subscription.expired' : 'subscription.cancelled',
        {
          userId,
          planCode: 'free',
          productId: event.productId,
          transactionId: event.transactionId,
          originalTransactionId: event.originalTransactionId,
          platform: event.platform,
          expiresAt: event.expiresAt,
          status: event.action,
          amountMinor: event.amountMinor,
          currency: event.currency,
        }
      );
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
  await entitlementService.invalidateHouseholdEntitlements(pool, downgraded.id);
  await Promise.all(
    (downgraded.affectedUserIds || []).map((affectedUserId) =>
      entitlementService.invalidateEntitlement(affectedUserId)
    )
  );
  // Retry cache invalidation even when the database downgrade already committed.
  if (ignored) return { ok: true, ignored: true, reason: 'newer entitlement active' };
  return { ok: true, userId, planCode: 'free' };
}

async function getHistory(pool, userId, { page = 1, limit = 20 } = {}) {
  const offset = (page - 1) * limit;
  const [items, count] = await Promise.all([
    pool.query(
      `SELECT id, platform, product_id, plan_code, billing_period, transaction_id,
              expires_at, created_at
         FROM iap_receipts WHERE user_id = $1
        ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    pool.query('SELECT COUNT(*)::integer AS count FROM iap_receipts WHERE user_id = $1', [userId]),
  ]);
  return { purchases: items.rows, total: count.rows[0]?.count || 0, page, limit };
}

// Migration compatibility for bank transfers created before V2. New clients
// cannot create these orders; a still-pending order is converted to An Tam 2.
async function activateSubscription(db, userId, subscription, transfer) {
  const months = Number(subscription.plan_months || 1);
  const current = await entitlementService.householdOwnedBy(db, userId);
  const currentEnd = new Date(current.current_period_end || 0);
  const base = currentEnd > new Date() ? currentEnd : new Date();
  const expiresAt = new Date(base);
  expiresAt.setMonth(expiresAt.getMonth() + months);
  const grantReference = months >= 12 ? `legacy:${subscription.order_code}` : null;
  const household = await entitlementService.activateHouseholdPlan(db, userId, {
    planCode: 'antam_2',
    billingPeriod: months >= 12 ? 'yearly' : 'monthly',
    platform: 'legacy',
    productId: 'legacy.bank-transfer',
    originalTransactionId: subscription.order_code,
    startsAt: new Date(),
    expiresAt,
    grantReference,
  });
  if (grantReference)
    await entitlementService.grantAnnualConsultationCredits(
      db, household.id, planDefinition('antam_2').annualConsultationCredits, grantReference
    );
  await db.query(
    `INSERT INTO vnd_payment_journal
       (transaction_id, legacy_subscription_id, kind, debit_account, credit_account, amount_vnd)
     VALUES ($1,$2,'subscription_advance','sepay_clearing','subscription_advances',$3)`,
    [transfer.id, subscription.id, transfer.amount]
  );
  await db.query(
    `UPDATE subscriptions SET status = 'completed', subscription_start = NOW(),
            subscription_end = $2, completed_at = $3, sepay_transaction_id = $4 WHERE id = $1`,
    [subscription.id, expiresAt, transfer.bankedAt, transfer.id]
  );
  await emitSubscriptionEvent(db, 'subscription.activated', {
    userId,
    planCode: 'antam_2',
    productId: 'legacy.bank-transfer',
    transactionId: subscription.order_code,
    platform: 'legacy',
    expiresAt,
    status: 'active',
    amountMinor: transfer.amount,
    currency: 'VND',
  });
  await require('../integrations/crm-domain-events.service').enqueueHouseholdEntitlements(
    db, household.id, household.affectedUserIds
  );
  return { ok: true, planCode: 'antam_2', expiresAt, householdId: household.id };
}

async function notifyLegacyActivated(pool, userId, orderCode, result) {
  await entitlementService.invalidateHouseholdEntitlements(pool, result.householdId);
}

module.exports = {
  publishVerifiedPayment,
  getStatus,
  isAnTam,
  getVoiceUsageThisMonth,
  incrementVoiceUsage,
  activateFromIap,
  applyIapWebhookEvent,
  getHistory,
  activateSubscription,
  notifyLegacyActivated,
};
