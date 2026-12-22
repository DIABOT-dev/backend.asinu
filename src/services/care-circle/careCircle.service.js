const { foodAndWaterLoggingEnabled } = require('../../config/logging-availability');
/**
 * CareCircle Service
 * Business logic for care circle connections (invitations, connections, permissions)
 */

const crypto = require('crypto');
const { sendAndSave } = require('../notification/basic.notification.service');
const { t } = require('../../i18n');
const entitlementService = require('../payment/entitlement.service');
const { cacheGet, cacheSet } = require('../../lib/redis');
const { emitCrmEventAsync } = require('../integrations/crm-event.service');
const {
  careCircleFamilyRoleSchema,
  DEFAULT_FAMILY_ROLE,
  careCircleRelationshipSchema,
  careCircleConnectionUpdateSchema,
  familyRoleError,
} = require('../../validation/care-circle-family.schemas');

// =====================================================
// CONSTANTS
// =====================================================

const DEFAULT_PERMISSIONS = {
  can_view_logs: true,
  can_receive_alerts: true,
  can_ack_escalation: true,
};

function hashQrToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const emitCareCircleChange = (pool, connection, status = connection?.status) => {
  if (!connection?.id || connection.requester_id == null || connection.addressee_id == null) return;
  const changeMarker =
    connection.updated_at || connection.accepted_at || connection.created_at || 'unknown';
  emitCrmEventAsync(
    pool,
    'care_circle.updated',
    {
      // The patient is the primary CRM contact for a relationship event. Keep
      // both directional ids below so the CRM can render the full connection.
      user_id: String(connection.requester_id),
      connection_id: String(connection.id),
      patient_user_id: String(connection.requester_id),
      caregiver_user_id: String(connection.addressee_id),
      relationship_type: connection.relationship_type || null,
      role: connection.role || null,
      can_receive_alerts: Boolean(connection.permissions?.can_receive_alerts),
      can_view_logs: Boolean(connection.permissions?.can_view_logs),
      can_ack_escalation: Boolean(connection.permissions?.can_ack_escalation),
      status,
    },
    {
      event_id: `care_circle.updated:${connection.id}:${status}:${String(changeMarker)}`,
    }
  );
};

// =====================================================
// HELPER FUNCTIONS
// =====================================================

/**
 * Normalize permissions object
 * @param {Object} input - Raw permissions input
 * @param {boolean} defaultCanViewLogs - Default for an omitted viewing permission
 * @returns {Object} - Normalized permissions
 */
function normalizePermissions(input, defaultCanViewLogs = DEFAULT_PERMISSIONS.can_view_logs) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ...DEFAULT_PERMISSIONS, can_view_logs: defaultCanViewLogs };
  }
  return {
    can_view_logs:
      input.can_view_logs === undefined ? defaultCanViewLogs : input.can_view_logs === true,
    can_receive_alerts: Boolean(input.can_receive_alerts),
    can_ack_escalation: Boolean(input.can_ack_escalation),
  };
}

/**
 * Get user display name
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<string>} - Display name
 */
async function getUserDisplayName(pool, userId) {
  const cached = await cacheGet(`user:name:${userId}`);
  if (cached) return cached;

  const result = await pool.query(
    'SELECT display_name, full_name, email FROM users WHERE id = $1',
    [userId]
  );
  const user = result.rows[0];
  const name = user?.full_name || user?.display_name || user?.email || t('careCircle.user_label');
  await cacheSet(`user:name:${userId}`, name, 7200); // 2 hours
  return name;
}

/** Get the account's permanent, opaque connection code without exposing its id. */
async function createQrToken(pool, ownerUserId) {
  const candidate = crypto.randomBytes(32).toString('base64url');
  const result = await pool.query(
    `INSERT INTO care_circle_qr_tokens (owner_user_id, token_hash, token_value, expires_at)
     VALUES ($1, $2, $3, NULL)
     ON CONFLICT (owner_user_id) WHERE token_value IS NOT NULL
     DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id
     RETURNING token_value`,
    [ownerUserId, hashQrToken(candidate), candidate]
  );
  // Return the stored code, not the candidate: another device may have created
  // this account's code first. The unique owner index makes this atomic.
  const token = result.rows[0].token_value;
  return {
    token,
    value: `asinu-lite://care-circle/scan?token=${encodeURIComponent(token)}`,
  };
}

