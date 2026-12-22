'use strict';

const ROUTINE_REMINDER_HOURS = Object.freeze({ morning: 8, afternoon: 14, evening: 21 });
const ROUTINE_REMINDER_TIMES = Object.freeze(Object.fromEntries(
  Object.entries(ROUTINE_REMINDER_HOURS).map(([slot, hour]) => [
    slot, `${String(hour).padStart(2, '0')}:00`,
  ])
));

module.exports = { ROUTINE_REMINDER_HOURS, ROUTINE_REMINDER_TIMES };
