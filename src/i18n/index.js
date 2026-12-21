/**
 * Backend i18n Module
 * Simple translation function for internationalized messages
 *
 * Usage:
 *   const { t } = require('../i18n');
 *   t('error.server', 'vi')           → 'Lỗi server'
 *   t('error.server', 'en')           → 'Server error'
 *   t('health.glucose_high', 'vi', { value: 300 }) → 'Đường huyết cao bất thường: 300 mg/dL'
 */

const vi = require('./locales/vi.json');
const en = require('./locales/en.json');

const locales = { vi, en };
const messageKeys = new Map();
for (const catalog of [vi, en]) {
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === 'string' && !value.includes('{{')) messageKeys.set(value, key);
  }
}

/**
 * Translate a key to the given language
 * @param {string} key - Translation key (e.g. 'error.server')
 * @param {string} [lang='vi'] - Language code ('vi' or 'en')
 * @param {Object} [params={}] - Interpolation parameters (e.g. { value: 300 })
 * @returns {string} - Translated string
 */
function t(key, lang = 'vi', params = {}) {
  const translations = locales[lang] || locales.vi;
  let text = translations[key] || locales.vi[key] || key;

  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), () => String(v));
    }
  }

  // Keep the role wording consistent in AI prompts and legacy catalog entries.
  // Internal API names such as /api/doctor are intentionally not translated;
  // this only affects text shown to a user or sent to the model.
  // Preserve the approved wording of the check-in notices and question invitation.
  if (typeof text === 'string' && ![
    'checkin.conclusion.disclaimer',
    'checkin.conclusion.ai_notice',
    'notification.doctor_ivr_request_title',
    'doctor_chat.search_question',
    'notification.doctor_consultation_accepted_title',
    'notification.doctor_consultation_accepted_body',
    'notification.doctor_consultation_completed_title',
    'notification.doctor_consultation_completed_body',
  ].includes(key)) {
    text = text.replace(/bác sĩ/gi, 'chuyên gia').replace(/\bdoctor\b/gi, 'specialist');
  }

  return text;
}

/**
 * Get language from request headers
 * @param {Object} req - Express request object
 * @returns {string} - Language code ('vi' or 'en')
 */
function getLang(req) {
  if (!req) return 'vi';
  if (req.lang) return req.lang;
  const acceptLang = req.headers?.['accept-language'] || '';
  return acceptLang.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

function localizeKnownMessage(message, lang = 'vi') {
  const key = messageKeys.get(message);
  return key ? t(key, lang) : message;
}

module.exports = { t, getLang, localizeKnownMessage };