async function resolveQrToken(pool, token, scannerUserId, lang = 'vi') {
  const tokenHash = hashQrToken(token);
  const result = await pool.query(
    `SELECT q.owner_user_id, (q.token_value IS NOT NULL) AS permanent,
            COALESCE(NULLIF(TRIM(u.display_name), ''), NULLIF(TRIM(u.full_name), ''), $2) AS name,
            u.avatar_url
     FROM care_circle_qr_tokens q
     JOIN users u ON u.id = q.owner_user_id
     WHERE q.token_hash = $1
       AND q.consumed_at IS NULL
       AND q.revoked_at IS NULL
       AND (q.token_value IS NOT NULL OR q.expires_at > NOW())
     LIMIT 1`,
    [tokenHash, t('careCircle.user_label', lang)]
  );
  const qr = result.rows[0];
  if (!qr) {
    return {
      ok: false,
      error: t('careCircle.qr_invalid_or_expired', lang),
      code: 'CARE_CIRCLE_QR_INVALID',
      statusCode: 410,
    };
  }
  if (Number(qr.owner_user_id) === Number(scannerUserId)) {
    return {
      ok: false,
      error: t('careCircle.qr_cannot_scan_self', lang),
      code: 'CARE_CIRCLE_QR_SELF',
      statusCode: 400,
    };
  }

  const existing = await pool.query(
    `SELECT status
     FROM user_connections
     WHERE LEAST(requester_id, addressee_id) = LEAST($1::integer, $2::integer)
       AND GREATEST(requester_id, addressee_id) = GREATEST($1::integer, $2::integer)
     LIMIT 1`,
    [scannerUserId, qr.owner_user_id]
  );
  if (existing.rowCount > 0) {
    return {
      ok: false,
      error: t('careCircle.connection_exists', lang),
      code: 'CARE_CIRCLE_CONNECTION_EXISTS',
      statusCode: 409,
    };
  }

  return {
    ok: true,
    tokenHash,
    permanent: qr.permanent === true,
    ownerUserId: Number(qr.owner_user_id),
    preview: {
      name: qr.name,
      avatarUrl: qr.avatar_url || null,
    },
  };
}

async function previewQrToken(pool, token, scannerUserId, lang = 'vi') {
  const result = await resolveQrToken(pool, token, scannerUserId, lang);
  if (!result.ok) return result;
  return { ok: true, preview: result.preview };
}

async function createInvitationFromQr(pool, requesterId, data, lang = 'vi') {
  const parsedRole = careCircleFamilyRoleSchema.safeParse(data.role);
  if (!parsedRole.success) return familyRoleError(lang);
  const resolved = await resolveQrToken(pool, data.token, requesterId, lang);
  if (!resolved.ok) return resolved;

  const invitationResult = await createInvitation(
    pool,
    requesterId,
    {
      addressee_id: resolved.ownerUserId,
      relationship_type: data.relationship_type,
      role: parsedRole.data,
      permissions: data.permissions,
      share_notifications: data.share_notifications,
    },
    lang
  );
  if (!invitationResult.ok) return invitationResult;

  // Permanent codes remain usable by other relatives. Only historical,
  // short-lived codes retain their previous one-invitation behavior.
  if (!resolved.permanent) {
    try {
      await pool.query(
        `UPDATE care_circle_qr_tokens
         SET consumed_at = NOW(), consumed_by_user_id = $2
         WHERE token_hash = $1
           AND consumed_at IS NULL
           AND revoked_at IS NULL`,
        [resolved.tokenHash, requesterId]
      );
    } catch (error) {
      // Keep successful legacy invitations; unique pairs prevent duplicates.
      console.error('[care-circle-qr] failed to consume token:', error?.message || error);
    }
  }
  return invitationResult;
}

// =====================================================
// INVITATION OPERATIONS
// =====================================================

/**
 * Create a new invitation
 * @param {Object} pool - Database pool
 * @param {number} requesterId - Requester user ID
 * @param {Object} data - Invitation data
 * @returns {Promise<Object>} - { ok, invitation, error }
 */
