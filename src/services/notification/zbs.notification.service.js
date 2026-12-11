const { randomUUID } = require('node:crypto');

const ZBS_TEMPLATE_URL = 'https://business.openapi.zalo.me/message/template';
const UNKNOWN_SEND = 'The ZBS request outcome is unknown. Check the tracking ID before resending.';

function normalizeVietnameseMobile(phone) {
  const number = typeof phone === 'string' ? phone.trim().replace(/[\s.()-]/g, '') : '';
  const normalized = number.startsWith('0') ? '84' + number.slice(1) : number.replace(/^\+/, '');
  if (!/^84[1-9]\d{8}$/.test(normalized)) {
    throw new Error('ZBS requires a Vietnamese mobile number.');
  }
  return normalized;
}

function buildZbsTemplateRequest({ phone, templateId, templateData, trackingId }) {
  const template = typeof templateId === 'string' ? templateId.trim() : '';
  if (!template) {
    throw new Error('ZBS requires the ID of an approved template.');
  }
  if (!templateData || typeof templateData !== 'object' || Array.isArray(templateData)) {
    throw new Error('ZBS template data must be a JSON object.');
  }
  const reference = trackingId ?? 'asinu' + randomUUID().replaceAll('-', '');
  if (typeof reference !== 'string' || !/^[a-z0-9]{1,48}$/i.test(reference)) {
    throw new Error('ZBS tracking ID must contain 1–48 letters or digits.');
  }
  return {
    phone: normalizeVietnameseMobile(phone),
    template_id: template,
    template_data: templateData,
    tracking_id: reference,
  };
}

async function sendZbsTemplate(
  input,
  { accessToken = process.env.ZALO_OA_ACCESS_TOKEN, fetchImpl = fetch } = {}
) {
  const body = buildZbsTemplateRequest(input);
  const token = typeof accessToken === 'string' ? accessToken.trim() : '';
  if (!token) throw new Error('ZALO_OA_ACCESS_TOKEN is required to send a ZBS message.');

  let response;
  try {
    response = await fetchImpl(ZBS_TEMPLATE_URL, {
      method: 'POST',
      headers: {
        access_token: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new Error(UNKNOWN_SEND);
  }

  if (response.status === 408 || response.status >= 500) throw new Error(UNKNOWN_SEND);

  const result = await response.json().catch(() => null);
  const errorCode = Number.isInteger(result?.error) ? result.error : null;
  if (!response.ok || (errorCode !== null && errorCode !== 0)) {
    const providerError = errorCode === null ? '' : ', ZBS ' + errorCode;
    throw new Error('ZBS rejected the message (HTTP ' + response.status + providerError + ').');
  }
  if (errorCode !== 0 || typeof result?.data?.msg_id !== 'string' || !result.data.msg_id) {
    throw new Error('ZBS did not confirm acceptance. Check the tracking ID before resending.');
  }

  return { trackingId: body.tracking_id, messageId: result.data.msg_id, status: 'accepted' };
}

module.exports = { buildZbsTemplateRequest, sendZbsTemplate };
