const dotenv = require('dotenv');
const {
  buildZbsTemplateRequest,
  sendZbsTemplate,
} = require('../src/services/notification/zbs.notification.service');

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--send')) {
    throw new Error('Usage: npm run zalo:send-test [-- --send]');
  }

  dotenv.config({ quiet: true });
  const phone = process.env.ZALO_ZBS_TEST_PHONE;
  const templateId = process.env.ZALO_ZBS_TEST_TEMPLATE_ID;
  const rawTemplateData = process.env.ZALO_ZBS_TEST_TEMPLATE_DATA;
  const missing = [
    ['ZALO_ZBS_TEST_PHONE', phone],
    ['ZALO_ZBS_TEST_TEMPLATE_ID', templateId],
    ['ZALO_ZBS_TEST_TEMPLATE_DATA', rawTemplateData],
  ].filter(([, value]) => !value?.trim());
  if (missing.length) {
    throw new Error('Missing test values: ' + missing.map(([name]) => name).join(', '));
  }

  let templateData;
  try {
    templateData = JSON.parse(rawTemplateData);
  } catch {
    throw new Error('ZALO_ZBS_TEST_TEMPLATE_DATA must be valid JSON.');
  }
  const input = { phone, templateId, templateData };
  const body = buildZbsTemplateRequest(input);
  if (args[0] !== '--send') {
    const accessTokenConfigured = Boolean(process.env.ZALO_OA_ACCESS_TOKEN?.trim());
    console.log(JSON.stringify({ mode: 'dry-run', valid: true, accessTokenConfigured }));
    return;
  }

  console.log('ZBS test tracking ID: ' + body.tracking_id);
  const response = await sendZbsTemplate({ ...input, trackingId: body.tracking_id });
  console.log(JSON.stringify(response));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
