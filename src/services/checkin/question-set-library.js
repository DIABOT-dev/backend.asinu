'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { BODY_LOCATIONS } = require('./body-location');
const { t } = require('../../i18n');
const logger = require('../../lib/logger');
const { assertAiConsent, withPublicAiTemplate } = require('../ai/ai-consent.service');
const {
  checkinAiWaitSignal, reportCheckinQuestionStage, withCheckinAiWait,
} = require('../ai/checkin-wait-policy.service');

// Advance this version when the meaning of a stored question contract changes.
const VERSION = 1;
const jobsByPool = new WeakMap();
const EMBEDDING_URL = 'http://127.0.0.1:3312/rank';

function usable(pack) {
  return pack?.first?.field === 'symptoms' && typeof pack.first.question === 'string' &&
    Array.isArray(pack.first.choices) && pack.first.choices.length > 0 &&
    Array.isArray(pack.preparedFollowups);
}

function materialize(row, regions, lang, addressing) {
  const pack = structuredClone(row.pack);
  const groups = regions.map(region => pack.first.symptomGroups?.find(group => group.key === region));
  if (row.area_keys.length === 1) return pack;
  if (groups.some(group => !group)) return null;
  const choices = regions.flatMap(region => pack.first.choices.filter(choice => choice.region === region));
  if (regions.some(region => !choices.some(choice => choice.region === region))) return null;
  pack.first.choices = choices;
  if (row.area_keys.length !== regions.length) {
    const keys = new Set(choices.map(choice => `character:${choice.id}`));
    // A broader pack's shared questions may refer to a region being removed.
    pack.preparedFollowups = pack.preparedFollowups.filter(item => keys.has(item.key));
    pack.first.question = regions.length === 1 ? groups[0].label
      : t('checkin.triage.question.symptoms_selected', lang, addressing);
  }
  if (groups.length > 1) pack.first.symptomGroups = groups;
  else delete pack.first.symptomGroups;
  return pack;
}

function combine(rows, regions, lang, addressing) {
  const first = {
    field: 'symptoms', origin: 'ai', question: t('checkin.triage.question.symptoms_selected', lang, addressing),
    choices: [], symptomGroups: [],
  };
  const preparedFollowups = [];
  const usedLabels = new Set();
  for (const region of regions) {
    const row = rows.find(candidate => candidate.area_keys.includes(region));
    if (!row) return null;
    const pack = materialize(row, [region], lang, addressing);
    if (!pack) return null;
    const choices = pack.first.choices.filter(choice => !usedLabels.has(choice.label.trim().normalize('NFC').toLocaleLowerCase()));
    if (!choices.length) return null;
    first.symptomGroups.push({ key: region, label: pack.first.question });
    for (const [index, choice] of choices.entries()) {
      usedLabels.add(choice.label.trim().normalize('NFC').toLocaleLowerCase());
      const id = `${region}_${index + 1}`;
      const detail = pack.preparedFollowups.find(item => item.key === `character:${choice.id}`);
      first.choices.push({ ...choice, id, region });
      if (detail) preparedFollowups.push({ ...detail, key: `character:${id}` });
    }
  }
  return { first, preparedFollowups };
}

async function orderPacks(packs, note) {
  if (packs.length < 2 || typeof note !== 'string' || !note.trim()) return packs;
  try {
    const response = await fetch(EMBEDDING_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(1200),
      body: JSON.stringify({
        query: note.slice(0, 600),
        candidates: packs.map(pack => pack.first.choices.map(choice => choice.label).join('. ').slice(0, 1200)),
      }),
    });
    if (response.ok) {
      const { order } = await response.json();
      if (Array.isArray(order) && order.length === packs.length && new Set(order).size === packs.length &&
          order.every(index => Number.isInteger(index) && index >= 0 && index < packs.length))
        return order.map(index => packs[index]);
    }
  } catch {
    // Region-compatible packs remain available during a local model restart.
  }
  return packs;
}

async function waitForJob(job) {
  const report = AsyncLocalStorage.bind(reportCheckinQuestionStage);
  const signal = checkinAiWaitSignal();
  signal?.throwIfAborted();
  if (job.stage) report(job.stage);
  job.listeners.add(report);
  let abort;
  try {
    if (!signal) return await job.promise;
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      job.promise.then(resolve, reject);
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    job.listeners.delete(report);
  }
}

async function getOrLearn(pool, { regions: requestedRegions, lang, addressing, note }, generate) {
  const regions = [...new Set(requestedRegions)].filter(region => BODY_LOCATIONS.includes(region));
  const areaKeys = BODY_LOCATIONS.filter(region => regions.includes(region));
  if (!pool?.query || !areaKeys.length) return undefined;
  const params = [VERSION, lang, addressing.honorific, addressing.selfRef, areaKeys];
  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT area_keys, pack FROM checkin_question_sets
       WHERE version = $1 AND language = $2 AND honorific = $3 AND self_ref = $4
         AND area_keys @> $5::text[]
       ORDER BY cardinality(area_keys), area_keys
       LIMIT 8`, params
    ));
  } catch (error) {
    logger.warn('checkin.question_set_library_read_failed', { code: error.code });
    return undefined;
  }
  const validRows = rows.filter(row => usable(row.pack));
  const exact = validRows.find(row => row.area_keys.length === areaKeys.length);
  if (exact) {
    const pack = materialize(exact, regions, lang, addressing);
    if (pack) return pack;
  }
  const similar = validRows.filter(row => row.area_keys.length > areaKeys.length)
    .map(row => materialize(row, regions, lang, addressing)).filter(Boolean);
  if (similar.length) return (await orderPacks(similar, note))[0];

  if (regions.length > 1) {
    try {
      const partial = await pool.query(
        `SELECT area_keys, pack FROM checkin_question_sets
         WHERE version = $1 AND language = $2 AND honorific = $3 AND self_ref = $4
           AND area_keys && $5::text[]
         ORDER BY cardinality(area_keys), area_keys
         LIMIT 16`, params
      );
      const merged = combine(partial.rows.filter(row => usable(row.pack)), regions, lang, addressing);
      if (merged) return merged;
    } catch (error) {
      logger.warn('checkin.question_set_library_read_failed', { code: error.code });
      return undefined;
    }
  }

  await assertAiConsent();
  let jobs = jobsByPool.get(pool);
  if (!jobs) jobsByPool.set(pool, jobs = new Map());
  const key = JSON.stringify(params);
  let job = jobs.get(key);
  if (!job) {
    job = { listeners: new Set() };
    jobs.set(key, job);
    const current = job;
    // This job is shared across check-ins and contains a public template
    // scope. A cancelled subscriber can leave while the shared job finishes.
    current.promise = withCheckinAiWait(async () => {
      const pack = await withPublicAiTemplate(() => generate({
        regions: areaKeys, lang,
        addressing: { honorific: addressing.honorific, selfRef: addressing.selfRef },
      }));
      if (usable(pack)) {
        try {
          await pool.query(
            `INSERT INTO checkin_question_sets (version, language, honorific, self_ref, area_keys, pack)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT DO NOTHING`,
            [...params, JSON.stringify(pack)]
          );
        } catch (error) {
          logger.warn('checkin.question_set_library_write_failed', { code: error.code });
        }
      }
      return pack;
    }, async () => {}, stage => {
      current.stage = stage;
      for (const report of current.listeners) report(stage);
    }).finally(() => jobs.delete(key));
  }
  const pack = await waitForJob(job);
  return usable(pack) ? materialize({ area_keys: areaKeys, pack }, regions, lang, addressing) : pack;
}

module.exports = { getOrLearn };
