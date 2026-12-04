'use strict';

const { getOrLearn } = require('../../src/services/checkin/question-set-library');
const { reportCheckinQuestionStage, withCheckinAiWait } = require('../../src/services/ai/checkin-wait-policy.service');

const addressing = { honorific: 'bạn', Honorific: 'Bạn', selfRef: 'mình' };
const notes = { head: 'Đau đầu', mental: 'Khó ngủ', chest: 'Khó thở', skin: 'Ngứa' };
const request = (regions, note) => ({ regions, lang: 'vi', addressing, note });

function pack(regions) {
  return {
    first: {
      field: 'symptoms', origin: 'ai', question: 'Bạn đang thấy khó chịu gì?',
      choices: regions.map(region => ({ id: 'symptom_' + region, label: notes[region], region })),
      ...(regions.length > 1 ? { symptomGroups: regions.map(key => ({ key, label: notes[key] + ' thế nào?' })) } : {}),
    },
    preparedFollowups: regions.map(region => ({
      key: 'character:symptom_' + region, symptom: notes[region],
      question: { field: 'character', question: 'Bạn thấy thế nào?', choices: [{ id: 'detail', label: 'Vướng khi sinh hoạt' }] },
    })),
  };
}

function libraryPool() {
  const rows = [];
  return {
    rows,
    query: jest.fn(async (sql, [version, lang, honorific, selfRef, keys, value]) => {
      const scope = JSON.stringify([version, lang, honorific, selfRef]);
      if (sql.startsWith('INSERT')) {
        if (!rows.some(row => row.scope === scope && JSON.stringify(row.area_keys) === JSON.stringify(keys)))
          rows.push({ scope, area_keys: keys, pack: JSON.parse(value) });
        return { rows: [] };
      }
      const filter = sql.includes('area_keys @>') ? row => keys.every(key => row.area_keys.includes(key))
        : row => keys.some(key => row.area_keys.includes(key));
      return { rows: rows.filter(row => row.scope === scope && filter(row))
        .sort((a, b) => a.area_keys.length - b.area_keys.length) };
    }),
  };
}

test('an approved set is learned once and reused in the caller’s area order', async () => {
  const pool = libraryPool();
  const generate = jest.fn(async ({ regions }) => pack(regions));
  await getOrLearn(pool, request(['mental', 'head'], 'private patient location note'), generate);
  const retrieved = await getOrLearn(pool, request(['head', 'mental'], 'unrelated private note'), generate);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0]).toEqual({
    lang: 'vi', regions: ['head', 'mental'], addressing: { honorific: 'bạn', selfRef: 'mình' },
  });
  expect(JSON.stringify(pool.rows)).not.toMatch(/private.*note/);
  expect(retrieved.first.symptomGroups.map(group => group.key)).toEqual(['head', 'mental']);
  expect((await getOrLearn(pool, request(['mental']), generate)).first).toMatchObject({
    question: 'Khó ngủ thế nào?', choices: [{ region: 'mental' }],
  });
  expect(generate).toHaveBeenCalledTimes(1);
});

test('a similar result from the ranker keeps only approved choices and branches for selected areas', async () => {
  const pool = libraryPool();
  const generate = jest.fn(async ({ regions }) => pack(regions));
  await getOrLearn(pool, request(['head', 'chest']), generate);
  await getOrLearn(pool, request(['head', 'skin']), generate);
  const rank = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true, json: async () => ({ order: [1, 0] }),
  });
  try {
    const retrieved = await getOrLearn(pool, request(['head'], 'Nhức ở thái dương'), generate);
    expect(rank).toHaveBeenCalledWith('http://127.0.0.1:3312/rank', expect.any(Object));
    expect(JSON.parse(rank.mock.calls[0][1].body)).toEqual({ query: 'Nhức ở thái dương', candidates: ['Đau đầu', 'Đau đầu'] });
    expect(retrieved.first.choices.map(choice => choice.region)).toEqual(['head']);
    expect(retrieved.preparedFollowups.map(item => item.key)).toEqual(['character:symptom_head']);
    expect(generate).toHaveBeenCalledTimes(2);
  } finally {
    rank.mockRestore();
  }
});

