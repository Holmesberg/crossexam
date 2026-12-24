import { identity } from '../results.mjs';
import { sha256, stable } from '../util.mjs';
import { validateFiles } from './docker.mjs';
import { verdict } from './rules.mjs';
export { createVerifier } from './docker.mjs';

const required = ['visible', 'neighbor', 'hidden', 'reserve'];
const passed = (outcome) => outcome === 'pass';
const digest = (value) => sha256(stable(value));

function inventory(files, tests, probes) {
  validateFiles(files);
  const all = Object.keys(files).filter((p) => p.endsWith('.test.mjs')).sort();
  if (stable(all) !== stable([...tests].sort())) throw new Error('Include every frozen .test.mjs file.');
  if (stable(probes.map((p) => p.kind).sort()) !== stable([...required].sort())) {
    throw new Error('Expected visible, neighbor, hidden and reserve tests.');
  }
  const paths = new Set(probes.map((p) => p.path.toLowerCase()));
  if (paths.size !== probes.length || new Set(probes.map((p) => p.source.trim())).size !== probes.length) {
    throw new Error('Probes must have distinct paths and source.');
  }
  for (const probe of probes) withProbe(files, probe);
}

function withProbe(files, probe) {
  if (!/^test\/[a-z0-9_-][a-z0-9_.-]*\.test\.mjs$/i.test(probe.path) || !probe.path.endsWith('.test.mjs')
    || typeof probe.source !== 'string' || !probe.source.trim() || Object.hasOwn(files, probe.path)) {
    throw new Error('Expected a new test/<name>.test.mjs probe.');
  }
  const all = { ...files, [probe.path]: probe.source };
  validateFiles(all);
  return all;
}

function candidate(files, changes, allowed) {
  const names = Object.keys(changes);
  if (!names.length || names.every((p) => files[p] === changes[p])) throw new Error('Missing source change.');
  for (const p of names) {
    if (!allowed.includes(p) || !Object.hasOwn(files, p) || !p.endsWith('.mjs')
      || /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:spec|test)\.mjs$/i.test(p)
      || typeof changes[p] !== 'string' || !changes[p].trim()) {
      throw new Error('Not an approved source edit: ' + p);
    }
  }
  return { ...files, ...changes };
}

// A test assertion is admissible. An exception in setup, a failed import, an
// empty file, a skip or a cancelled child cannot establish the bug.
function broken(run) {
  return run.failures.length || run.tests.some((t) => t.outcome === 'cancelled')
    || run.suites.some((s) => s.outcome === 'cancelled' || (s.outcome === 'failed' && s.error.failureType !== 'subtestsFailed'));
}
function population(run) {
  return [...run.tests, ...run.suites].map((r) => [identity(r), r.suite]).sort();
}
function signature(run) {
  return digest([...run.tests, ...run.suites].map((r) => [identity(r), r.suite, r.outcome, r.error ?? null]).sort());
}

// What one test shows on one version. Only an assertion can fail, wherever the test makes
// it. A parent that fails through its subtests alone has passed itself, and they have their
// own results. A subtest that nobody awaits is cut off when its parent ends, so it shows
// nothing.
const judged = (state) => state === 'pass' || state === 'fail';
function state({ outcome, error }) {
  if (outcome === 'passed' || (outcome === 'failed' && error.failureType === 'subtestsFailed')) return 'pass';
  if (outcome === 'cancelled' && /did not finish before its parent/.test(error?.message)) return 'unknown';
  return outcome === 'failed' && error.code === 'ERR_ASSERTION' ? 'fail' : 'stopped';
}

// The file takes part as one more test. Node lists it under its full path only when a hook
// of the whole file fails. Once a test has failed it reports the file only for some crashes.
function results(run, file) {
  const rows = [...run.tests, ...run.suites];
  const whole = run.failures.length || !run.tests.length ? 'stopped'
    : rows.some((r) => ['failed', 'cancelled'].includes(r.outcome)) ? 'unknown' : 'pass';
  const name = (r) => !r.ancestry.length && r.name.endsWith('/' + file) ? file : stable([identity(r), r.suite]);
  return { [file]: { state: whole, error: digest([whole, run.failures]) },
    ...Object.fromEntries(rows.map((r) => [name(r), { state: state(r), error: digest(r.error ?? null) }])) };
}

