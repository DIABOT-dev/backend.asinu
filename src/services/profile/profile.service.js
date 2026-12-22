const { retireHealthKey } = require('../../security/health-field-encryption');
/**
 * Profile Service
 * Business logic cho user profile operations
 */

const { t } = require('../../i18n');
const { getHonorifics } = require('../../lib/honorifics');
const {
  normalizePhoneNumber,
  getPhoneVariants,
  getCrmUserPayload,
} = require('../auth/auth.service');
const { cacheGet, cacheSet, cacheDel } = require('../../lib/redis');
const logger = require('../../lib/logger');
const { emitCrmEventAsync } = require('../integrations/crm-event.service');
const { emitProfileUpdated } = require('../integrations/crm-profile.service');
const { normalizeAddress, validBirthDate } = require('./profile-fields');
const { getNationalIdentifierLastFour } = require('./national-identifier.service');

/**
 * Get user profile with onboarding data
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<Object>} - { ok, profile, error }
 */
async function getProfile(pool, userId) {
  try {
    const [cached, nationalIdentifierLast4] = await Promise.all([
      cacheGet(`profile:${userId}`),
      getNationalIdentifierLastFour(pool, userId),
    ]);
    if (cached?.profile?.checkinAddressing && Object.prototype.hasOwnProperty.call(cached.profile, 'address')) {
      return { ok: true, profile: { ...cached.profile, nationalIdentifierLast4 } };
    }

    const userResult = await pool.query(
      `SELECT id, email, phone_number, display_name, full_name, avatar_url, profile_address, created_at, language_preference,
              consent_version,
              (password_hash IS NOT NULL) AS has_password
       FROM users
       WHERE id = $1 AND deleted_at IS NULL`,
      [userId]
    );

    if (userResult.rows.length === 0) {
      return { ok: false, error: t('error.user_not_found'), statusCode: 404 };
    }

    const user = userResult.rows[0];

    // Get onboarding profile for health info
    const onboardingResult = await pool.query(
      `SELECT display_name, age, gender, goal, body_type,
              TO_CHAR(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
              birth_year, height_cm, weight_kg, blood_type,
              medical_conditions, chronic_symptoms, onboarding_completed_at
       FROM user_onboarding_profiles
       WHERE user_id = $1`,
      [userId]
    );

    const onboarding = onboardingResult.rows[0] || null;

    // Get care circle connections (guardians/carers)
    const careCircleResult = await pool.query(
      `SELECT 
        cc.id,
        cc.status,
        u.id as guardian_id,
        u.full_name as guardian_name,
        u.phone_number as guardian_phone_number,
        u.email as guardian_email
       FROM care_circle cc
       JOIN users u ON cc.guardian_id = u.id
       WHERE cc.patient_id = $1 AND cc.status = 'active'
       ORDER BY cc.created_at DESC`,
      [userId]
    );

    const careCircle = careCircleResult.rows.map((row) => ({
      id: String(row.id),
      guardianId: String(row.guardian_id),
      name: row.guardian_name || t('profile.guardian_label'),
      phone: row.guardian_phone_number,
      email: row.guardian_email,
      status: row.status,
    }));

    // Calculate age from date_of_birth, fall back to birth_year for v2 onboarding users
    let age = null;
    if (onboarding?.date_of_birth) {
      const today = new Date();
      const birthDate = new Date(onboarding.date_of_birth);
      age = today.getFullYear() - birthDate.getFullYear();
      const monthDiff = today.getMonth() - birthDate.getMonth();
      if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
        age--;
      }
    } else if (onboarding?.birth_year) {
      age = new Date().getFullYear() - parseInt(onboarding.birth_year);
    }

    // Combine medical_conditions and chronic_symptoms, filter out "none" sentinel values
    const NONE_VALUES = ['không có', 'none', 'no', 'không', ''];
    const chronicDiseases = [
      ...(onboarding?.medical_conditions || []),
      ...(onboarding?.chronic_symptoms || []),
    ]
      .filter((v) => !NONE_VALUES.includes(String(v).toLowerCase().trim()))
      .filter((v, i, arr) => arr.indexOf(v) === i); // deduplicate

    const profile = {
      id: String(user.id),
      name:
        user.full_name ||
        user.display_name ||
        onboarding?.display_name ||
        (user.email ? user.email.split('@')[0] : `User123 ${user.id}`),
      email: user.email || null,
      phone: user.phone_number || null,
      address: user.profile_address || null,
      relationship: t('profile.caregiver_label'),
      avatarUrl: user.avatar_url || null,
      // Health profile fields from onboarding
      dateOfBirth: onboarding?.date_of_birth || null,
      age: age,
      checkinAddressing: getHonorifics({
        ...onboarding,
        full_name: user.full_name,
        display_name: user.display_name || onboarding?.display_name,
        lang: 'vi',
      }),
      heightCm: onboarding?.height_cm || null,
      weightKg: onboarding?.weight_kg || null,
      bloodType: onboarding?.blood_type || null,
      chronicDiseases: chronicDiseases,
      // Care circle
      careCircle: careCircle,
      languagePreference: user.language_preference || 'vi',
      consentVersion: user.consent_version || 'v1.0.0',
      hasPassword: !!user.has_password,
      onboardingCompleted: !!onboarding?.onboarding_completed_at,
      ...(onboarding && {
        ageRange: onboarding.age,
        gender: onboarding.gender,
        goal: onboarding.goal,
        bodyType: onboarding.body_type,
      }),
    };

    const result = { ok: true, profile };
    await cacheSet(`profile:${userId}`, result, 3600); // 1 hour
    return { ...result, profile: { ...profile, nationalIdentifierLast4 } };
  } catch (err) {
    return { ok: false, error: t('error.server') };
  }
}

