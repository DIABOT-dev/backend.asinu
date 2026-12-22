'use strict';

// Pause food and water logging without dropping existing records.
const foodAndWaterLoggingEnabled = process.env.FOOD_AND_WATER_LOGGING_ENABLED === 'true';
const journalScreenEnabled = process.env.JOURNAL_SCREEN_ENABLED === 'true';
const activeLogTypeFilter = foodAndWaterLoggingEnabled
  ? "log_type <> 'weight'"
  : "log_type NOT IN ('weight', 'water', 'meal')";
const activeMissionFilter = foodAndWaterLoggingEnabled
  ? "mission_key <> 'log_weight'"
  : "mission_key NOT IN ('log_weight', 'log_water', 'log_meal')";

function isLogTypeEnabled(type) {
  return foodAndWaterLoggingEnabled || (type !== 'water' && type !== 'meal');
}

function isMissionEnabled(key) {
  return key !== 'log_weight' &&
    (foodAndWaterLoggingEnabled || (key !== 'log_water' && key !== 'log_meal'));
}

function isAssistantActionEnabled(action) {
  if (action.type === 'navigate') {
    if (action.destination === 'logs') return journalScreenEnabled;
    return isLogTypeEnabled(action.destination);
  }
  return isLogTypeEnabled(action.type === 'query' ? action.topic : action.type);
}

module.exports = {
  foodAndWaterLoggingEnabled, activeLogTypeFilter, activeMissionFilter,
  isLogTypeEnabled, isMissionEnabled, isAssistantActionEnabled,
};
