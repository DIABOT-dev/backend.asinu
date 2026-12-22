const { PREFIX, encryptHealthField } = require('../../security/health-field-encryption');

async function getNationalIdentifierLastFour(pool, userId) {
  const { rows } = await pool.query(
    'SELECT last_four FROM user_national_identifiers WHERE user_id = $1',
    [userId]
  );
  return rows[0]?.last_four ?? null;
}

async function updateNationalIdentifier(pool, userId, input) {
  if (input === null) {
    await pool.query('DELETE FROM user_national_identifiers WHERE user_id = $1', [userId]);
    return { ok: true, nationalIdentifierLast4: null };
  }

  const number = typeof input === 'string' ? input.trim() : '';
  if (!/^[0-9]{12}$/.test(number)) {
    return { ok: false, statusCode: 400, errorKey: 'profile.national_identifier_invalid' };
  }

  let encrypted;
  try {
    encrypted = encryptHealthField(userId, 'user_national_identifiers.encrypted_number', number);
  } catch {
    return { ok: false, statusCode: 503, errorKey: 'profile.national_identifier_unavailable' };
  }
  if (!encrypted.startsWith(PREFIX)) {
    return { ok: false, statusCode: 503, errorKey: 'profile.national_identifier_unavailable' };
  }

  const { rows } = await pool.query(
    `INSERT INTO user_national_identifiers (user_id, encrypted_number, last_four)
     SELECT id, $2, $3 FROM users WHERE id = $1 AND deleted_at IS NULL
     ON CONFLICT (user_id) DO UPDATE
     SET encrypted_number = EXCLUDED.encrypted_number, last_four = EXCLUDED.last_four, updated_at = NOW()
     RETURNING last_four`,
    [userId, encrypted, number.slice(-4)]
  );
  if (!rows.length) return { ok: false, statusCode: 404, errorKey: 'error.user_not_found' };
  return { ok: true, nationalIdentifierLast4: rows[0].last_four };
}

module.exports = { getNationalIdentifierLastFour, updateNationalIdentifier };