async function createInvitation(pool, requesterId, data, lang = 'vi') {
  const { addressee_id, permissions } = data;
  const parsedRelationship = careCircleRelationshipSchema.safeParse(data.relationship_type);
  if (!parsedRelationship.success)
    return { ok: false, statusCode: 400, error: t('error.invalid_data', lang) };
  const relationship_type = parsedRelationship.data;
  const parsedRole = careCircleFamilyRoleSchema.safeParse(data.role);
  if (!parsedRole.success) return familyRoleError(lang);
  const role = parsedRole.data ?? DEFAULT_FAMILY_ROLE;

  // Validate not self-invite
  if (Number(addressee_id) === Number(requesterId)) {
    return { ok: false, error: t('careCircle.cannot_invite_self', lang) };
  }

  const entitlement = await entitlementService.getEntitlement(pool, requesterId);
  const connectionLimit = entitlement.connectionLimit;
  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*) FROM user_connections
     WHERE (requester_id = $1 OR addressee_id = $1) AND status = 'accepted'`,
    [requesterId]
  );
  const connectionCount = Number(countRows[0].count);
  if (connectionCount >= connectionLimit) {
    return {
      ok: false,
      error: entitlement.isAnTam
        ? t('careCircle.premium_limit_reached', lang, { limit: connectionLimit })
        : t('careCircle.upgrade_premium', lang),
      code: 'CARE_CIRCLE_LIMIT',
      statusCode: 403,
    };
  }

  const perms = normalizePermissions(permissions);

  try {
    const result = await pool.query(
      `INSERT INTO user_connections (
        requester_id,
        addressee_id,
        status,
        requested_by,
        relationship_type,
        role,
        permissions,
        requester_shares_notifications,
        created_at,
        updated_at
      ) VALUES ($1,$2,'pending',$1,$3,$4,$5,$6,NOW(),NOW())
      RETURNING *`,
      [requesterId, addressee_id, relationship_type || null, role || null, JSON.stringify(perms), data.share_notifications === true]
    );

    const invitation = result.rows[0];
    emitCareCircleChange(pool, invitation, 'pending');

    // Get requester name for notification
    const requesterName = await getUserDisplayName(pool, requesterId);

    // Save the in-app notification regardless of push availability — even
    // if the addressee has never opened the app on a device with push
    // permission, the invitation must show up in their notification bell
    // when they next sign in. sendAndSave inserts the DB record first and
    // only attempts a push if the token looks like an Expo token, so it's
    // safe to call with push_token: null.
    pool
      .query('SELECT push_token, language_preference FROM users WHERE id = $1', [addressee_id])
      .then((r) => {
        const addressee = r.rows[0];
        if (!addressee) return; // user genuinely doesn't exist — skip
        const lang = addressee.language_preference || 'vi';
        const { t: tt } = require('../../i18n');
        return sendAndSave(
          pool,
          { id: addressee_id, push_token: addressee.push_token || null },
          'care_circle_invitation',
          tt('push.invitation_title', lang),
          tt('push.invitation_body', lang, { name: requesterName }),
          { invitationId: String(invitation.id), senderName: requesterName }
        );
      })
      .catch(() => {});

    return { ok: true, invitation };
  } catch (err) {
    if (err?.code === '23505') {
      return { ok: false, error: t('careCircle.connection_exists', lang), statusCode: 409 };
    }

    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Get invitations for user
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @param {string} direction - 'sent', 'received', or 'all'
 * @returns {Promise<Object>} - { ok, invitations, error }
 */
async function getInvitations(pool, userId, direction = 'all', lang = 'vi') {
  const conditions = [];
  const params = [];

  if (direction === 'sent') {
    params.push(userId);
    conditions.push(`requester_id = $${params.length}`);
  } else if (direction === 'received') {
    params.push(userId);
    conditions.push(`addressee_id = $${params.length}`);
  } else {
    params.push(userId);
    conditions.push(`(requester_id = $${params.length} OR addressee_id = $${params.length})`);
  }

  params.push('pending');
  conditions.push(`status = $${params.length}`);

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const result = await pool.query(
      `SELECT uc.*,
              COALESCE(u1.full_name, u1.display_name) as requester_full_name, u1.email as requester_email, u1.phone_number as requester_phone,
              COALESCE(u2.full_name, u2.display_name) as addressee_full_name, u2.email as addressee_email, u2.phone_number as addressee_phone,
              uop1.gender as requester_gender, uop2.gender as addressee_gender
       FROM user_connections uc
       LEFT JOIN users u1 ON uc.requester_id = u1.id
       LEFT JOIN users u2 ON uc.addressee_id = u2.id
       LEFT JOIN user_onboarding_profiles uop1 ON uop1.user_id = uc.requester_id
       LEFT JOIN user_onboarding_profiles uop2 ON uop2.user_id = uc.addressee_id
       ${whereClause} ORDER BY uc.created_at DESC`,
      params
    );
    return { ok: true, invitations: result.rows };
  } catch (err) {
    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Accept an invitation
 * @param {Object} pool - Database pool
 * @param {number} invitationId - Invitation ID
 * @param {number} userId - Addressee user ID
 * @returns {Promise<Object>} - { ok, connection, error }
 */
async function acceptInvitation(pool, invitationId, userId, lang = 'vi') {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: [pending] } = await client.query(
      `SELECT requester_id FROM user_connections
        WHERE id = $1 AND addressee_id = $2 AND status = 'pending' FOR UPDATE`,
      [invitationId, userId]
    );
    if (!pending) {
      await client.query('ROLLBACK');
      return { ok: false, error: t('careCircle.invitation_not_found', lang), statusCode: 404 };
    }

    const participants = [Number(pending.requester_id), Number(userId)].sort((a, b) => a - b);
    // Existing accepted rows cannot lock the empty range for a first connection.
    // Serialize every acceptance involving either account before counting slots.
    for (const participant of participants) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), $2::integer)', [
        'care-circle-connection', participant,
      ]);
    }
    const { rows: counts } = await client.query(
      `SELECT participant.id, COUNT(c.id) AS count
         FROM unnest($1::integer[]) AS participant(id)
         LEFT JOIN user_connections c
           ON c.status = 'accepted' AND participant.id IN (c.requester_id, c.addressee_id)
        GROUP BY participant.id`,
      [participants]
    );
    for (const { id, count } of counts) {
      const entitlement = await entitlementService.getEntitlement(client, id);
      if (Number(count) < entitlement.connectionLimit) continue;
      await client.query('ROLLBACK');
      const key = id === Number(pending.requester_id)
        ? 'careCircle.requester_limit_reached'
        : entitlement.isAnTam ? 'careCircle.premium_limit_reached' : 'careCircle.upgrade_premium_accept';
      return {
        ok: false,
        error: t(key, lang, { limit: entitlement.connectionLimit }),
        code: 'CARE_CIRCLE_LIMIT',
        statusCode: 403,
      };
    }

    const result = await client.query(
      `UPDATE user_connections
       SET status = 'accepted', accepted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND addressee_id = $2 AND status = 'pending'
       RETURNING *`,
      [invitationId, userId]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, error: t('careCircle.invitation_not_found', lang), statusCode: 404 };
    }

    await client.query('COMMIT');

    // Fetch full connection with user names (same shape as getConnections)
    const fullResult = await pool.query(
      `SELECT uc.*,
              COALESCE(u1.full_name, u1.display_name) as requester_full_name, u1.email as requester_email, u1.phone_number as requester_phone,
              COALESCE(u2.full_name, u2.display_name) as addressee_full_name, u2.email as addressee_email, u2.phone_number as addressee_phone,
              uop1.gender as requester_gender, uop2.gender as addressee_gender
       FROM user_connections uc
       LEFT JOIN users u1 ON uc.requester_id = u1.id
       LEFT JOIN users u2 ON uc.addressee_id = u2.id
       LEFT JOIN user_onboarding_profiles uop1 ON uop1.user_id = uc.requester_id
       LEFT JOIN user_onboarding_profiles uop2 ON uop2.user_id = uc.addressee_id
       WHERE uc.id = $1`,
      [result.rows[0].id]
    );
    const connection = fullResult.rows[0] || result.rows[0];
    emitCareCircleChange(pool, connection, 'active');

    // Get accepter name for notification
    const accepterName = await getUserDisplayName(pool, userId);

    // Send push + save in-app notification (non-blocking)
    pool
      .query('SELECT id, push_token, language_preference FROM users WHERE id = $1', [
        connection.requester_id,
      ])
      .then((r) => {
        const requester = r.rows[0];
        if (!requester) return;
        const lang = requester.language_preference || 'vi';
        const title = t('push.accepted_title', lang);
        const body = t('push.accepted_body', lang, { name: accepterName });
        return sendAndSave(
          pool,
          { id: requester.id, push_token: requester.push_token },
          'care_circle_accepted',
          title,
          body,
          {
            accepterName,
            connectionId: String(connection.id),
          }
        );
      })
      .catch(() => {});

    return { ok: true, connection };
  } catch (err) {
    console.error('[acceptInvitation] failed:', {
      invitationId,
      userId,
      code: err?.code,
      message: err?.message,
      stack: err?.stack,
    });
    await client.query('ROLLBACK').catch(() => {});
    return { ok: false, error: t('error.server', lang) };
  } finally {
    client.release();
  }
}

/**
 * Reject an invitation
 * @param {Object} pool - Database pool
 * @param {number} invitationId - Invitation ID
 * @param {number} userId - Addressee user ID
 * @returns {Promise<Object>} - { ok, invitation, error }
 */
async function rejectInvitation(pool, invitationId, userId, lang = 'vi') {
  try {
    // DELETE (not UPDATE) so the unique pair index doesn't block a future invite
    // in either direction between these two users.
    const result = await pool.query(
      `DELETE FROM user_connections
       WHERE id = $1 AND addressee_id = $2 AND status = 'pending'
       RETURNING *`,
      [invitationId, userId]
    );

    if (result.rows.length === 0) {
      return { ok: false, error: t('careCircle.invitation_not_found', lang), statusCode: 404 };
    }

    const invitation = { ...result.rows[0], status: 'rejected' };

    // Notify the requester that their invite was declined (non-blocking)
    const rejecterName = await getUserDisplayName(pool, userId);
    pool
      .query('SELECT id, push_token, language_preference FROM users WHERE id = $1', [
        invitation.requester_id,
      ])
      .then((r) => {
        const requester = r.rows[0];
        if (!requester) return;
        const lang = requester.language_preference || 'vi';
        const title = t('push.rejected_title', lang);
        const body = t('push.rejected_body', lang, { name: rejecterName });
        return sendAndSave(
          pool,
          { id: requester.id, push_token: requester.push_token },
          'care_circle_rejected',
          title,
          body,
          {
            rejecterName,
            invitationId: String(invitation.id),
          }
        );
      })
      .catch(() => {});

    return { ok: true, invitation };
  } catch (err) {
    console.error('[rejectInvitation] failed:', {
      invitationId,
      userId,
      code: err?.code,
      message: err?.message,
      stack: err?.stack,
    });
    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Cancel a pending invitation (sender only)
 * @param {Object} pool - Database pool
 * @param {number} invitationId - Invitation ID
 * @param {number} requesterId - User who originally sent the invitation
 * @returns {Promise<Object>} - { ok, error }
 */
async function cancelInvitation(pool, invitationId, requesterId, lang = 'vi') {
  try {
    const result = await pool.query(
      `DELETE FROM user_connections
       WHERE id = $1 AND requester_id = $2 AND status = 'pending'
       RETURNING id`,
      [invitationId, requesterId]
    );

    if (result.rows.length === 0) {
      return { ok: false, error: t('careCircle.invitation_not_found', lang), statusCode: 404 };
    }

    return { ok: true };
  } catch (err) {
    return { ok: false, error: t('error.server', lang) };
  }
}

// =====================================================
// CONNECTION OPERATIONS
// =====================================================

/**
 * Get all accepted connections for user
 * @param {Object} pool - Database pool
 * @param {number} userId - User ID
 * @returns {Promise<Object>} - { ok, connections, error }
 */
async function getConnections(pool, userId, lang = 'vi') {
  try {
    const result = await pool.query(
      `SELECT uc.*,
              u1.avatar_url as requester_avatar_url,
              u2.avatar_url as addressee_avatar_url,
              COALESCE(u1.full_name, u1.display_name) as requester_full_name, u1.email as requester_email, u1.phone_number as requester_phone,
              COALESCE(u2.full_name, u2.display_name) as addressee_full_name, u2.email as addressee_email, u2.phone_number as addressee_phone,
              uop1.gender as requester_gender, uop2.gender as addressee_gender
       FROM user_connections uc
       LEFT JOIN users u1 ON uc.requester_id = u1.id
       LEFT JOIN users u2 ON uc.addressee_id = u2.id
       LEFT JOIN user_onboarding_profiles uop1 ON uop1.user_id = uc.requester_id
       LEFT JOIN user_onboarding_profiles uop2 ON uop2.user_id = uc.addressee_id
       WHERE uc.status = 'accepted'
         AND (uc.requester_id = $1 OR uc.addressee_id = $1)
       ORDER BY uc.updated_at DESC`,
      [userId]
    );
    return { ok: true, connections: result.rows };
  } catch (err) {
    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Delete/remove a connection
 * @param {Object} pool - Database pool
 * @param {number} connectionId - Connection ID
 * @param {number} userId - User ID (must be part of connection)
 * @returns {Promise<Object>} - { ok, connection, error }
 */
async function deleteConnection(pool, connectionId, userId, lang = 'vi') {
  try {
    // DELETE (not UPDATE status='removed') so the unique pair index doesn't
    // block a future invite between these two users.
    const result = await pool.query(
      `DELETE FROM user_connections
       WHERE id = $1 AND (requester_id = $2 OR addressee_id = $2)
       RETURNING *`,
      [connectionId, userId]
    );

    if (result.rows.length === 0) {
      return { ok: false, error: t('careCircle.connection_not_found', lang), statusCode: 404 };
    }

    const connection = result.rows[0];
    emitCareCircleChange(pool, connection, 'inactive');
    const otherUserId =
      Number(connection.requester_id) === Number(userId)
        ? connection.addressee_id
        : connection.requester_id;

    // Notify the other user that the connection was removed (non-blocking)
    const removerName = await getUserDisplayName(pool, userId);
    pool
      .query('SELECT id, push_token, language_preference FROM users WHERE id = $1', [otherUserId])
      .then((r) => {
        const other = r.rows[0];
        if (!other) return;
        const lang = other.language_preference || 'vi';
        const title = t('push.removed_title', lang);
        const body = t('push.removed_body', lang, { name: removerName });
        return sendAndSave(
          pool,
          { id: other.id, push_token: other.push_token },
          'care_circle_removed',
          title,
          body,
          {
            removerName,
            connectionId: String(connection.id),
          }
        );
      })
      .catch(() => {});

    return { ok: true, connection };
  } catch (err) {
    console.error('[deleteConnection] failed:', {
      connectionId,
      userId,
      code: err?.code,
      message: err?.message,
    });
    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Update a connection (relationship_type, role)
 * @param {Object} pool - Database pool
 * @param {number} connectionId - Connection ID
 * @param {number} userId - User ID (must be part of connection)
 * @param {Object} data - Update data
 * @returns {Promise<Object>} - { ok, connection, error }
 */
async function updateConnection(pool, connectionId, userId, data, lang = 'vi') {
  const parsed = careCircleConnectionUpdateSchema.safeParse(data || {});
  if (!parsed.success) {
    if (parsed.error.issues.some((issue) => issue.path[0] === 'role')) return familyRoleError(lang);
    const emptyUpdate = parsed.error.issues.some(
      (issue) => issue.message === 'careCircle.need_at_least_one_field'
    );
    return {
      ok: false,
      error: t(emptyUpdate ? 'careCircle.need_at_least_one_field' : 'error.invalid_data', lang),
      statusCode: 400,
    };
  }
  const { relationship_type, role } = parsed.data;

  try {
    // First verify the user is part of this connection
    const checkResult = await pool.query(
      `SELECT * FROM user_connections 
       WHERE id = $1 AND (requester_id = $2 OR addressee_id = $2) AND status = 'accepted'`,
      [connectionId, userId]
    );

    if (checkResult.rows.length === 0) {
      return { ok: false, error: t('careCircle.connection_not_found', lang), statusCode: 404 };
    }

    // Build dynamic update query
    const updates = [];
    const values = [];
    let paramIndex = 1;

    if (relationship_type !== undefined) {
      updates.push(`relationship_type = $${paramIndex}`);
      values.push(relationship_type);
      paramIndex++;
    }

    if (role !== undefined) {
      updates.push(`role = $${paramIndex}`);
      values.push(role);
      paramIndex++;
    }

    updates.push(`updated_at = NOW()`);
    values.push(connectionId, userId);

    const updateQuery = `
      UPDATE user_connections
      SET ${updates.join(', ')}
      WHERE id = $${paramIndex} AND (requester_id = $${paramIndex + 1} OR addressee_id = $${paramIndex + 1})
      RETURNING *
    `;

    await pool.query(updateQuery, values);

    // Re-fetch with user names joined
    const { rows } = await pool.query(
      `SELECT uc.*,
              COALESCE(u1.full_name, u1.display_name) as requester_full_name, u1.email as requester_email, u1.phone_number as requester_phone,
              COALESCE(u2.full_name, u2.display_name) as addressee_full_name, u2.email as addressee_email, u2.phone_number as addressee_phone,
              uop1.gender as requester_gender, uop2.gender as addressee_gender
       FROM user_connections uc
       JOIN users u1 ON u1.id = uc.requester_id
       JOIN users u2 ON u2.id = uc.addressee_id
       LEFT JOIN user_onboarding_profiles uop1 ON uop1.user_id = uc.requester_id
       LEFT JOIN user_onboarding_profiles uop2 ON uop2.user_id = uc.addressee_id
       WHERE uc.id = $1`,
      [connectionId]
    );

    emitCareCircleChange(pool, rows[0], 'active');
    return { ok: true, connection: rows[0] };
  } catch (err) {
    return { ok: false, error: t('error.server', lang) };
  }
}

/**
 * Update permissions for an existing connection
 * @param {Object} pool - Database pool
 * @param {number} connectionId - Connection ID
 * @param {number} userId - User ID (must be the requester/patient)
 * @param {Object} newPermissions - New permissions object
 * @returns {Promise<Object>} - { ok, connection, error }
 */
async function updateConnectionPermissions(
  pool,
  connectionId,
  userId,
  newPermissions,
  lang = 'vi',
  { patch = false, expected = {} } = {}
) {
  // The invitation default must not re-enable revoked access in an existing connection.
  const perms = patch
    ? Object.fromEntries(
        Object.entries(newPermissions).filter(
          ([key, value]) =>
            ['can_receive_alerts', 'can_ack_escalation'].includes(key) && typeof value === 'boolean'
        )
      )
    : normalizePermissions(newPermissions, false);
  try {
    // Only the original requester (the user who invited and set the
    // initial permissions) is allowed to change them later. Without this
    // check, the addressee (e.g. a caregiver) could PUT their own
    // permissions to grant themselves can_view_logs / can_receive_alerts
    // without the data-owner's consent.
    const result = await pool.query(
      `UPDATE user_connections
       SET permissions = CASE WHEN $4::boolean THEN COALESCE(permissions,'{}'::jsonb) || $1::jsonb ELSE $1::jsonb END, updated_at = NOW()
       WHERE id = $2 AND requester_id = $3 AND status = 'accepted'
         AND ($5::boolean IS NULL OR COALESCE((permissions->>'can_receive_alerts')::boolean,FALSE)=$5)
         AND ($6::boolean IS NULL OR COALESCE((permissions->>'can_ack_escalation')::boolean,FALSE)=$6)
       RETURNING id`,
      [
        JSON.stringify(perms),
        connectionId,
        userId,
        patch,
        expected.can_receive_alerts ?? null,
        expected.can_ack_escalation ?? null,
      ]
    );
    if (result.rows.length === 0) {
      return { ok: false, error: t('careCircle.connection_not_found', lang), statusCode: 404 };
    }
    // Re-fetch with user names joined
    const { rows } = await pool.query(
      `SELECT uc.*,
              COALESCE(u1.full_name, u1.display_name) as requester_full_name, u1.email as requester_email, u1.phone_number as requester_phone,
              COALESCE(u2.full_name, u2.display_name) as addressee_full_name, u2.email as addressee_email, u2.phone_number as addressee_phone,
              uop1.gender as requester_gender, uop2.gender as addressee_gender
       FROM user_connections uc
       JOIN users u1 ON u1.id = uc.requester_id
       JOIN users u2 ON u2.id = uc.addressee_id
       LEFT JOIN user_onboarding_profiles uop1 ON uop1.user_id = uc.requester_id
       LEFT JOIN user_onboarding_profiles uop2 ON uop2.user_id = uc.addressee_id
       WHERE uc.id = $1`,
      [result.rows[0].id]
    );
    const conn = rows[0];
    emitCareCircleChange(pool, conn, 'active');

    // Notify the OTHER user that their permissions changed (non-blocking)
    const otherUserId =
      Number(conn.requester_id) === Number(userId) ? conn.addressee_id : conn.requester_id;
    const changerName = await getUserDisplayName(pool, userId);
    pool
      .query('SELECT id, push_token, language_preference FROM users WHERE id = $1', [otherUserId])
      .then((r) => {
        const other = r.rows[0];
        if (!other) return;
        const lang = other.language_preference || 'vi';
        return sendAndSave(
          pool,
          { id: other.id, push_token: other.push_token },
          'care_circle_permission_changed',
          t('push.permission_changed_title', lang),
          t('push.permission_changed_body', lang, { name: changerName }),
          { changerName, connectionId: String(conn.id) }
        );
      })
      .catch(() => {});

    return { ok: true, connection: conn };
  } catch (err) {
    console.error('[updateConnectionPermissions] failed:', {
      connectionId,
      userId,
      code: err?.code,
      message: err?.message,
    });
    return { ok: false, error: t('error.server', lang) };
  }
}

// =====================================================
// EXPORTS
// =====================================================

// =====================================================
// CAREGIVER DATA ACCESS
// =====================================================

const caregiverAccessSql = `SELECT id FROM user_connections
     WHERE status = 'accepted'
       AND LEAST(requester_id, addressee_id) = LEAST($1::integer, $2::integer)
       AND GREATEST(requester_id, addressee_id) = GREATEST($1::integer, $2::integer)
       AND CASE WHEN requester_id = $1
         THEN permissions->'can_view_logs' = 'true'::jsonb
         ELSE addressee_can_view_logs
       END
     LIMIT 1`;

/**
 * Verify caregiver has can_view_logs permission for a patient
 * @param {Object} pool - Database pool
 * @param {number} caregiverId - Caregiver user ID
 * @param {number} patientId - Patient user ID
 * @returns {Promise<boolean>} - true if access granted
 */
async function verifyCaregiverAccess(pool, caregiverId, patientId) {
  if (Number(caregiverId) === Number(patientId)) return false;
  const { rows } = await pool.query(caregiverAccessSql, [patientId, caregiverId]);
  return rows.length > 0;
}

/** Each participant can change only consent for their OWN health profile. */
async function updateHealthAccess(pool, connectionId, ownerId, canViewLogs, lang = 'vi') {
  const { rows } = await pool.query(
    `UPDATE user_connections
     SET permissions = CASE WHEN requester_id = $2
           THEN jsonb_set(permissions, '{can_view_logs}', to_jsonb($3::boolean))
           ELSE permissions END,
         addressee_can_view_logs = CASE WHEN addressee_id = $2
           THEN $3::boolean ELSE addressee_can_view_logs END,
         updated_at = NOW()
     WHERE id = $1 AND status = 'accepted'
       AND (requester_id = $2 OR addressee_id = $2)
     RETURNING id, requester_id, addressee_id, status, permissions,
               addressee_can_view_logs, updated_at`,
    [connectionId, ownerId, canViewLogs]
  );
  if (!rows.length) {
    return { ok: false, statusCode: 404, error: t('careCircle.connection_not_found', lang) };
  }
  return { ok: true, connection: rows[0] };
}

async function updateNotificationAccess(pool, connectionId, ownerId, shareNotifications, lang = 'vi') {
  const { rows } = await pool.query(
    `UPDATE user_connections
     SET requester_shares_notifications = CASE WHEN requester_id = $2
           THEN $3::boolean ELSE requester_shares_notifications END,
         addressee_shares_notifications = CASE WHEN addressee_id = $2
           THEN $3::boolean ELSE addressee_shares_notifications END
     WHERE id = $1 AND status = 'accepted'
       AND requester_id <> addressee_id AND (requester_id = $2 OR addressee_id = $2)
     RETURNING requester_shares_notifications, addressee_shares_notifications`,
    [connectionId, ownerId, shareNotifications]
  );
  if (!rows.length) {
    return { ok: false, statusCode: 404, error: t('careCircle.connection_not_found', lang) };
  }
  return { ok: true, access: rows[0] };
}

/**
 * Get patient's recent logs visible to caregiver
 * @param {Object} pool - Database pool
 * @param {number} patientId - Patient user ID
 * @param {number} days - Number of days to look back
 * @returns {Promise<Array>} - Log rows
 */
async function getCaregiverLogs(pool, patientId, days = 7) {
  const { rows } = await pool.query(
    `SELECT lc.id, lc.log_type, lc.occurred_at, lc.note, lc.metadata,
            CASE
              WHEN bp.log_id IS NOT NULL THEN jsonb_build_object(
                'systolic', bp.systolic, 'diastolic', bp.diastolic, 'unit', bp.unit)
              WHEN glucose.log_id IS NOT NULL THEN jsonb_build_object(
                'value', glucose.value, 'unit', glucose.unit)
              WHEN meal.log_id IS NOT NULL THEN jsonb_build_object('meal_text', meal.meal_text)
            END AS detail
     FROM logs_common lc
     LEFT JOIN blood_pressure_logs bp ON bp.log_id = lc.id AND lc.log_type IN ('bp', 'blood_pressure')
     LEFT JOIN glucose_logs glucose ON glucose.log_id = lc.id AND lc.log_type = 'glucose'
     LEFT JOIN meal_logs meal ON meal.log_id = lc.id AND lc.log_type = 'meal'
     WHERE lc.user_id = $1 AND lc.occurred_at > NOW() - INTERVAL '${days} days'
       AND lc.occurred_at <= NOW()
       AND (${foodAndWaterLoggingEnabled} OR lc.log_type NOT IN ('water', 'meal'))
     ORDER BY lc.occurred_at DESC
     LIMIT 50`,
    [patientId]
  );
  return rows;
}

/**
 * Get patient's recent check-in sessions visible to caregiver
 * @param {Object} pool - Database pool
 * @param {number} patientId - Patient user ID
 * @param {number} days - Number of days to look back
 * @returns {Promise<Array>} - Session rows
 */
async function getCaregiverCheckins(pool, patientId, days = 14) {
  const { rows } = await pool.query(
    `SELECT id, session_date, initial_status, current_status, flow_state,
            triage_summary, triage_severity, family_alerted, emergency_triggered,
            resolved_at, created_at
     FROM health_checkins
     WHERE user_id = $1 AND session_date >= CURRENT_DATE - INTERVAL '${days} days'
     ORDER BY session_date DESC`,
    [patientId]
  );
  return rows;
}

/**
 * Get patient display name
 * @param {Object} pool - Database pool
 * @param {number} patientId - Patient user ID
 * @returns {Promise<string>} - Display name
 */
async function getPatientName(pool, patientId) {
  const { rows } = await pool.query(`SELECT display_name, full_name FROM users WHERE id = $1`, [
    patientId,
  ]);
  return rows[0]?.display_name || rows[0]?.full_name || '';
}

module.exports = {
  // Helpers
  normalizePermissions,
  getUserDisplayName,
  createQrToken,
  previewQrToken,
  createInvitationFromQr,

  // Invitations
  createInvitation,
  getInvitations,
  acceptInvitation,
  rejectInvitation,
  cancelInvitation,

  // Connections
  getConnections,
  deleteConnection,
  updateConnection,
  updateConnectionPermissions,
  updateHealthAccess,
  updateNotificationAccess,

  // Caregiver data access
  caregiverAccessSql,
  verifyCaregiverAccess,
  getCaregiverLogs,
  getCaregiverCheckins,
  getPatientName,
};
