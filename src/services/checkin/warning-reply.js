'use strict';

const { isNone, isUnknown, textOf } = require('../../core/checkin/triage-facts');
const { matchOfferedAnswer } = require('./adaptive-question.service');

const WARNING_PAGE_SIZE = 6;

function warningChoiceBatches(choices, groupByTopic) {
  const groups = new Map();
  for (const choice of choices) {
    const key = groupByTopic ? choice.screenId || choice.warningGroup : undefined;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(choice);
  }
  return [...groups.values()].flatMap(group => {
    const batches = [];
    for (let offset = 0; offset < group.length; offset += WARNING_PAGE_SIZE) {
      batches.push(group.slice(offset, offset + WARNING_PAGE_SIZE));
    }
    return batches;
  });
}

function readWarningReply(question, answer) {
  if (isNone(answer)) return { status: 'denied', choices: [] };
  if (isUnknown(answer)) return { status: 'unknown', choices: [] };
  const choices = question.choices || [];
  const labels = matchOfferedAnswer(answer, choices.map((choice) => choice.label));
  if (!labels?.length) return { status: 'unresolved', choices: [] };
  return {
    status: 'confirmed',
    choices: choices.filter((choice) => labels.includes(choice.label)),
  };
}

function warningBatches(questions, answers) {
  const batches = new Map();
  for (const [answerIndex, { answer }] of answers.entries()) {
    const question = questions[answerIndex];
    if (question?.field !== 'red_flags') continue;
    const keys = question.warningKeys || (question.choices || []).map((choice) => choice.label);
    const key = JSON.stringify([...new Set(keys)].sort());
    const reply = readWarningReply(question, answer);
    const value = textOf(answer);
    batches.set(key, {
      keys, value,
      status: ['confirmed', 'denied'].includes(reply.status) ? 'reported' : reply.status,
      codes: reply.choices.map((choice) => choice.id),
      confirmedLabels: reply.choices.map((choice) => choice.label),
      evidence: { answerIndex, quote: value },
      ...(batches.has(key) ? { clarified: true } : {}),
    });
  }
  return [...batches.values()];
}

module.exports = { WARNING_PAGE_SIZE, warningChoiceBatches, readWarningReply, warningBatches };
