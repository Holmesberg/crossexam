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
  if (reference.protocol !== undefined) {
    check(reference.protocol === 'paired-v1' && hunt && /^[a-f0-9]{64}$/.test(reference.target), 'Invalid paired protocol or target.');
  }
  check(hunt !== (reference.requirements !== undefined), 'Choose defects or requirements for each case.');
  const items = index(hunt ? reference.defects : reference.requirements, 'reference');
  check(hunt || items.size, 'At least one requirement is required.');
  for (const item of items.values()) {
    if (reference.protocol) check([item.probe,item.counterpart].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) &&
      item.counterpart !== reference.target, 'Pre-register a probe and a different counterpart.');
    check(!['false', 'unknown', 'additional'].includes(item.id) && text(item.rubric), 'Reference needs a rubric and a non-reserved id.');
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
  const additional = new Set(rows.filter(r => r.verdict === 'additional').map(r => r.mechanism));
  const verified = new Set(rows.filter(r => r.verified === true).map(r => r.verdict === 'additional' ? '+' + r.mechanism : r.verdict));
  const trueCount = found.size + additional.size;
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
    additional: [...additional], verified: [...verified],
    duplicates: rows.length - trueCount - falsePositives - unknown,
    precision: ratio(trueCount, trueCount + falsePositives + unknown),
    witnesses: { valid, invalid, untested: count(rows, r => r.witness === 'untested'), missing: count(rows, r => r.witness === 'missing') },
    reproducerValidity: ratio(valid, valid + invalid), reproducedRecall: ratio(reproduced.size, gold.size)
  };
}

// Behavior credit, evidence of a cause, and proof by execution are separate.
// A repeated explanation can upgrade the evidence without earning another hit.
function stages(passes, grades, gold, selection) {
  const first = new Map();
  const verified = new Map();
  const owners = new Map();
  const rounds = new Map();
  const seen = new Set();
  let earliest = null;
  for (const pass of passes) {
    const round = pass.round ?? 0;
    check(Number.isSafeInteger(round) && round >= 0, 'Invalid discovery round.');
    if (!rounds.has(round)) rounds.set(round, { round, reports: 0, hits: [], verified: [] });
    const group = rounds.get(round);
    for (const id of pass.ids) {
      check(grades.has(id) && !seen.has(id), 'Invalid or repeated discovery attribution.');
      seen.add(id);
      group.reports++;
      const row = grades.get(id);
      if (!gold.has(row.verdict) && row.verdict !== 'additional') continue;
      const cause = row.verdict === 'additional' ? '+' + row.mechanism : row.verdict;
      if (!owners.has(cause)) owners.set(cause, new Set());
      owners.get(cause).add(pass.lane);
      first.set(cause, Math.min(round, first.get(cause) ?? Infinity));
      if (row.verified === true) {
        verified.set(cause, Math.min(round, verified.get(cause) ?? Infinity));
        if (Number.isFinite(pass.elapsedMs) && pass.elapsedMs >= 0) earliest = Math.min(earliest ?? Infinity, pass.elapsedMs);
      }
    }
  }
  if (passes.length) check(seen.size === grades.size, 'Incomplete discovery attribution.');
  for (const [cause, round] of first) rounds.get(round).hits.push(cause);
  for (const [cause, round] of verified) rounds.get(round).verified.push(cause);
  const rows = [...grades.values()];
  const identified = rows.filter(r => gold.has(r.verdict) && r.cause === 'correct');
  const causal = new Set(identified.map(r => r.verdict));
  const measured = rows.some(r => gold.has(r.verdict) && r.cause !== undefined);
  const later = [...first].filter(([, round]) => round > 0).map(([id]) => id);
  return {
    rounds: [...rounds.values()].sort((a,b) => a.round - b.round),
    firstVerifiedReportMs: earliest, verifiedDistinct: verified.size,
    verificationUnrated: count(rows, r => (gold.has(r.verdict) || r.verdict === 'additional') && r.verified === undefined),
    firstSeenLater: later, recovered: later.filter(id => verified.has(id) && gold.has(id)),
    newlyVerifiedDiscoveries: later.filter(id => verified.has(id)),
    common: [...owners].filter(([, lanes]) => lanes.size > 1).map(([id]) => id),
    byLane: [...new Set(passes.map(p => p.lane))].map(lane => ({ lane,
      exclusive: [...owners].filter(([, lanes]) => lanes.size === 1 && lanes.has(lane)).map(([id]) => id) })),
    causalRecall: (measured || selection.paired) ? ratio(causal.size, gold.size) : null,
    causeAccuracy: ratio(identified.length, count(rows, r => gold.has(r.verdict) && ['correct','incorrect'].includes(r.cause))),
    pendingRequests: selection.pendingRequests ?? 0, stop: selection.stop ?? null,
    ambiguous: count(rows, r => r.verdict === 'unknown' && r.reason === 'ambiguous'),
    insufficient: count(rows, r => r.verdict === 'unknown' && r.reason === 'insufficient'),
  };
}

