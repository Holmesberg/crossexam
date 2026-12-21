// A descriptive replay of the published labels. No discovery, grading or subscription calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const study = JSON.parse(readFileSync(new URL('./pilot.json', import.meta.url), 'utf8'));
const cases = study.cases;
const sum = values => values.reduce((a, b) => a + b, 0);
const difference = (left, right) => [...left].filter(id => !right.has(id));

function mechanisms(reports, lane) {
  return new Set(reports
    .filter(([author, grade]) => grade === 'verified' && (!lane || lane === author))
    .flatMap(([, , keys]) => keys.split('+')));
}

function discovery(reports) {
  const claude = mechanisms(reports, 'claude');
  const codex = mechanisms(reports, 'codex');
  const distinct = mechanisms(reports).size;
  const claudeOnly = difference(claude, codex).length;
  const codexOnly = difference(codex, claude).length;
  const count = grade => reports.filter(row => row[1] === grade).length;
  return {
    reports: reports.length, verified: count('verified'), uncertain: count('uncertain'), false: count('false'),
    distinct, codexOnly, both: distinct - claudeOnly - codexOnly, claudeOnly,
  };
}

function review(reports) {
  // A failed review has no usable vote. Do not turn it into a rejection.
  const finished = reports.filter(row => ['confirmed', 'rejected', 'unverifiable'].includes(row[3]));
  const supported = finished.filter(row => row[3] === 'confirmed');
  const votes = {};
  for (const label of ['confirmed', 'rejected', 'unverifiable']) {
    const subset = finished.filter(row => row[3] === label);
    const { verified, uncertain, false: incorrect } = discovery(subset);
    votes[label] = { verified, uncertain, incorrect };
  }
  return {
    votes, completed: finished.length, failed: reports.filter(row => row[3] === 'failed').length,
    lostIfVetoed: difference(mechanisms(finished), mechanisms(supported)),
  };
}

function costs(trials) {
  const parts = trials.flatMap(t => [t.discovery, t.review]);
  const total = key => sum(parts.map(p => p[key]));
  return {
    calls: total('calls'), input: total('input'), cached: total('cached'),
    uncached: total('input') - total('cached'), output: total('output'),
    tokens: total('input') + total('output'),
  };
}

function trial(t) {
  assert.equal(t.discovery.calls, 2);
  assert.equal(t.review.calls, t.strategy === 'critique' ? t.reports.length : 0);
  assert.ok(t.wallMs >= t.reviewWallMs);
  for (const part of [t.discovery, t.review]) {
    assert.ok(Object.values(part).every(n => Number.isSafeInteger(n) && n >= 0));
    assert.ok(part.input >= part.cached);
  }
  const hits = new Set();
  for (const [lane, grade, keys, verdict, control] of t.reports) {
    assert.ok(['claude', 'codex'].includes(lane));
    assert.ok(['verified', 'uncertain', 'false'].includes(grade));
    assert.match(keys, /^M\d{2}(\+M\d{2})*$/);
    if (t.strategy === 'independent') assert.equal(verdict, 'none');
    else assert.ok(['confirmed', 'rejected', 'unverifiable', 'failed'].includes(verdict));
    if (control !== undefined) {
      assert.equal(grade, 'verified');
      assert.ok(Number.isInteger(control) && control >= 1 && control <= t.controls);
      hits.add(control);
    }
  }
  const reviews = review(t.reports);
  assert.equal(reviews.failed + reviews.completed, t.review.calls);
  assert.equal(t.complete, reviews.failed === 0);
  return {
    id: t.id, complete: t.complete, ...discovery(t.reports),
    controls: t.controls ? { hits: [...hits].sort(), eligible: t.controls } : null,
    reviews, usage: costs([t]), wallMs: t.wallMs, reviewWallMs: t.reviewWallMs,
  };
}

const finished = cases.filter(t => t.complete);
const pool = trials => discovery(trials.flatMap(t => t.reports));
const report = {
  date: study.date, revision: study.revision, trials: cases.map(trial),
  completedOnly: pool(finished), allDiscovery: pool(cases), usage: costs(cases),
};
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('CrossExam  /  ' + study.date + '  /  ' + study.revision + '  /  stored labels, no model calls');
  const rows = report.trials.map(({ id, complete, controls, wallMs, usage, reviews, reviewWallMs, ...counts }) => ({
    scope: id + (complete ? '' : ' *'), ...counts,
  }));
  console.table([...rows, { scope: 'Completed', ...report.completedOnly }, { scope: 'All discovery', ...report.allDiscovery }]);
  const eligible = report.trials.filter(t => t.controls);
  const hits = new Set(eligible.flatMap(t => t.controls.hits));
  console.log('Target B across both discovery runs:', hits.size, 'of', eligible[0].controls.eligible,
    'behaviors found,', eligible[0].controls.eligible - hits.size, 'missed before review.');
  console.log('Some fixes changed the contract. Overall bug recall and contract-specific rates are unknown.');
  console.log('The first four counts are reports. The remaining counts are distinct verified mechanisms.');
  console.log('* Incomplete review. Included only in all-discovery totals and usage.');
  for (const t of report.trials) {
    if (t.controls) console.log(t.id, 'held-out behaviors found', t.controls.hits.length + '/' + t.controls.eligible);
    if (!t.reviews.completed) continue;
    console.log(t.id, 'completed reviews', t.reviews.completed, 'failed', t.reviews.failed);
    console.table(t.reviews.votes);
    console.log('Verified mechanisms lost if only confirmed reports with completed reviews survived', t.reviews.lostIfVetoed.length);
  }
  console.table(report.trials.map(t => ({
    trial: t.id, ...t.usage, elapsedSec: Math.round(t.wallMs / 1000), reviewSec: Math.round(t.reviewWallMs / 1000),
  })));
  console.log('All attempts, cached tokens included once in input', report.usage);
  console.log('See benchmarks/README.md for methods, comparison limits and missing data.');
}
