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
const VERSION = 2;
const jobsByPool = new WeakMap();
const screeningJobsByPool = new WeakMap();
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

function combine(rows, regions, lang, addressing, regionOptionLimit) {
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
    const choices = pack.first.choices
      .filter(choice => !usedLabels.has(choice.label.trim().normalize('NFC').toLocaleLowerCase()))
      .slice(0, regionOptionLimit);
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
    await assertAiConsent();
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

function startJob(jobs, key, learn) {
  const job = { listeners: new Set() };
  jobs.set(key, job);
  // A subscriber can leave while the shared public-template job finishes.
  job.promise = withCheckinAiWait(learn, async () => {}, stage => {
    job.stage = stage;
    for (const report of job.listeners) report(stage);
  }).finally(() => jobs.delete(key));
  return job;
}

async function getOrLearnScreening(pool, templates, validate, generate) {
  const learned = {};
  const learn = missing => withPublicAiTemplate(() => generate(missing.map(({ id }) => id)));
  // The template contains only controlled topics, choices and forms of address.
  // Check the caller's consent before starting or subscribing to AI work.
  if (!pool?.query) {
    await assertAiConsent();
    return learn(templates);
  }
  try {
    const { rows } = await pool.query(
      'SELECT template_key, questions FROM checkin_screening_sets WHERE template_key = ANY($1::text[])',
      [templates.map(({ key }) => key)]
    );
    const byKey = new Map(rows.map(row => [row.template_key, row.questions]));
    for (const { id, key } of templates) {
      const question = validate(id, byKey.get(key)?.[id]);
      if (question) learned[id] = question;
    }
  } catch (error) {
    logger.warn('checkin.screening_set_read_failed', { code: error.code });
  }

  const missing = templates.filter(({ id }) => !learned[id]);
  if (!missing.length) return learned;
  await assertAiConsent();
  let jobs = screeningJobsByPool.get(pool);
  if (!jobs) screeningJobsByPool.set(pool, jobs = new Map());
  const key = JSON.stringify(missing.map(({ key }) => key));
  const job = jobs.get(key) || startJob(jobs, key, async () => {
    const questions = await learn(missing);
    const entries = missing.flatMap(({ id, key }) => {
      const question = validate(id, questions?.[id]);
      return question ? [[key, { [id]: question }]] : [];
    });
    if (!entries.length) return null;
    try {
      await pool.query(
        `INSERT INTO checkin_screening_sets (template_key, questions)
         SELECT key, value FROM jsonb_each($1::jsonb)
         ON CONFLICT (template_key) DO UPDATE SET questions = EXCLUDED.questions`,
        [JSON.stringify(Object.fromEntries(entries))]
      );
    } catch (error) {
      logger.warn('checkin.screening_set_write_failed', { code: error.code });
    }
    return questions;
  });
  try {
    return { ...learned, ...await waitForJob(job) };
  } catch (error) {
    if (checkinAiWaitSignal()?.aborted || error.code === 'TRIAGE_CHANGED') throw error;
    logger.warn('checkin.screening_set_learning_failed', { code: error.code });
    return learned;
  }
}

async function getOrLearn(pool, {
  regions: requestedRegions, lang, addressing, note, learnInBackground = false, minOptionsPerRegion,
}, generate) {
  const regions = [...new Set(requestedRegions)].filter(region => BODY_LOCATIONS.includes(region));
  const areaKeys = BODY_LOCATIONS.filter(region => regions.includes(region));
  if (!pool?.query || !areaKeys.length) return undefined;
  const params = [VERSION, lang, addressing.honorific, addressing.selfRef, areaKeys];
  const accepts = pack => usable(pack) && (!minOptionsPerRegion ||
    (pack.first.origin === 'ai' && areaKeys.every(region =>
      pack.first.choices.filter(choice => choice.region === region).length >= minOptionsPerRegion)));
  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT area_keys, pack FROM checkin_question_sets
       WHERE version = $1 AND language = $2 AND honorific = $3 AND self_ref = $4
         AND area_keys ${minOptionsPerRegion ? '=' : '@>'} $5::text[]
       ORDER BY cardinality(area_keys), area_keys
       LIMIT 8`, params
    ));
  } catch (error) {
    logger.warn('checkin.question_set_library_read_failed', { code: error.code });
    return learnInBackground ? null : undefined;
  }
  const validRows = rows.filter(row => accepts(row.pack));
  const exact = validRows.find(row => row.area_keys.length === areaKeys.length);
  if (exact) {
    const pack = materialize(exact, regions, lang, addressing);
    if (pack) return pack;
  }
  if (!minOptionsPerRegion) {
    const similar = validRows.filter(row => row.area_keys.length > areaKeys.length)
      .map(row => materialize(row, regions, lang, addressing)).filter(Boolean);
    if (similar.length) return (await orderPacks(similar, note))[0];
  }

  if (regions.length > 1) {
    try {
      const partial = await pool.query(
        `SELECT area_keys, pack FROM checkin_question_sets
         WHERE version = $1 AND language = $2 AND honorific = $3 AND self_ref = $4
           AND area_keys && $5::text[]
           ${minOptionsPerRegion ? 'AND cardinality(area_keys) = 1' : ''}
         ORDER BY cardinality(area_keys), area_keys
         LIMIT 16`, params
      );
      const candidates = partial.rows.filter(row => usable(row.pack) && (!minOptionsPerRegion ||
        (row.area_keys.length === 1 && row.pack.first.origin === 'ai')));
      const merged = combine(candidates, regions, lang, addressing,
        minOptionsPerRegion ? minOptionsPerRegion + 1 : undefined);
      if (accepts(merged)) return merged;
    } catch (error) {
      logger.warn('checkin.question_set_library_read_failed', { code: error.code });
      if (!minOptionsPerRegion) return learnInBackground ? null : undefined;
    }
  }

  await assertAiConsent();
  let jobs = jobsByPool.get(pool);
  if (!jobs) jobsByPool.set(pool, jobs = new Map());
  const key = JSON.stringify([...params, minOptionsPerRegion]);
  let job = jobs.get(key);
  if (!job) {
    // Cold visits are latency-sensitive and must not queue unlimited provider jobs.
    if (learnInBackground && jobs.size >= 2) return null;
    job = startJob(jobs, key, async () => {
      const pack = await withPublicAiTemplate(() => generate({
        regions: areaKeys, lang,
        addressing: { honorific: addressing.honorific, selfRef: addressing.selfRef },
      }));
      if (accepts(pack)) {
        try {
          await pool.query(
            `INSERT INTO checkin_question_sets (version, language, honorific, self_ref, area_keys, pack)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)
             ON CONFLICT (version, language, honorific, self_ref, area_keys)
             DO UPDATE SET pack = EXCLUDED.pack`,
            [...params, JSON.stringify(pack)]
          );
        } catch (error) {
          logger.warn('checkin.question_set_library_write_failed', { code: error.code });
        }
      }
      return pack;
    });
    // A background job may have no waiting request to observe its rejection.
    if (learnInBackground) void job.promise.catch(error => {
      logger.warn('checkin.question_set_library_learning_failed', { code: error?.code });
    });
  }
  if (learnInBackground) return null;
  const pack = await waitForJob(job);
  return accepts(pack) ? materialize({ area_keys: areaKeys, pack }, regions, lang, addressing)
    : minOptionsPerRegion ? null : pack;
}

module.exports = { getOrLearn, getOrLearnScreening };
