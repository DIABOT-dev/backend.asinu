'use strict';

const sections = [
  'symptoms',
  'warning_signs',
  'impact',
  'timeline',
  'details',
  'medication_measurements',
  'recent_changes',
  'associated',
  'other',
];

const stepSections = new Map([
  ['symptoms', 'symptoms'],
  ['red_flags', 'warning_signs'],
  ['impact', 'impact'],
  ['onset', 'timeline'],
  ['duration', 'timeline'],
  ['progression', 'timeline'],
  ['timeline', 'timeline'],
  ['character', 'details'],
  ['clinical_context', 'medication_measurements'],
  ['source', 'recent_changes'],
  ['associated', 'associated'],
]);

const checkinSectionForStep = (step) =>
  typeof step === 'string'
    ? stepSections.get(step.replace(/^compact_/, '').replace(/_q\d+$/, ''))
    : undefined;

const checkinFormSource = (checkin) => {
  const answers = checkin?.answers;
  if (
    !answers?.length ||
    answers.length > 80 ||
    !checkin.phase_id ||
    !checkin.completed_at ||
    !Number.isInteger(checkin.checkin_id) ||
    checkin.checkin_id <= 0
  )
    return undefined;
  return answers.map(({ question, answer, section }, index) => ({
    index,
    question,
    answer,
    ...(section ? { section } : {}),
  }));
};

function validateCheckinForm(proposed, checkin, source) {
  if (!source || !Array.isArray(proposed) || proposed.length !== source.length) return undefined;
  const seen = new Set();
  const rows = [];
  for (const row of proposed) {
    if (!row || !Number.isInteger(row.index) || seen.has(row.index)) return undefined;
    const answer = source[row.index];
    if (!answer || !sections.includes(row.section)) return undefined;
    seen.add(row.index);
    const subject = typeof row.subject === 'string' ? row.subject.trim() : '';
    const groundedSubject =
      subject.length <= 100 &&
      subject &&
      !/[?!\r\n]/u.test(subject) &&
      [answer.question, answer.answer].some(
        (text) => typeof text === 'string' && text.toLowerCase().includes(subject.toLowerCase())
      );
    rows.push({
      index: row.index,
      section: answer.section || row.section,
      ...(groundedSubject ? { subject } : {}),
    });
  }
  return {
    checkin_id: checkin.checkin_id,
    phase_id: checkin.phase_id,
    completed_at: checkin.completed_at,
    rows,
  };
}

module.exports = { sections, checkinSectionForStep, checkinFormSource, validateCheckinForm };