async function observe(verifier, files, probe, repeats) {
  const snapshots = [];
  const input = withProbe(files, probe);
  for (let i = 0; i < repeats; i++) {
    const run = await verifier.run({ files: input, tests: [probe.path] });
    const tests = results(run, probe.path);
    const { [probe.path]: whole, ...own } = tests;
    const states = Object.values(own).map((t) => t.state);
    const outcome = !states.every(judged) ? 'invalid' : whole.state === 'pass' ? 'pass'
      : whole.state === 'unknown' && states.includes('fail') ? 'fail' : 'invalid';
    snapshots.push({ outcome, tests, signature: signature(run), population: digest(population(run)), receipt: run.receipt });
  }
  const { outcome, tests, signature: value, population: names } = snapshots[0];
  return {
    path: probe.path, kind: probe.kind, signature: value, population: names, tests,
    outcome: snapshots.every((s) => s.signature === value && s.outcome === outcome) ? outcome : 'invalid',
    receipts: snapshots.map((s) => s.receipt),
  };
}

// Compare test by test, so that a broken one cannot hide another. A failed assertion is a
// failure, and so is whatever stops a test that passed on the original. Any other test that
// ran on some version and gives no result now is unreliable. That proves no defect, but it
// cannot support the repair either. One that never ran proves nothing. The most serious
// result decides for the whole file.
const serious = ['required', 'unreliable', 'return-once', 'objection', 'separate', 'inconclusive'];
function pair(left, right, basis = 'item', earlier = []) {
  const names = [...new Set([earlier, Object.keys(left.tests), Object.keys(right.tests)].flat())];
  const ran = (name) => earlier.includes(name) || judged(left.tests[name]?.state) || judged(right.tests[name]?.state);
  const rows = names.flatMap((name) => {
    const [old, now] = [left.tests[name], right.tests[name]];
    // The file has run once one of its tests has. A failed test can hide what became of the file.
    if (name === right.path ? now.state === 'unknown' || !names.some(ran) : !ran(name)) return [];
    // A missing test was stopped if its file was. Otherwise nobody knows why it is gone.
    const result = now?.state ?? (right.tests[right.path].state === 'stopped' ? 'stopped' : 'unknown');
    // A failed test on the original leaves only the absence of a reported crash. That is enough to
    // hold the candidate to it, but not to prove that the candidate broke it.
    const quiet = name === right.path && old.state === 'unknown' && Object.values(left.tests).some((t) => judged(t.state));
    const before = quiet || old?.state === 'pass' ? 'pass' : 'fail';
    const after = judged(result) ? result : old?.state === 'pass' && result === 'stopped' ? 'fail' : 'unreliable';
    return { before, after, sameFailure: after !== 'pass' && old?.error === now?.error };
  });
  if (rows.length < names.length) rows.push({ before: 'invalid', after: 'invalid' });
  const decisive = serious.map((action) => rows.find((row) => verdict(row, basis) === action)).find(Boolean)
    ?? { before: rows.every((row) => row.before === 'pass') ? 'pass' : 'fail', after: 'pass' };
  return {
    path: left.path, kind: left.kind, sameFailure: false, ...decisive,
    ran: names.filter((name) => earlier.includes(name) || judged(right.tests[name]?.state)),
    population: right.population, receipts: [...left.receipts, ...right.receipts],
  };
}

// `ran` names the tests of this probe that ran on an earlier candidate.
export async function evaluateProbePair({ verifier, files, changes, probe, ran }) {
  const after = candidate(files, changes, Object.keys(changes));
  const left = await observe(verifier, files, probe, 1);
  const right = await observe(verifier, after, probe, 1);
  return pair(left, right, probe.basis, ran);
}

const baselineTests = (verifier, files, tests) => tests.length
  ? verifier.run({ files, tests }) : { files: [], tests: [], suites: [], failures: [], code: 0 };

export async function prove({ verifier, files, tests, probes }) {
  inventory(files, tests, probes);
  const reasons = [];
  const old = await baselineTests(verifier, files, tests);
  if (broken(old) || (tests.length && !old.tests.length)) reasons.push('Baseline suite did not complete.');
  const observed = [];
  for (const probe of probes) {
    const check = await observe(verifier, files, probe, 3);
    const expected = probe.kind === 'neighbor' ? 'pass' : 'fail';
    if (check.outcome !== expected) reasons.push(probe.kind + ' expected ' + expected + ', observed ' + check.outcome);
    observed.push(check);
  }
  return { valid: !reasons.length, reasons, old, probes: observed, inputs: digest({ files, tests, probes, image: verifier.image }) };
}