/**
 * Update user profile
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @param {Object} updates - { name, phone }
 * @returns {Promise<Object>} - { ok, profile, error }
 */
async function updateProfile(pool, userId, updates) {
  const {
    name,
    phone,
    dateOfBirth,
    gender,
    heightCm,
    weightKg,
    bloodType,
    chronicDiseases,
    language,
  } = updates;

  let address;
  if (updates.address !== undefined) {
    try { address = normalizeAddress(updates.address); }
    catch { return { ok: false, error: t('profile.address_invalid'), statusCode: 400 }; }
  }
  if (dateOfBirth !== undefined && !validBirthDate(dateOfBirth)) {
    return { ok: false, error: t('profile.birth_date_invalid'), statusCode: 400 };
  }

  try {
    // Update name and phone in users table
    const userFields = [];
    const userValues = [];
    let userParamIndex = 1;

    if (name !== undefined) {
      // Update CẢ full_name VÀ display_name. FE chỉ có 1 field "Họ tên" →
      // sync 2 fields để notification (đọc display_name trước) không bị stale
      // với version cũ từ đăng ký ban đầu (vd. user đăng ký "Duc" không dấu,
      // sau đó edit thành "Dương Anh Đức" → display_name phải update theo).
      userFields.push(`full_name = $${userParamIndex}`);
      userValues.push(name);
      userParamIndex++;
      userFields.push(`display_name = $${userParamIndex}`);
      userValues.push(name);
      userParamIndex++;
    }

    if (phone !== undefined) {
      const normalizedPhone = normalizePhoneNumber(phone);
      // Check uniqueness across both phone columns, exclude current user
      const phoneCheck = await pool.query(
        `SELECT id FROM users
         WHERE phone_number = ANY($1::text[])
           AND id != $2
           AND deleted_at IS NULL`,
        [getPhoneVariants(normalizedPhone), userId]
      );
      if (phoneCheck.rows.length > 0) {
        return { ok: false, error: t('auth.phone_already_used'), statusCode: 409 };
      }
      userFields.push(`phone_number = $${userParamIndex}`);
      userValues.push(normalizedPhone);
      userParamIndex++;
    }

    if (language !== undefined) {
      userFields.push(`language_preference = $${userParamIndex}`);
      userValues.push(language);
      userParamIndex++;
    }

    if (address !== undefined) {
      userFields.push(`profile_address = $${userParamIndex}::jsonb`);
      userValues.push(address === null ? null : JSON.stringify(address));
      userParamIndex++;
    }

    if (userFields.length > 0) {
      userValues.push(userId);
      await pool.query(
        `UPDATE users SET ${userFields.join(', ')} WHERE id = $${userParamIndex}`,
        userValues
      );
    }

    // Check if onboarding profile exists, create if not
    const onboardingExists = await pool.query(
      'SELECT user_id FROM user_onboarding_profiles WHERE user_id = $1',
      [userId]
    );

    if (onboardingExists.rows.length === 0) {
      // Create new onboarding profile
      await pool.query(
        `INSERT INTO user_onboarding_profiles (user_id, display_name) VALUES ($1, $2)`,
        [userId, name || null]
      );
    }

    // Update health fields in onboarding profile
    const onboardingFields = [];
    const onboardingValues = [];
    let onboardingParamIndex = 1;

    if (name !== undefined) {
      onboardingFields.push(`display_name = $${onboardingParamIndex}`);
      onboardingValues.push(name);
      onboardingParamIndex++;
    }

    if (dateOfBirth !== undefined) {
      onboardingFields.push(`date_of_birth = $${onboardingParamIndex}`);
      onboardingValues.push(dateOfBirth);
      onboardingParamIndex++;
    }

    if (gender !== undefined) {
      onboardingFields.push(`gender = $${onboardingParamIndex}`);
      onboardingValues.push(gender);
      onboardingParamIndex++;
    }

    if (heightCm !== undefined) {
      onboardingFields.push(`height_cm = $${onboardingParamIndex}`);
      onboardingValues.push(heightCm);
      onboardingParamIndex++;
    }

    if (weightKg !== undefined) {
      onboardingFields.push(`weight_kg = $${onboardingParamIndex}`);
      onboardingValues.push(weightKg);
      onboardingParamIndex++;
    }

    if (bloodType !== undefined) {
      onboardingFields.push(`blood_type = $${onboardingParamIndex}`);
      onboardingValues.push(bloodType);
      onboardingParamIndex++;
    }

    if (chronicDiseases !== undefined) {
      onboardingFields.push(`medical_conditions = $${onboardingParamIndex}`);
      onboardingValues.push(JSON.stringify(chronicDiseases));
      onboardingParamIndex++;
      // Clear chronic_symptoms too so old onboarding data doesn't bleed through
      onboardingFields.push(`chronic_symptoms = $${onboardingParamIndex}`);
      onboardingValues.push(JSON.stringify([]));
      onboardingParamIndex++;
    }

    if (onboardingFields.length > 0) {
      onboardingValues.push(userId);
      await pool.query(
        `UPDATE user_onboarding_profiles SET ${onboardingFields.join(', ')}, updated_at = NOW() WHERE user_id = $${onboardingParamIndex}`,
        onboardingValues
      );
    }

    // Invalidate profile cache and fetch updated
    await cacheDel(`profile:${userId}`, `user:name:${userId}`);
    const updatedProfile = await getProfile(pool, userId);
    const crmUser = await getCrmUserPayload(pool, userId);
    if (crmUser) emitCrmEventAsync(pool, 'user.updated', crmUser);
    if (dateOfBirth !== undefined || chronicDiseases !== undefined || gender !== undefined) {
      const onboardingSync = await pool.query(
        'SELECT age, birth_year, medical_conditions FROM user_onboarding_profiles WHERE user_id = $1',
        [userId]
      );
      emitProfileUpdated(pool, userId, onboardingSync.rows[0] || {});
    }
    return updatedProfile;
  } catch (err) {
    if (err?.code === '23505' && err?.constraint === 'users_phone_key') {
      return { ok: false, error: t('auth.phone_already_used'), statusCode: 409 };
    }
    return { ok: false, error: t('error.server') };
  }
}

