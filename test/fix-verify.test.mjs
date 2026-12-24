import assert from 'node:assert/strict';
import test from 'node:test';
import { identity, parseResults } from '../src/results.mjs';
import reporter from '../src/fix/reporter.mjs';
import { verdict } from '../src/fix/rules.mjs';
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

test('a counterexample is compared test by test, and a crash is told apart from a failed assertion', async () => {
  const file = 'test/attack.test.mjs';
  const row = (name, outcome, ancestry = []) => ({ ...observe(file, outcome).tests[0], name, ancestry });
  const because = (failureType, test, extra) => ({ ...test, ...extra, error: { ...test.error, failureType } });
  const [a, wrong, crash] = ['passed', 'fail', 'crash'].map((outcome) => row('a', outcome));
  const [typo, inside] = [row('typo', 'crash'), row('b', 'crash', ['cases'])];
  const parent = because('subtestsFailed', row('cases', 'crash'));
  const cut = because('cancelledByParent', inside, { outcome: 'cancelled' });
  cut.error.message = 'test did not finish before its parent and was cancelled';
  const failed = { failures: [{ type: 'file', file, error: { code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure', message: 'test failed' } }] };
  const suite = { tests: [inside], suites: [{ ...parent, suite: true }] };
  const whole = because('hookFailed', wrong, { name: '/app/' + file });
  const check = (before, after, basis, ran) => evaluateProbePair({ ...prepare, ran, probe: { path: file, kind: 'attack', source: 'attack', basis },
    verifier: mock((run, kind, variant) => Object.assign(run, [variant === 'base' ? before : after].map((x) => Array.isArray(x) ? { tests: x } : x)[0])) });
  for (const [about, before, after, seen, item, written, prior] of [
    ['wrong answer', [a], [wrong], 'pass fail', 'required', 'required', 'return-once'],
    ['exception', [a], [crash], 'pass fail', 'required', 'required', 'return-once'],
    ['never settles', [a], [because('cancelledByParent', crash, { outcome: 'cancelled' })], 'pass fail', 'required', 'required', 'return-once'],
    ['missing export', [a], { tests: [], ...failed }, 'pass fail', 'required', 'required', 'return-once'],
    ['no result at all', [a], [], 'pass fail', 'required', 'required', 'return-once'],
    ['crash after the last test', [a], { tests: [a], ...failed }, 'pass fail', 'required', 'required', 'return-once'],
    ['crash after the last test, now repaired', [wrong], { tests: [a], ...failed }, 'pass unreliable', 'unreliable', 'unreliable', 'return-once'],
    ['crash after the last test, beside an old failure', [a, row('b', 'fail')], { tests: [a, row('b', 'fail')], ...failed }, 'fail fail', 'required', 'unreliable', 'return-once'],
    ['crash after the last test on both', { tests: [a], ...failed }, { tests: [a], ...failed }, 'fail unreliable', 'unreliable', 'separate', 'objection'],
    ['skipped by the candidate', [a], [row('a', 'skipped')], 'pass fail', 'required', 'required', 'return-once'],
    ['wrong in a subtest', [row('b', 'passed', ['cases']), row('cases', 'passed')], [row('b', 'fail', ['cases']), parent], 'pass fail', 'required', 'required', 'return-once'],
    ['beside a broken test', [a, typo], [wrong, typo], 'pass fail', 'required', 'required', 'return-once'],
    ['still wrong', [wrong], [wrong], 'fail fail', 'required', 'separate', 'objection'],
    ['still wrong, in a callback', [because('uncaughtException', wrong)], [because('uncaughtException', wrong)], 'fail fail', 'required', 'separate', 'objection'],
    ['still wrong, in a hook', [because('hookFailed', wrong)], [because('hookFailed', wrong)], 'fail fail', 'required', 'separate', 'objection'],
    ['still wrong, checked after the whole file', [row('b', 'passed'), whole], [row('b', 'passed'), whole], 'fail fail', 'required', 'separate', 'objection'],
    ['wrong, then an exception', [wrong], [crash], 'fail unreliable', 'unreliable', 'return-once', 'return-once'],
    ['a new exception beside an old failure', [wrong, row('b', 'fail')], [wrong, row('b', 'crash')], 'fail fail', 'required', 'return-once', 'return-once'],
    ['an exception, then wrong', [crash], [wrong], 'fail fail', 'required', 'return-once', 'return-once'],
    ['loads only now, wrong', { tests: [], ...failed }, [wrong], 'fail fail', 'required', 'return-once', 'return-once'],
    ['old failure beside a repaired test', [wrong, row('b', 'fail')], [a, row('b', 'fail')], 'fail fail', 'required', 'separate', 'objection'],
    ['repaired', [wrong], [a], 'fail pass', 'holds', 'holds', 'holds'],
    ['repaired, checked after the whole file', [row('b', 'passed'), whole], [row('b', 'passed')], 'fail pass', 'holds', 'holds', 'holds'],
    ['an exception, now fine', [crash], [a], 'fail pass', 'holds', 'holds', 'holds'],
    ['subtest that starts only now', [row('cases', 'fail')], [row('b', 'passed', ['cases']), row('cases', 'passed')], 'fail pass', 'holds', 'holds', 'holds'],
    ['broken test', [typo], [typo], 'invalid invalid', 'inconclusive', 'inconclusive', 'inconclusive'],
    ['broken test in a suite', suite, suite, 'invalid invalid', 'inconclusive', 'inconclusive', 'inconclusive'],
    ['broken subtest', [inside, parent], [inside, parent], 'invalid invalid', 'inconclusive', 'inconclusive', 'inconclusive'],
    ['broken test beside a repaired one', [wrong, typo], [a, typo], 'invalid invalid', 'inconclusive', 'inconclusive', 'inconclusive'],
    ['subtest that nobody awaits', [row('b', 'fail', ['cases']), parent], [cut, parent], 'fail unreliable', 'unreliable', 'return-once', 'return-once'],
    ['a test is gone without a crash', [a, row('b', 'passed')], [a], 'pass unreliable', 'unreliable', 'unreliable', 'return-once'],
  ]) {
    const { before: was, after: is } = await check(before, after, 'item');
    assert.equal(was + ' ' + is, seen, about);
    const actions = [];
    for (const basis of ['item', 'written', 'prior']) actions.push(verdict(await check(before, after, basis), basis, false));
    assert.deepEqual(actions, [item, written, prior], about);
  }
  // What an earlier candidate showed still counts.
  for (const [first, after, want] of [
    [undefined, [crash], 'inconclusive'], [[wrong], [crash], 'unreliable'], [[a], [crash], 'unreliable'],
    [[a], [row('b', 'passed')], 'unreliable'], [[a, whole, typo], [a, typo], 'inconclusive'],
  ]) {
    const pair = await check([crash], after, 'item', first && (await check([crash], first, 'item')).ran);
    assert.equal(verdict(pair, 'item', false), want);
  }
});

test('the supervisor distinguishes assertion data with identical first lines', async () => {
  async function failure(actual, code = 'ERR_ASSERTION') {
    let output = '';
    for await (const line of reporter([
      { type: 'test:start', data: { nesting: 0, name: 'red' } },
      { type: 'test:fail', data: { nesting: 0, name: 'red', file: old, details: { error: {
        code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure',
        cause: { code, message: 'expected total', actual, expected: 3 },
      } } } },
      { type: 'test:plan', data: { nesting: 0, count: 1 } },
    ])) output += line;
    return parseResults(output).tests[0].error;
  }
  const a = await failure(2);
  assert.equal(a.code, 'ERR_ASSERTION');
  assert.notEqual(a.message, (await failure(1)).message);
  assert.equal((await failure(1, 404)).code, '404');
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
