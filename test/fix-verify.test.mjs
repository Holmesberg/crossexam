import assert from 'node:assert/strict';
import test from 'node:test';
import { identity, parseResults } from '../src/results.mjs';
import reporter from '../src/fix/reporter.mjs';
import { evaluateProbePair, prove, verifyPackage, verifyRepair } from '../src/fix/verify.mjs';

const old = 'test/current.test.mjs';
const app = 'src/total.mjs';
const probes = ['visible', 'neighbor', 'hidden', 'reserve'].map((kind) => ({
  kind, path: 'test/' + kind + '.test.mjs', source: kind,
}));
const source = { [app]: 'base', [old]: 'old', 'package.json': '{}' };
const prepare = { files: source, changes: { [app]: 'good' }, tests: [old], allowed: [app], probes };

function observe(file, outcome) {
  const row = { type: 'test', name: 'result', ancestry: [], suite: false, ordinal: 1, file, outcome };
  if (outcome === 'fail' || outcome === 'crash') {
    row.outcome = 'failed';
    row.error = { code: outcome === 'crash' ? 'ERR_MODULE_NOT_FOUND' : 'ERR_ASSERTION', failureType: 'testCodeFailure', message: 'wrong value' };
  }
  return { tests: [row], suites: [], failures: [], files: [file], code: row.error ? 1 : 0, receipt: file };
}

// Simulated, parsed Docker receipts only. No proposed test or repair runs on the host.
function mock(adjust = () => {}) {
  const calls = [];
  return { image: 'node', calls, run({ files, tests: [file] }) {
    const variant = files[app];
    calls.push({ variant, files, file });
    const red = file !== old && files[file] !== 'neighbor' && variant === 'base';
    const result = observe(file, red ? 'fail' : 'passed');
    adjust(result, file === old ? 'old' : files[file], variant, calls.length);
    return result;
  } };
}

test('seal each assertion three times and isolate withheld cases from every other process', async () => {
  const verifier = mock();
  const baseline = await prove({ ...prepare, verifier });
  assert.equal(baseline.valid, true);
  assert.equal(verifier.calls.length, 13);
  assert.deepEqual(baseline.probes.map((p) => p.outcome), ['fail', 'pass', 'fail', 'fail']);
  const result = await verifyRepair({ ...prepare, verifier, baseline });
  assert.ok(result.valid);
  assert.equal(verifier.calls.length, 18);
  for (const { files, file } of verifier.calls) {
    assert.equal(files[old], source[old]);
    assert.deepEqual(probes.filter((p) => p.path in files).map((p) => p.path), file === old ? [] : [file]);
  }
  await assert.rejects(verifyRepair({ ...prepare, verifier, baseline, files: { ...source, [old]: 'different' } }), /Stale/);
});

test('reject missing, redefined, flaky, skipped and non-asserting proofs', async () => {
  const verifier = mock();
  await assert.rejects(prove({ ...prepare, verifier, tests: [] }), /every frozen/);
  await assert.rejects(prove({ ...prepare, verifier, probes: probes.slice(1) }), /Expected/);
  for (const path of [old, 'test/../x.test.mjs', 'test/CURRENT.test.mjs', 'test/nul.test.mjs']) {
    await assert.rejects(prove({ ...prepare, verifier, probes: [{ ...probes[0], path }, ...probes.slice(1)] }));
  }
  for (const outcome of ['crash', 'passed', 'skipped', 'cancelled', 'todo']) {
    const verifier = mock((run, kind, _, index) => {
      if (kind === 'visible' && index === 3) run.tests = observe(run.files[0], outcome).tests;
    });
    const baseline = await prove({ ...prepare, verifier });
    assert.equal(baseline.valid, false);
    assert.equal(baseline.probes[0].outcome, 'invalid');
  }
});

test('refuse test edits, alias paths, empty changes and newly created files before running anything', async () => {
  const verifier = mock();
  for (const path of ['.git/config', '.env', '.env.local', '../escape.mjs', 'src/-flag.mjs', 'src/NUL.mjs', '.claude/settings.json']) {
    await assert.rejects(prove({ ...prepare, verifier, files: { ...source, [path]: 'no' } }));
  }
  for (const changes of [{}, { [app]: 'base' }, { [app]: '' }, { [old]: 'edited' }, { 'test/current.mjs': 'edit' },
    { 'package.json': 'other' }, { 'src/new.mjs': 'extra' }, { [app]: 'ok', [old]: 'edited' }]) {
    await assert.rejects(verifyRepair({ ...prepare, verifier, changes, allowed: [...Object.keys(source), ...Object.keys(changes)] }));
  }
  assert.equal(verifier.calls.length, 0);
});