/**
 * Persist the Cloudinary URL for the authenticated user's avatar.
 * The avatar_url column already exists, so this flow does not need a migration.
 */
async function updateAvatar(pool, userId, avatarUrl) {
  if (typeof avatarUrl !== 'string' || !avatarUrl.trim()) {
    return { ok: false, error: t('error.server'), statusCode: 400 };
  }

  try {
    const result = await pool.query(
      `UPDATE users
       SET avatar_url = $1, updated_at = NOW()
       WHERE id = $2 AND deleted_at IS NULL
       RETURNING id`,
      [avatarUrl.trim(), userId]
    );

    if (!result.rowCount) {
      return { ok: false, error: t('error.user_not_found'), statusCode: 404 };
    }

    await cacheDel(`profile:${userId}`, `user:name:${userId}`);
    const updatedProfile = await getProfile(pool, userId);
    const crmUser = await getCrmUserPayload(pool, userId);
    if (crmUser) emitCrmEventAsync(pool, 'user.updated', crmUser);
    return updatedProfile;
  } catch (err) {
    logger.error('[updateAvatar] failed', { userId, code: err?.code, message: err?.message });
    return { ok: false, error: t('error.server') };
  }
}

/**
 * Delete user account (hard delete - xóa toàn bộ dữ liệu)
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<Object>} - { ok, message, error }
 */
