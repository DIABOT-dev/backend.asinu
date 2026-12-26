const { t } = require('../../i18n');
const { getHonorifics } = require('../../lib/honorifics');

async function sendCareCircleNotification(
  pool,
  recipientId,
  event,
  name,
  data,
  { requirePushToken = false } = {}
) {
  const {
    rows: [recipient],
  } = await pool.query(
    `SELECT u.push_token, COALESCE(u.language_preference, 'vi') AS lang,
            profile.date_of_birth, profile.birth_year, profile.age, profile.gender
       FROM users u
       LEFT JOIN user_onboarding_profiles profile ON profile.user_id = u.id
      WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [recipientId]
  );
  if (!recipient || (requirePushToken && !recipient.push_token)) {
    return { ok: false, error: t('error.no_push_token') };
  }

  const { lang } = recipient;
  const { honorific } = getHonorifics(recipient);
  // The dispatcher also imports the legacy push transport.
  const { sendAndSave } = require('./basic.notification.service');
  const ok = await sendAndSave(
    pool,
    recipientId,
    `care_circle_${event}`,
    t(`push.${event}_title`, lang),
    t(`push.${event}_body`, lang, { name, honorific }),
    data
  );
  return { ok };
}

module.exports = { sendCareCircleNotification };
