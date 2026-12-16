// The reviewer selects a subset for comparison, never the truth labels.
import { sha256, stable } from '../util.mjs';

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

export function key(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(value), 'Expected a short identifier.');
  return value;
}

export function index(rows, name) {
  check(Array.isArray(rows), 'Expected an array of ' + name + '.');
  const map = new Map();
  for (const row of rows) {
    const id = key(row?.id);
    check(!map.has(id), 'Duplicate ' + name + ' id ' + id);
    map.set(id, row);
  }
  return map;
}

const text = value => typeof value === 'string' && value.trim().length > 0;
const ratio = (n, d) => d === 0 ? null : n / d;
const count = (rows, fn) => rows.filter(fn).length;

export function referenceItems(reference) {
  key(reference.id);
  check(text(reference.target), 'Name the frozen target or task revision for each case.');
  const hunt = reference.defects !== undefined;
  check(hunt !== (reference.requirements !== undefined), 'Choose defects or requirements for each case.');
  const items = index(hunt ? reference.defects : reference.requirements, 'reference');
  check(hunt || items.size, 'At least one requirement is required.');
  for (const item of items.values()) {
    check(!['false', 'unknown'].includes(item.id) && text(item.rubric), 'Reference needs a rubric and a non-reserved id.');
  }
  return items;
}

export function makePacket(reference, content) {
  const items = referenceItems(reference);
  const hunt = reference.defects !== undefined;
  check(hunt === Array.isArray(content.claims), 'Wrong case type for this run.');
  const ids = hunt ? [...index(content.claims, 'claim').keys()] : [...items.keys()];
  const digest = sha256(stable({ reference, content }));
  return { reference, content, grade: { digest, by: 'human', labels: ids.map(id =>
    ({ id, verdict: null, ...(hunt ? { witness: null } : { before: null }), evidence: '' })) } };
}

// Abstention is a miss for calibration, never a correct negative.
export function calibrate({ id, examples, minimum }) {
  key(id);
  check(Number.isFinite(minimum) && minimum > 0 && minimum <= 1, 'Set calibration minimum in (0, 1].');
  index(examples, 'calibration');
  for (const row of examples) {
    check(typeof row.expected === 'boolean' && [true, false, null].includes(row.actual), 'Invalid calibration label.');
  }
  const positives = count(examples, row => row.expected);
  const negatives = examples.length - positives;
  check(positives && negatives, 'Calibration requires both positive and negative examples.');
  const sensitivity = count(examples, r => r.expected && r.actual === true) / positives;
  const specificity = count(examples, r => !r.expected && r.actual === false) / negatives;
  return { id, positives, negatives, minimum, sensitivity, specificity,
    falseAccepts: count(examples, r => !r.expected && r.actual === true),
    falseRejects: count(examples, r => r.expected && r.actual === false),
    abstentions: count(examples, r => r.actual === null),
    passed: Math.min(sensitivity, specificity) >= minimum };
}

function findings(rows, gold) {
  const found = new Set(rows.filter(r => gold.has(r.verdict)).map(r => r.verdict));
  const falsePositives = count(rows, r => r.verdict === 'false');
  const unknown = count(rows, r => r.verdict === 'unknown');
  const valid = count(rows, r => r.witness === 'valid');
  const invalid = count(rows, r => r.witness === 'invalid');
  const reproduced = new Set(rows.filter(r => gold.has(r.verdict) && r.witness === 'valid').map(r => r.verdict));
  // Repeated true claims cannot buy precision. Unresolved claims count
  // against the lower bound until adjudicated.
  return {
    reports: rows.length, detected: found.size, missed: [...gold.keys()].filter(id => !found.has(id)),
    recall: ratio(found.size, gold.size), falsePositives, unknown,
    duplicates: rows.length - found.size - falsePositives - unknown,
    precision: ratio(found.size, found.size + falsePositives + unknown),
    witnesses: { valid, invalid, untested: count(rows, r => r.witness === 'untested'), missing: count(rows, r => r.witness === 'missing') },
    reproducerValidity: ratio(valid, valid + invalid), reproducedRecall: ratio(reproduced.size, gold.size)
  };
}

export function score(packet, grade, selection, calibration) {
  const { reference, content } = packet;
  const gold = referenceItems(reference);
  check(grade?.digest === sha256(stable({ reference, content })), 'Stale grade. Regenerate the packet for this result and reference.');
  check(['human', 'oracle', 'judge'].includes(grade.by), 'Unknown grader.');
  if (grade.by === 'judge') {
    check(calibration?.passed && grade.judge === calibration.id, 'Judge is missing, mismatched or failed calibration.');
  }
  const grades = index(grade.labels, 'grade');
  const hunt = reference.defects !== undefined;
  const expected = hunt ? index(content.claims, 'claim') : gold;
  check(grades.size === expected.size, 'Every item must have exactly one grade.');
  for (const [id, row] of grades) {
    check(expected.has(id) && text(row.evidence), 'Unknown or unsupported grade ' + id);
    if (hunt) {
      check(gold.has(row.verdict) || ['false','unknown'].includes(row.verdict), 'Unknown defect label ' + id);
      const hasWitness = expected.get(id).witness?.kind !== 'none' && text(expected.get(id).witness?.content);
      check(hasWitness ? ['valid','invalid','untested'].includes(row.witness) : row.witness === 'missing', 'Invalid witness grade ' + id);
      check(grade.by !== 'judge' || !['valid','invalid'].includes(row.witness), 'A model opinion cannot validate execution.');
    } else {
      for (const flag of [row.before, row.verdict]) check(['met','missed','unknown'].includes(flag), 'Grade both requirement stages for ' + id);
      if (!content.reviews.length && !content.final) check(row.before === row.verdict, 'An unchanged answer cannot have two different grades.');
    }
  }
  const rows = [...grades.values()];
  if (!hunt) {
    const met = field => count(rows, row => row[field] === 'met') / rows.length;
    return { requirements: met('verdict'), beforeRequirements: met('before'),
      lost: rows.filter(r => r.before === 'met' && r.verdict !== 'met').map(r => r.id),
      gained: rows.filter(r => r.before !== 'met' && r.verdict === 'met').map(r => r.id),
      unknown: count(rows, r => r.verdict === 'unknown') };
  }
  const raw = findings(rows, gold);
  const subset = ids => {
    const selected = new Set(ids);
    check(selected.size === ids.length && ids.every(id => grades.has(id)), 'Invalid selection.');
    const result = findings(rows.filter(r => selected.has(r.id)), gold);
    const missed = new Set(raw.missed);
    return { ...result, lost: result.missed.filter(id => !missed.has(id)) };
  };
  // Count distinct defects contributed by each pass, including silent passes.
  // Keep model identity out of the grader packet.
  const passes = selection.passes ?? [];
  const sources = new Map();
  const discovery = passes.map(({ step, lane, ids }) => {
    const found = new Set();
    for (const id of ids) {
      const verdict = grades.get(id).verdict;
      if (gold.has(verdict)) found.add(verdict);
    }
    for (const defect of found) sources.set(defect, (sources.get(defect) ?? 0) + 1);
    return { step, lane, reports: ids.length, found: [...found] };
  });
  for (const pass of discovery) pass.unique = pass.found.filter(id => sources.get(id) === 1);
  return { ...subset(selection.retained), raw, discovery,
    supportedOnly: selection.supported ? subset(selection.supported) : null };
}
