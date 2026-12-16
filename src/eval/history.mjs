import { check, key } from './score.mjs';
import { stable } from '../util.mjs';

const quality = ['recall', 'precision', 'requirements', 'reproducerValidity', 'reproducedRecall'];
const metrics = [...quality, 'falsePositives', 'unknown', 'causalRecall', 'causeAccuracy', 'verifiedDistinct', 'firstVerifiedReportMs', 'tokens', 'wallMs', 'activeMs'];

function stats(values) {
  const known = values.filter(Number.isFinite);
  const n = known.length;
  const mean = n ? known.reduce((sum, value) => sum + value, 0) / n : null;
  const variance = n > 1 ? known.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1) : null;
  return { n, missing: values.length - n, mean, sampleSD: variance === null ? null : Math.sqrt(variance) };
}

// Differences are paired by frozen case and repetition, never by list order.
// Missing denominators are not wins, ties or evidence of no regression.
export function summarize(rows, comparison) {
  const groups = new Map();
  const runs = new Set();
  for (const row of rows) {
    check(!runs.has(row.run), 'Reused run ' + row.run + '. Use fresh runs for repetitions.');
    runs.add(row.run);
    if (!groups.has(row.arm)) groups.set(row.arm, new Map());
    const group = groups.get(row.arm);
    const pair = row.case + '/' + row.trial;
    check(!group.has(pair), 'Duplicate trial ' + row.arm + '/' + pair);
    group.set(pair, row);
  }
  const history = [];
  for (const [arm, group] of groups) {
    const cases = new Map();
    for (const row of group.values()) {
      if (!cases.has(row.case)) cases.set(row.case, []);
      cases.get(row.case).push(row);
    }
    // Variation across different tasks is not repeated-run variance.
    for (const [id, trials] of cases) {
      const configurations = new Set(trials.map(r => stable([r.workflow, r.strategy, r.agents, r.budget, r.grader, r.snapshot])));
      check(configurations.size === 1, 'Mixed run settings in ' + arm + '/' + id + '. Use distinct arm names.');
      const measurements = metrics.filter(m => trials.some(row => m in row))
        .map(m => [m, stats(trials.map(row => row[m]))]);
      history.push({ arm, case: id, trials: trials.length, ...Object.fromEntries(measurements) });
    }
  }
  if (comparison === undefined) return { rows, history, gate: 'off' };
  const { baseline, candidate, metric, maxDrop, selection = 'retained' } = comparison;
  check(groups.has(key(baseline)) && groups.has(key(candidate)) && baseline !== candidate, 'Select two distinct measured arms.');
  check(quality.includes(metric), 'Unknown comparison metric.');
  check(Object.keys(comparison).every(k => ['baseline','candidate','metric','maxDrop','selection'].includes(k)), 'Unknown comparison setting.');
  check(['retained','supported'].includes(selection), 'Unknown comparison selection.');
  const gate = maxDrop !== undefined;
  if (gate) check(Number.isFinite(maxDrop) && maxDrop >= 0 && maxDrop <= 1, 'maxDrop must be a fraction between 0 and 1.');
  const before = groups.get(baseline);
  const after = groups.get(candidate);
  const deltas = [];
  for (const pair of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(pair);
    const b = after.get(pair);
    check(a && b, 'Unpaired trial ' + pair);
    check(a.grader === b.grader, 'Different graders in ' + pair);
    if (selection === 'supported') check(a.raw && b.raw && (a.supportedOnly || b.supportedOnly), 'Need a reviewed hunt for supported selection.');
    const value = row => selection === 'supported' ? (row.supportedOnly ?? row.raw)[metric] : row[metric];
    const missing = !Number.isFinite(value(a)) || !Number.isFinite(value(b));
    check(!a.snapshot || !b.snapshot || a.snapshot === b.snapshot, 'Different benchmark snapshots in ' + pair);
    const inputsChecked = Boolean(a.snapshot && b.snapshot);
    const settingsDiffer = stable([a.budget,a.agents]) !== stable([b.budget,b.agents]);
    deltas.push({ pair, inputsChecked, settingsDiffer, delta: missing ? null : value(b) - value(a),
      tokens: a.tokens === null || b.tokens === null ? null : b.tokens - a.tokens, wallMs: b.wallMs - a.wallMs });
  }
  const differences = stats(deltas.map(d => d.delta));
  const failed = differences.missing > 0 || deltas.some(d => !d.inputsChecked || d.settingsDiffer || d.delta < -maxDrop);
  return { rows, history, comparison: { ...comparison, deltas, differences },
    gate: !gate ? 'off' : failed ? 'failed' : 'passed' };
}