// A receipt binds the frozen probe and outcome to one grade. Independent
// custody of the runner and the grade is still required.
function paired(reference, content, grade, row, positive) {
  check(grade.by !== 'judge' && content.snapshot === reference.target && /^[a-f0-9]{64}$/.test(reference.target),
    'A paired grade requires the frozen target and a human or oracle.');
  if (row.verdict === 'unknown') {
    check(row.reason && !row.verified, 'Record the reason for an unresolved claim.');
    return;
  }
  const proof = row.proof;
  check(proof && proof.packet === grade.digest && proof.claim === row.id && proof.verdict === row.verdict &&
    proof.complete === true && /^[a-f0-9]{64}$/.test(proof.probe) &&
    row.receipt === sha256(stable(proof)), 'Missing, changed or incomplete paired receipt.');
  if (positive) {
    const item = reference.defects.find(d => d.id === row.verdict);
    check(row.verified === true && row.cause && proof.before === 'fail' && proof.after === 'pass' &&
      proof.counterpart !== content.snapshot && /^[a-f0-9]{64}$/.test(proof.counterpart) &&
      (!item || (item.probe === proof.probe && item.counterpart === proof.counterpart)) &&
      (row.verdict !== 'additional' || (proof.mechanism === row.mechanism && row.cause === 'correct')),
    'Missing paired failure, clean counterpart or causal grade.');
  } else check(proof.before === 'refuted', 'False claims require contrary evidence.');
  if (['valid','invalid'].includes(row.witness)) check(proof.witness === row.witness, 'Missing witness receipt.');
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
  if (reference.protocol) check(grade.by !== 'judge' && content.snapshot === reference.target, 'Paired snapshot or grader mismatch.');
  const expected = hunt ? index(content.claims, 'claim') : gold;
  check(grades.size === expected.size, 'Every item must have exactly one grade.');
  for (const [id, row] of grades) {
    check(expected.has(id) && text(row.evidence), 'Unknown or unsupported grade ' + id);
    if (hunt) {
      check(gold.has(row.verdict) || ['false','unknown','additional'].includes(row.verdict), 'Unknown defect label ' + id);
      const positive = gold.has(row.verdict) || row.verdict === 'additional';
      if (row.verdict === 'additional') check(key(row.mechanism) && !gold.has(row.mechanism) && row.verified === true, 'Additional mechanisms require independent verification and a separate ID.');
      if (row.verified !== undefined) check(positive && typeof row.verified === 'boolean' &&
        (!row.verified || (grade.by !== 'judge' && text(row.receipt))), 'Verification requires independent evidence.');
      if (row.cause !== undefined) check(positive && ['correct','incorrect','unknown'].includes(row.cause), 'Invalid causal grade.');
      if (row.reason !== undefined) check(row.verdict === 'unknown' && ['ambiguous','insufficient'].includes(row.reason), 'Invalid uncertainty grade.');
      if (reference.protocol) paired(reference, content, grade, row, positive);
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
    return { ...result, verifiedLost: raw.verified.filter(id => !result.verified.includes(id)), lost: result.missed.filter(id => !missed.has(id)) };
  };
  // Count distinct defects contributed by each pass, including silent passes.
  // Keep model identity out of the grader packet.
  const passes = selection.passes ?? [];
  const investigation = stages(passes, grades, gold, { ...selection, paired: Boolean(reference.protocol) });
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
  return { ...subset(selection.retained), raw, discovery, investigation,
    supportedOnly: selection.supported ? subset(selection.supported) : null };
}
