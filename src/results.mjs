import { isDeepStrictEqual } from 'node:util';
import { count, maxBytes, maxMessage, totals } from './reporters/node-test.mjs';

const outcomes = ['passed', 'failed', 'skipped', 'todo', 'cancelled'];
const classes = ['preserved', 'regressed', 'fixed', 'failing-both', 'unbound', 'missing', 'added', 'not-run', 'flaky', 'environment'];
const text = (value) => typeof value === 'string';
const label = (value) => value === null || (text(value) && value.length > 0);
const only = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => keys.includes(key));

function validError(error) {
  return only(error, ['code', 'failureType', 'message', 'exitCode', 'signal'])
    && label(error.code) && label(error.failureType)
    && text(error.message) && error.message.length <= maxMessage && !/[\r\n\u2028\u2029]/.test(error.message)
    && (error.exitCode === undefined || Number.isInteger(error.exitCode))
    && (error.signal === undefined || text(error.signal));
}

function validResult(row) {
  if (!text(row?.file) || !row.file || /^(?:\/|[a-z]:\/)|[\\\0]/i.test(row.file)) return false;
  if (row.error !== undefined && !validError(row.error)) return false;
  if (row.type === 'file') return only(row, ['type', 'file', 'error']);
  if (row.type !== 'test' || !only(row, ['type', 'file', 'ancestry', 'name', 'suite', 'outcome', 'error'])) return false;
  if (!Array.isArray(row.ancestry) || !row.ancestry.every(text) || !text(row.name) || typeof row.suite !== 'boolean') return false;
  if (!outcomes.includes(row.outcome)) return false;
  if (row.outcome === 'failed' || row.outcome === 'cancelled') return !!row.error;
  return !row.error || row.outcome === 'todo' || row.outcome === 'skipped';
}

export const identity = ({ file, ancestry, name, ordinal }) => JSON.stringify([file, ancestry, name, ordinal]);

export function parseResults(text) {
  if (!text.endsWith('\n')) throw new Error('Incomplete results.');
  const lines = text.slice(0, -1).split('\n');
  const counts = totals();
  const files = new Set();
  const closed = new Set();
  const ordinals = new Map();
  const tests = [];
  const suites = [];
  const failures = [];
  for (const [index, line] of lines.entries()) {
    if (Buffer.byteLength(line) > maxBytes) throw new Error('Oversized result line.');
    const row = JSON.parse(line);
    if (index === lines.length - 1) {
      if (!isDeepStrictEqual(row, { type: 'end', totals: counts })) throw new Error('Missing or inconsistent result totals.');
      break;
    }
    if (!validResult(row) || closed.has(row.file)) throw new Error('Invalid result line ' + (index + 1));
    if (row.type === 'file') {
      if (!row.error && files.has(row.file)) throw new Error('Expected an empty file.');
      if (row.error) failures.push(row);
      closed.add(row.file);
    } else {
      const key = JSON.stringify([row.file, row.ancestry, row.name, row.suite]);
      row.ordinal = (ordinals.get(key) ?? 0) + 1;
      ordinals.set(key, row.ordinal);
      if (row.suite) suites.push(row);
      else tests.push(row);
    }
    counts[count(row)]++;
    files.add(row.file);
  }
  return { tests, suites, failures, files: [...files].sort() };
}

