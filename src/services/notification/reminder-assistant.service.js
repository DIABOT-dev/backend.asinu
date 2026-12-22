'use strict';

const enabled = () => false;

async function fixedSchedule() {
  throw Object.assign(new Error('Routine reminder times are fixed'), {
    code: 'REMINDER_ASSISTANT_DISABLED',
    statusCode: 404,
  });
}

module.exports = { enabled, plan: fixedSchedule, execute: fixedSchedule };