// Passing tests must stay green. A previously red test must still fail in
// precisely the same way, except where an old repair target was named.
function compareOld(before, after, targets) {
  if (broken(after)) return ['Existing suite crashed or was interrupted.'];
  if (digest(population(before)) !== digest(population(after))) return ['Existing suite changed its test identities.'];
  const now = new Map(after.tests.map((row) => [identity(row), row]));
  const reasons = [];
  for (const target of targets) {
    if (!before.tests.some((r) => identity(r) === target && r.outcome === 'failed')) reasons.push('Unknown failing test: ' + target);
  }
  for (const original of before.tests) {
    const key = identity(original);
    const current = now.get(key);
    if (targets.includes(key)) {
      if (current.outcome !== 'passed') reasons.push('Existing failure still present: ' + key);
    } else if (current.outcome !== original.outcome) {
      reasons.push('Outcome changed: ' + key + ' (' + original.outcome + ' to ' + current.outcome + ')');
    } else if (stable(current.error) !== stable(original.error)) {
      reasons.push('Failure signature changed: ' + key);
    }
  }
  return reasons;
}

export async function verifyRepair({ verifier, files, tests, probes, changes, allowed, baseline, oldFailures = [] }) {
  inventory(files, tests, probes);
  const after = candidate(files, changes, allowed);
  const proof = baseline ?? await prove({ verifier, files, tests, probes });
  if (proof.inputs !== digest({ files, tests, probes, image: verifier.image })) throw new Error('Stale baseline proof.');
  if (!proof.valid) return { valid: false, reasons: proof.reasons, old: proof.old, probes: [] };
  const old = await baselineTests(verifier, after, tests);
  const reasons = compareOld(proof.old, old, oldFailures);
  const checks = [];
  for (const [index, probe] of probes.entries()) {
    const right = await observe(verifier, after, probe, 1);
    const result = pair(proof.probes[index], right);
    // An approved example must still consist of the same tests, unless its file was stopped.
    if (result.after !== 'fail' && right.population !== proof.probes[index].population
      && right.tests[right.path].state !== 'stopped') result.after = 'invalid';
    if (!passed(result.after)) reasons.push(probe.kind + ' observed ' + result.after);
    checks.push(result);
  }
  return { valid: !reasons.length, reasons, old, probes: checks, candidate: digest(after) };
}

// The individual runs keep held cases private. This final run also checks the
// proposed branch as a whole, including interactions with newly adopted tests.
export async function verifyPackage({ verifier, files, tests, probes, changes, allowed, baseline, oldFailures = [] }) {
  const originals = probes.filter((probe) => probe.kind !== 'attack');
  inventory(files, tests, originals);
  if (!baseline?.valid || baseline.inputs !== digest({ files, tests, probes: originals, image: verifier.image })) {
    throw new Error('Missing or stale baseline proof.');
  }
  let packageFiles = candidate(files, changes, allowed);
  for (const probe of probes) packageFiles = withProbe(packageFiles, probe);
  const run = await verifier.run({ files: packageFiles, tests: [...tests, ...probes.map((p) => p.path)], syntax: Object.keys(changes) });
  const subset = (include) => ({
    tests: run.tests.filter(include), suites: run.suites.filter(include), failures: run.failures.filter(include),
  });
  const reasons = compareOld(baseline.old, subset((r) => tests.includes(r.file)), oldFailures);
  for (const probe of probes) {
    const scope = subset((r) => r.file === probe.path);
    const expected = baseline.probes.find((p) => p.path === probe.path)?.population ?? probe.population;
    if (scope.failures.length || !scope.tests.length || [...scope.tests, ...scope.suites].some((r) => r.outcome !== 'passed')) {
      reasons.push('New test did not pass in final suite: ' + probe.path);
    } else if (expected && expected !== digest(population(scope))) {
      reasons.push('New test changed identity in final suite: ' + probe.path);
    }
  }
  return { valid: !reasons.length, reasons, receipt: run.receipt, candidate: digest(packageFiles) };
}