async function deleteAccount(pool, userId) {
  const client = await pool.connect();

  try {
    // Bắt đầu transaction
    await client.query('BEGIN');

    const { rows: [account] } = await client.query(
      'SELECT wallet_balance <> 0 AS has_balance FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    );
    if (account?.has_balance) {
      await client.query('ROLLBACK');
      return { ok: false, code: 'WALLET_BALANCE_OUTSTANDING' };
    }

    // Xóa các bảng liên quan theo thứ tự (child tables trước)
    // 1. Health & Wellness logs
    await client.query(
      'DELETE FROM glucose_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM blood_pressure_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM weight_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM water_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM meal_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM insulin_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM medication_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query(
      'DELETE FROM care_pulse_logs WHERE log_id IN (SELECT id FROM logs_common WHERE user_id = $1)',
      [userId]
    );
    await client.query('DELETE FROM logs_common WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM logs WHERE user_id = $1', [userId]);

    // 2. Chat & AI
    // AI telemetry keeps a foreign-key reference to the patient. It must be
    // removed before the user row, otherwise account deletion fails with a
    // constraint error after a Doctor/AI consultation has run.
    await client.query('DELETE FROM ai_logs WHERE user_id = $1', [userId]);
    const legacyChatLogs = await client.query(
      "SELECT to_regclass('public.chat_logs') IS NOT NULL AS exists"
    );
    if (legacyChatLogs.rows[0]?.exists) {
      await client.query('DELETE FROM chat_logs WHERE user_id = $1', [userId]);
    }
    await client.query('DELETE FROM chat_histories WHERE user_id = $1', [userId]);

    // The Doctor request outbox is JSON-owned rather than FK-owned. Remove
    // pending or already-delivered envelopes as well, so deleting a patient
    // can never leave a retry worker with a ghost consultation request.
    await client.query(
      `DELETE FROM doctor_task_outbox
        WHERE payload->'payload'->>'app_user_id' = $1`,
      [String(userId)]
    );

    // 3. Missions
    await client.query('DELETE FROM mission_history WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_missions WHERE user_id = $1', [userId]);

    // 4. Care Pulse & Monitoring
    await client.query('DELETE FROM care_pulse_events WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM care_pulse_engine_state WHERE user_id = $1', [userId]);
    await client.query(
      'UPDATE care_pulse_escalations SET acknowledged_by = NULL WHERE acknowledged_by = $1 AND user_id <> $1',
      [userId]
    );
    await client.query('DELETE FROM care_pulse_escalations WHERE user_id = $1', [userId]);
    await client.query(
      'UPDATE caregiver_alerts SET acknowledged_by = NULL WHERE acknowledged_by = $1 AND user_id <> $1 AND caregiver_user_id IS DISTINCT FROM $1',
      [userId]
    );
    await client.query(
      'DELETE FROM caregiver_alerts WHERE user_id = $1 OR caregiver_user_id = $1',
      [userId]
    );
    await client.query('DELETE FROM wellness_monitoring_config WHERE user_id = $1', [userId]);

    // 5. Wellness & Health Tracking
    await client.query('DELETE FROM user_activity_logs WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_health_scores WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_wellness_state WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_engagement WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM daily_wellness_summary WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM prompt_history WHERE user_id = $1', [userId]);

    // 6. Care Circle & Connections
    await client.query('DELETE FROM care_circle WHERE patient_id = $1 OR guardian_id = $1', [
      userId,
    ]);
    await client.query(
      'DELETE FROM user_connections WHERE requester_id = $1 OR addressee_id = $1',
      [userId]
    );
    await client.query('UPDATE user_connections SET requested_by = NULL WHERE requested_by = $1', [
      userId,
    ]);
    await client.query('DELETE FROM user_baselines WHERE user_id = $1', [userId]);

    // A caregiver may have acknowledged another user's active check-in call.
    // Preserve that patient's history while releasing the account FK.
    await client.query(
      'UPDATE checkin_call_episodes SET acknowledged_by = NULL WHERE acknowledged_by = $1 AND user_id <> $1',
      [userId]
    );

    // 7. Notifications
    await client.query('DELETE FROM notifications WHERE user_id = $1', [userId]);

    // 8. Auth & Profile
    await client.query('DELETE FROM auth WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM user_onboarding_profiles WHERE user_id = $1', [userId]);

    // 9. Cuối cùng xóa user
    await client.query('DELETE FROM users WHERE id = $1', [userId]);

    // Commit transaction
    await client.query('COMMIT');
    try {
      retireHealthKey(userId);
    } catch {
      logger.warn('health_key_retirement_pending', { user_id: userId });
    }

    // Invalidate all caches for this user
    await cacheDel(
      `profile:${userId}`,
      `user:name:${userId}`,
      `subscription:${userId}`,
      `tree:summary:${userId}`,
      `tree:history:${userId}`,
      `missions:${userId}`,
      `health:score:${userId}`,
      `wellness:state:${userId}`,
      `wellness:score:${userId}`,
      `engagement:pattern:${userId}`
    );

    // Keep the deletion signal after the source transaction commits. CRM only
    // receives the external user id and performs its own redaction.
    emitCrmEventAsync(
      pool,
      'user.deleted',
      { user_id: String(userId) },
      { event_id: `user.deleted:${userId}` }
    );

    return { ok: true, message: t('success.account_deleted') };
  } catch (err) {
    // Rollback nếu có lỗi
    await client.query('ROLLBACK');

    logger.error('[deleteAccount] failed', {
      userId,
      code: err?.code,
      constraint: err?.constraint,
      message: err?.message,
    });

    return { ok: false, error: t('profile.delete_account_error') };
  } finally {
    client.release();
  }
}

/**
 * Update push notification token
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @param {string} pushToken - Push token
 * @returns {Promise<Object>} - { ok, error }
 */
async function updatePushToken(
  pool,
  userId,
  pushToken,
  fcmToken = null,
  voipToken = null,
  voipEnvironment = null,
  clearVoipToken = false,
  clearRegularPushTokens = false
) {
  try {
    logger.debug('[updatePushToken] set', {
      userId,
      hasToken: Boolean(pushToken),
      hasFcmToken: Boolean(fcmToken),
      hasVoipToken: Boolean(voipToken),
      clearVoipToken,
      clearRegularPushTokens,
    });
    // Clear each token from any other user first (1 device = 1 user).
    if (pushToken) {
      await pool.query(`UPDATE users SET push_token = NULL WHERE push_token = $1 AND id != $2`, [
        pushToken,
        userId,
      ]);
    }
    if (fcmToken) {
      await pool.query(`UPDATE users SET fcm_token = NULL WHERE fcm_token = $1 AND id != $2`, [
        fcmToken,
        userId,
      ]);
    }
    if (voipToken) {
      await pool.query(
        `UPDATE users SET voip_push_token = NULL, voip_push_environment = NULL WHERE voip_push_token = $1 AND id != $2`,
        [voipToken, userId]
      );
    }
    if (clearVoipToken) {
      await pool.query(
        'UPDATE users SET voip_push_token = NULL, voip_push_environment = NULL WHERE id = $1',
        [userId]
      );
    }
    if (clearRegularPushTokens) {
      await pool.query('UPDATE users SET push_token = NULL, fcm_token = NULL WHERE id = $1', [
        userId,
      ]);
    }
    const result = await pool.query(
      `UPDATE users SET push_token = COALESCE($1, push_token), fcm_token = COALESCE($2, fcm_token), ` +
        `voip_push_token = COALESCE($3, voip_push_token), ` +
        `voip_push_environment = CASE WHEN $3::text IS NOT NULL THEN $4 ELSE voip_push_environment END ` +
        `WHERE id = $5`,
      [pushToken || null, fcmToken || null, voipToken || null, voipEnvironment || null, userId]
    );
    logger.debug('[updatePushToken] success', {
      userId,
      rowCount: result.rowCount,
    });
    return { ok: true };
  } catch (err) {
    console.error('[updatePushToken] DB Error:', err.message, err.code);
    return { ok: false, error: t('error.server') };
  }
}

/**
 * Lấy profile tối giản — chỉ dùng cho bootstrap khi app khởi động.
 * 1 query duy nhất, không load care circle / health data nặng.
 * @returns {Promise<Object>} - { ok, profile, error }
 */
async function getBasicProfile(pool, userId) {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.email, u.phone_number, u.full_name, u.display_name, u.profile_address,
              u.avatar_url, u.language_preference, u.consent_version,
              (u.password_hash IS NOT NULL) AS has_password,
              uop.onboarding_completed_at,
              uop.age AS age_range, uop.gender, uop.goal, uop.birth_year,
              TO_CHAR(uop.date_of_birth, 'YYYY-MM-DD') AS date_of_birth
       FROM users u
       LEFT JOIN user_onboarding_profiles uop ON uop.user_id = u.id
       WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [userId]
    );

    if (!rows.length) return { ok: false, error: t('error.user_not_found'), statusCode: 404 };

    const r = rows[0];
    return {
      ok: true,
      profile: {
        id: String(r.id),
        name: r.full_name || r.display_name || (r.email ? r.email.split('@')[0] : `User ${r.id}`),
        email: r.email || null,
        phone: r.phone_number || null,
        address: r.profile_address || null,
        dateOfBirth: r.date_of_birth || null,
        avatarUrl: r.avatar_url || null,
        languagePreference: r.language_preference || 'vi',
        consentVersion: r.consent_version || 'v1.0.0',
        hasPassword: !!r.has_password,
        onboardingCompleted: !!r.onboarding_completed_at,
        ageRange: r.age_range || null,
        checkinAddressing: getHonorifics({ ...r, age: r.age_range, lang: 'vi' }),
        gender: r.gender || null,
        goal: r.goal || null,
      },
    };
  } catch (err) {
    return { ok: false, error: t('error.server') };
  }
}

/**
 * Clear push token for a user (e.g. on logout)
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<void>}
 */
async function clearPushToken(pool, userId) {
  await pool.query(
    'UPDATE users SET push_token = NULL, fcm_token = NULL, voip_push_token = NULL, voip_push_environment = NULL WHERE id = $1',
    [userId]
  );
}

module.exports = {
  getProfile,
  getBasicProfile,
  updateProfile,
  updateAvatar,
  deleteAccount,
  updatePushToken,
  clearPushToken,
};