// Why a file failed only on the candidate. A missing project module or export means
// the frozen test lost its target; a missing package means the environment differs.
// Anything else is the candidate's own crash, and must never be blamed on either.
function candidateFailure({ code, message }) {
  const missing = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(code)
    && /^Cannot find (?:module|package) '([^']+)'/.exec(message);
  const match = missing || /^The requested module '([^']+)' does not provide an export named '/.exec(message)
    || /^Named export '[^']+' not found\. The requested module '([^']+)'/.exec(message);
  if (!match) return 'regressed';
  const specifier = match[1].replace(/\\/g, '/');
  return /^(?:\.\.?\/|\/|[a-z]:\/|file:\/)/i.test(specifier) && !specifier.includes('/node_modules/') ? 'unbound' : 'environment';
}

function indexRun(run) {
  return {
    files: new Set(run.files),
    tests: new Map(run.tests.map((test) => [identity(test), test])),
    failed: new Set(run.failures.map((row) => row.file)),
  };
}

function varies(runs, file, key) {
  const first = runs[0];
  return runs.some((run) => run.files.has(file) && (run.tests.get(key)?.outcome !== first.tests.get(key)?.outcome
    || run.failed.has(file) !== first.failed.has(file)));
}

function classify(before, after) {
  if ([before, after].some((value) => value && !['passed', 'failed'].includes(value))) return 'not-run';
  if (!before) return 'added';
  if (!after) return 'missing';
  if (before === 'passed') return after === 'passed' ? 'preserved' : 'regressed';
  return after === 'passed' ? 'fixed' : 'failing-both';
}

function failuresFor(runs, side, baseline) {
  const failures = [];
  for (const [index, run] of runs.entries()) {
    for (const row of run.failures) {
      let result = 'environment';
      if (side === 'candidate' && baseline.files.has(row.file) && !baseline.failed.has(row.file)) {
        result = run.tests.some((test) => test.file === row.file) ? 'regressed' : candidateFailure(row.error);
      }
      failures.push({ side, run: index, ...row, class: result });
    }
    // subtestsFailed is an aggregate of failures already reported below the suite.
    for (const suite of run.suites) {
      if (['failed', 'cancelled'].includes(suite.outcome) && suite.error.failureType !== 'subtestsFailed') {
        failures.push({ side, run: index, ...suite });
      }
    }
  }
  return failures;
}

export function compareResults({ baseline, candidate, reruns = {} }) {
  const left = [baseline, ...(reruns.baseline ?? [])];
  const right = [candidate, ...(reruns.candidate ?? [])];
  const a = left.map(indexRun);
  const b = right.map(indexRun);
  const failures = [...failuresFor(left, 'baseline', a[0]), ...failuresFor(right, 'candidate', a[0])];
  const blocked = new Map();
  for (const row of failures) if (row.run === 0 && row.type === 'file') blocked.set(row.file, row.class);
  const identities = new Map([...a, ...b].flatMap((run) => [...run.tests]));
  const tests = [...identities.keys()].sort().map((key) => {
    const { file, ancestry, name, ordinal } = identities.get(key);
    const before = a[0].tests.get(key)?.outcome ?? null;
    const after = b[0].tests.get(key)?.outcome ?? null;
    let result = blocked.get(file);
    if (varies(a, file, key) || varies(b, file, key)) result = 'flaky';
    else if (!b[0].files.has(file)) result = 'environment';
    else if (result === 'regressed' && before !== 'passed') result = classify(before, 'failed');
    return { file, ancestry, name, ordinal, baseline: before, candidate: after, class: result ?? classify(before, after) };
  });
  failures.sort((x, y) => x.file < y.file ? -1 : x.file > y.file ? 1 : 0);
  return { tests, failures };
}

// Node's runner exits 0 when nothing failed and 1 when something did. Any other pairing means the process
// ended in a way its results don't show, such as a crash after the last test or a kill for memory.
export function exitExplained(code, { tests, suites, failures }) {
  const failed = failures.length > 0 || [...tests, ...suites].some((row) => ['failed', 'cancelled'].includes(row.outcome));
  return code === (failed ? 1 : 0);
}

export function needsRerun({ tests, failures }) {
  const files = new Set(failures.map((row) => row.file));
  for (const row of tests) {
    if (!['preserved', 'failing-both', 'added', 'not-run'].includes(row.class)) files.add(row.file);
  }
  return [...files].sort();
}

export function summarize({ tests, failures }) {
  const counts = Object.fromEntries(classes.map((name) => [name, 0]));
  for (const row of tests) counts[row.class]++;
  const good = (row) => row.class === 'preserved' || (row.class === 'added' && row.candidate === 'passed');
  return { counts, clean: !failures.length && counts.preserved > 0 && tests.every(good) };
}