test('previously learned packs combine for a new multi-area selection', async () => {
  const pool = libraryPool();
  const generate = jest.fn(async ({ regions }) => pack(regions));
  await getOrLearn(pool, request(['head']), generate);
  await getOrLearn(pool, request(['mental']), generate);
  const retrieved = await getOrLearn(pool, request(['mental', 'head']), generate);
  expect(retrieved.first.symptomGroups.map(group => group.key)).toEqual(['mental', 'head']);
  expect(retrieved.first.choices.map(choice => choice.id)).toEqual(['mental_1', 'head_1']);
  expect(retrieved.preparedFollowups.map(item => item.key)).toEqual(['character:mental_1', 'character:head_1']);
  expect(generate).toHaveBeenCalledTimes(2);
});

test('reviewed single-area packs meet the regional minimum and keep linked follow-ups in new combinations', async () => {
  const pool = libraryPool();
  const extras = { head: ['Chóng mặt', 'Mờ mắt', 'Ù tai', 'Nặng đầu', 'Tê da đầu'],
    mental: ['Buồn bã', 'Căng thẳng', 'Lo lắng', 'Khó tập trung', 'Mất hứng thú'] };
  const generate = jest.fn(async ({ regions }) => {
    const result = pack(regions);
    for (const region of regions) result.first.choices.push(
      ...extras[region].map((label, i) => ({ id: `${region}_extra_${i}`, label, region }))
    );
    return result;
  });
  const lookup = regions => getOrLearn(pool, { ...request(regions), minOptionsPerRegion: 4 }, generate);
  await lookup(['head']);
  await lookup(['mental']);
  const merged = await lookup(['mental', 'head']);
  expect(merged.first.symptomGroups.map(group => group.key)).toEqual(['mental', 'head']);
  expect(merged.first.choices.map(choice => choice.region))
    .toEqual([...Array(5).fill('mental'), ...Array(5).fill('head')]);
  expect(merged.preparedFollowups.map(({ key, symptom }) => [key, symptom]))
    .toEqual([['character:mental_1', 'Khó ngủ'], ['character:head_1', 'Đau đầu']]);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(pool.rows).toHaveLength(2);
});

test('simultaneous misses share one generation and the other caller survives cancellation', async () => {
  const pool = libraryPool();
  let release;
  const generate = jest.fn(({ regions }) => {
    reportCheckinQuestionStage('generating_questions');
    return new Promise(resolve => { release = () => resolve(pack(regions)); });
  });
  let firstActive = true;
  const first = withCheckinAiWait(() => getOrLearn(pool, request(['head']), generate), async () => {
    if (!firstActive) throw new Error('check-in cancelled');
  });
  const stages = [];
  const second = withCheckinAiWait(() => getOrLearn(pool, request(['head']), generate), async () => {}, stage => stages.push(stage));
  await new Promise(resolve => setImmediate(resolve));
  expect(generate).toHaveBeenCalledTimes(1);
  expect(stages).toEqual(['generating_questions']);
  firstActive = false;
  release();
  await expect(first).rejects.toThrow('check-in cancelled');
  await expect(second).resolves.toMatchObject({ first: { field: 'symptoms' } });
  expect(pool.rows).toHaveLength(1);
});

test('an unapproved initial set is never written to the library', async () => {
  const pool = libraryPool();
  const generate = jest.fn(async () => ({ first: null, preparedFollowups: [] }));
  await expect(getOrLearn(pool, request(['head']), generate)).resolves.toMatchObject({ first: null });
  await getOrLearn(pool, request(['head']), generate);
  expect(pool.rows).toEqual([]);
  expect(generate).toHaveBeenCalledTimes(2);
});

test('cold visits can open immediately while one shared generation warms the library', async () => {
  const pool = libraryPool();
  let release;
  const generate = jest.fn(({ regions }) => new Promise(resolve => {
    release = () => resolve(pack(regions));
  }));
  const first = { ...request(['mental', 'head'], 'Private patient note'), learnInBackground: true };
  const retry = { ...request(['head', 'mental']), learnInBackground: true };
  await expect(getOrLearn(pool, first, generate)).resolves.toBeNull();
  await expect(getOrLearn(pool, retry, generate)).resolves.toBeNull();
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0]).not.toHaveProperty('note');
  expect(pool.rows).toHaveLength(0);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const loaded = await getOrLearn(pool, first, generate);
  expect(loaded.first.symptomGroups.map(group => group.key)).toEqual(['mental', 'head']);
  expect(generate).toHaveBeenCalledTimes(1);
});