test('preserve old failures by identity and signature, require a named old failure to turn green', async () => {
  const target = identity(observe(old, 'fail').tests[0]);
  const verifier = mock((run, kind, variant) => {
    if (kind !== 'old' || variant === 'solved') return;
    Object.assign(run, observe(old, 'fail'));
    if (variant === 'different') run.tests[0].error.message = 'another failure';
    if (variant === 'missing') run.tests = [];
  });
  const check = (variant, oldFailures) => verifyRepair({ ...prepare, verifier, changes: { [app]: variant }, oldFailures });
  assert.equal((await check('same')).valid, true);
  for (const scenario of [['different'], ['missing'], ['solved'], ['same', [target]], ['same', ['unknown']]]) {
    assert.equal((await check(...scenario)).valid, false);
  }
  assert.equal((await check('solved', [target])).valid, true);
});

test('a removed test cannot masquerade as a pass, and a new failure cannot masquerade as an old one', async () => {
  const verifier = mock((run, kind, variant) => {
    if (variant === 'good' && kind === 'hidden') run.tests[0].name = 'unrelated';
    if (kind === 'attack') {
      Object.assign(run, observe(run.files[0], 'fail'));
      run.tests[0].error.message = variant;
    }
  });
  const check = await verifyRepair({ ...prepare, verifier });
  assert.equal(check.valid, false);
  assert.equal(check.probes[2].after, 'invalid');
  const attack = await evaluateProbePair({ ...prepare, verifier, probe: { path: 'test/attack.test.mjs', kind: 'attack', source: 'attack' } });
  assert.deepEqual([attack.before, attack.after, attack.sameFailure], ['fail', 'fail', false]);
});

test('the supervisor distinguishes assertion data with identical first lines', async () => {
  async function failure(actual) {
    let output = '';
    for await (const line of reporter([
      { type: 'test:start', data: { nesting: 0, name: 'red' } },
      { type: 'test:fail', data: { nesting: 0, name: 'red', file: old, details: { error: {
        code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure',
        cause: { code: 'ERR_ASSERTION', message: 'expected total', actual, expected: 3 },
      } } } },
      { type: 'test:plan', data: { nesting: 0, count: 1 } },
    ])) output += line;
    return parseResults(output).tests[0].error;
  }
  const a = await failure(2);
  assert.equal(a.code, 'ERR_ASSERTION');
  assert.notEqual(a.message, (await failure(1)).message);
});

test('the package gate checks old tests, original probes and adopted attacks together', async () => {
  const verifier = mock();
  const baseline = await prove({ ...prepare, verifier });
  const attack = { kind: 'attack', path: 'test/attack.test.mjs', source: 'attack' };
  const merged = [...probes, attack];
  const pair = await evaluateProbePair({ ...prepare, verifier, probe: attack });
  attack.population = pair.population;
  async function check(adjust) {
    verifier.run = ({ files, tests }) => {
      assert.equal(files[app], 'good');
      assert.deepEqual(tests, [old, ...merged.map((p) => p.path)]);
      for (const p of merged) assert.equal(files[p.path], p.source);
      const rows = tests.map((file) => observe(file, 'passed').tests[0]);
      adjust?.(rows);
      return { tests: rows, suites: [], failures: [], receipt: 'run' };
    };
    return verifyPackage({ ...prepare, probes: merged, verifier, baseline });
  }
  assert.equal((await check()).valid, true);
  assert.equal((await check((rows) => rows.pop())).valid, false);
  assert.equal((await check((rows) => { rows[0].outcome = 'skipped'; })).valid, false);
  assert.equal((await check((rows) => { rows[1].name = 'replacement'; })).valid, false);
  assert.equal((await check((rows) => { rows.at(-1).name = 'different attack'; })).valid, false);
  await assert.rejects(verifyPackage({ ...prepare, verifier, baseline, probes: [...merged, attack] }), /Expected/);
});
