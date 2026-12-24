import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import events from '../src/reporters/node-test.mjs';
import { compareResults, needsRerun, parseResults, summarize } from '../src/results.mjs';

const reporter = new URL('../src/reporters/node-test.mjs', import.meta.url);
const pass = "import test from 'node:test'; test('check', () => {});";
const fail = "import test from 'node:test'; test('check', () => { throw Error('broken'); });";

function report(t, files, status = 0) {
  fs.mkdirSync('.crossexam', { recursive: true });
  const cwd = fs.mkdtempSync(path.resolve('.crossexam/results-test-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [
    '--test', `--test-reporter=${reporter}`, '--test-reporter-destination=results.jsonl', ...Object.keys(files).filter((name) => !name.startsWith('node_modules/')),
  ], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(child.error);
  assert.ok([status].flat().includes(child.status), `exit ${child.status}: ${child.stderr}`);
  return fs.readFileSync(path.join(cwd, 'results.jsonl'), 'utf8');
}

const run = (...args) => parseResults(report(...args));
const classes = (comparison) => comparison.tests.map((row) => [row.file, row.name, row.class]);

test('nested results preserve the entire name, ancestry, order and duplicate ordinals', (t) => {
  const name = 'a "quoted"\n試験';
  const output = report(t, { 'sub/cases.mjs': `
    import { describe, it } from 'node:test';
    describe('outer', () => {
      describe('inner', () => {
        it('same', () => {});
        it('same', () => { throw Error('broken\\nprivate'); });
        it.skip('skip', () => {});
        it.todo('todo', () => { throw Error('expected'); });
        it(${JSON.stringify(name)}, () => {});
      });
      it('same', () => {});
    });
  ` }, 1);
  const { tests, suites, files } = parseResults(output);
  assert.deepEqual(files, ['sub/cases.mjs']);
  assert.deepEqual(suites.map((row) => [row.name, row.ancestry]), [['inner', ['outer']], ['outer', []]]);
  assert.deepEqual(tests.map((row) => [row.name, row.outcome, row.ordinal]), [
    ['same', 'passed', 1], ['same', 'failed', 2], ['skip', 'skipped', 1],
    ['todo', 'todo', 1], [name, 'passed', 1], ['same', 'passed', 1],
  ]);
  for (const row of tests.slice(0, 5)) assert.deepEqual(row.ancestry, ['outer', 'inner']);
  assert.deepEqual(tests[5].ancestry, ['outer']);
  assert.deepEqual(tests[1].error, { code: 'ERR_TEST_FAILURE', failureType: 'testCodeFailure', message: 'broken' });
  const parsed = parseResults(output);
  const comparison = compareResults({ baseline: parsed, candidate: parsed });
  assert.deepEqual(comparison.failures, []);
  assert.equal(summarize(comparison).counts.preserved, 3);
  assert.equal(summarize(comparison).counts['failing-both'], 1);
  assert.deepEqual(needsRerun(comparison), []);
});

test('empty skip and todo reasons and a timeout are never passes or regressions', (t) => {
  const candidate = run(t, { 'cases.mjs': `
    import test from 'node:test';
    test('skip', (t) => t.skip(''));
    test('todo', (t) => t.todo(''));
    test('timeout', { timeout: 10 }, () => new Promise((resolve) => setTimeout(resolve, 100)));
  ` }, 1);
  assert.deepEqual(candidate.tests.map((row) => row.outcome), ['skipped', 'todo', 'cancelled']);
  const comparison = compareResults({ baseline: candidate, candidate });
  assert.equal(summarize(comparison).counts['not-run'], 3);
});

test('a failing before hook is reported separately from its cancelled child', (t) => {
  const candidate = run(t, { 'hook.mjs': `
    import { before, describe, it } from 'node:test';
    describe('setup', () => {
      before(() => { throw Error('broken'); });
      it('child', () => {});
    });
  ` }, 1);
  assert.deepEqual(candidate.tests.map((row) => row.outcome), ['cancelled']);
  const comparison = compareResults({ baseline: candidate, candidate });
  assert.deepEqual(classes(comparison), [['hook.mjs', 'child', 'not-run']]);
  assert.deepEqual(comparison.failures.map((row) => [row.side, row.name, row.error.failureType]), [
    ['baseline', 'setup', 'hookFailed'], ['candidate', 'setup', 'hookFailed'],
  ]);
  assert.deepEqual(needsRerun(comparison), ['hook.mjs']);
});

test('a failed after hook alone prevents a clean result', (t) => {
  const source = (body) => `
    import { after, describe, it } from 'node:test';
    describe('suite', () => { after(() => { ${body} }); it('child', () => {}); });
  `;
  const baseline = run(t, { 'hook.mjs': source('') });
  const candidate = run(t, { 'hook.mjs': source("throw Error('broken');") }, [1, 0]); // Node 22 exits 0 here; preserve then also reports the exit.
  const comparison = compareResults({ baseline, candidate });
  assert.equal(comparison.tests.length, 1);
  assert.equal(comparison.failures.length, 1);
  assert.equal(comparison.failures[0].error.failureType, 'hookFailed');
  assert.equal(summarize(comparison).clean, false);
});

test('load diagnostics distinguish missing project modules and exports from packages and two-sided failures', (t) => {
  const relative = "import './gone.mjs';";
  const baseline = run(t, {
    'rel.mjs': pass + "test('second', () => {});", 'export.mjs': pass, 'pkg.mjs': pass,
    'both.mjs': relative, 'empty.mjs': '', 'bare.mjs': pass,
  }, 1);
  const candidate = run(t, {
    'rel.mjs': relative, 'export.mjs': "import { gone } from './empty.mjs';",
    'pkg.mjs': "import 'missing-package-for-test';", 'both.mjs': relative,
    'empty.mjs': '', 'bare.mjs': "import { gone } from 'node:path';",
  }, 1);
  const errors = Object.fromEntries(candidate.failures.map(({ file, error }) => [file, error]));
  assert.equal(errors['rel.mjs'].code, 'ERR_MODULE_NOT_FOUND');
  assert.match(errors['rel.mjs'].message, /gone\.mjs/);
  assert.match(errors['export.mjs'].message, /empty\.mjs.*gone/);
  assert.equal(errors['pkg.mjs'].code, 'ERR_MODULE_NOT_FOUND');
  assert.match(errors['pkg.mjs'].message, /missing-package-for-test/);
  const comparison = compareResults({ baseline, candidate });
  assert.deepEqual(classes(comparison), [
    ['bare.mjs', 'check', 'environment'], ['export.mjs', 'check', 'unbound'], ['pkg.mjs', 'check', 'environment'],
    ['rel.mjs', 'check', 'unbound'], ['rel.mjs', 'second', 'unbound'],
  ]);
  assert.deepEqual(comparison.failures.filter((row) => row.file === 'both.mjs').map((row) => row.class),
    ['environment', 'environment']);
  assert.deepEqual(needsRerun(comparison), ['bare.mjs', 'both.mjs', 'export.mjs', 'pkg.mjs', 'rel.mjs']);
});

test('a process exit invalidates even passes emitted before the crash', (t) => {
  const baseline = run(t, { 'crash.mjs': pass + "test('later', () => {});" });
  const output = report(t, { 'crash.mjs': pass + `
    test('exit', async () => {
      console.error('private stderr');
      await new Promise((resolve) => setTimeout(resolve, 60));
      process.exit(1);
    });
    test('later', () => {});
  ` }, 1);
  assert.doesNotMatch(output, /private stderr/);
  const candidate = parseResults(output);
  assert.equal(candidate.failures.length, 1);
  assert.equal(candidate.failures[0].error.exitCode, 1);
  assert.deepEqual(candidate.tests.map((row) => row.name), ['check']);
  const comparison = compareResults({ baseline, candidate });
  assert.deepEqual(classes(comparison), [['crash.mjs', 'check', 'regressed'], ['crash.mjs', 'later', 'regressed']]);
  assert.equal(summarize(comparison).clean, false);
});

test("a file that crashes while loading only on the candidate is the candidate's break, not the environment's", (t) => {
  const steady = "import test from 'node:test'; test('check', () => {}); test.skip('skip', () => {}); test('broken', () => { throw Error('x'); });";
  const baseline = run(t, { 'load.mjs': steady }, 1);
  const candidate = run(t, { 'load.mjs': steady + ' undefinedName();' }, 1);
  assert.match(candidate.failures[0].error.message, /undefinedName is not defined/);
  const comparison = compareResults({ baseline, candidate });
  assert.deepEqual(comparison.failures.map((row) => [row.side, row.class]), [['candidate', 'regressed']]);
  assert.deepEqual(classes(comparison), [
    ['load.mjs', 'broken', 'failing-both'], ['load.mjs', 'check', 'regressed'], ['load.mjs', 'skip', 'not-run'],
  ]);
  const reversed = compareResults({ baseline: candidate, candidate: baseline });
  assert.deepEqual(reversed.failures.map((row) => [row.side, row.class]), [['baseline', 'environment']]);
  assert.equal(summarize(reversed).counts.preserved, 0);
});

test('a crash after the last test shows beside a failed test', (t) => {
  const late = pass + " test('broken', () => { throw Error('x'); }); test('late', () => { BODY });";
  const baseline = run(t, { 'late.mjs': late.replace('BODY', '') }, 1);
  assert.deepEqual(baseline.failures, []);
  for (const body of ["setTimeout(() => { throw new RangeError('too late'); }, 20);", "setTimeout(() => Promise.reject(new RangeError('too late')), 20);"]) {
    const candidate = run(t, { 'test/late.mjs': late.replace('BODY', body) }, 1);
    assert.deepEqual(candidate.tests.map((row) => row.outcome), ['passed', 'failed', 'passed']);
    assert.deepEqual(candidate.failures.map((row) => [row.file, row.error.message]), [['test/late.mjs', 'too late']]);
  }
});

test('a file that exits successfully before its tests finish is never a pass', (t) => {
  const later = "test('later', async () => { await new Promise((resolve) => setTimeout(resolve, 60)); BODY });";
  const baseline = run(t, { 'early.mjs': pass + later.replace('BODY', '') });
  const candidate = run(t, { 'early.mjs': pass + later.replace('BODY', 'process.exit(0);') });
  assert.deepEqual(candidate.failures.map((row) => row.error.message), ['Test process ended with unfinished tests.']);
  const comparison = compareResults({ baseline, candidate });
  assert.deepEqual(classes(comparison), [['early.mjs', 'check', 'regressed'], ['early.mjs', 'later', 'regressed']]);
});

test('a broken installed package is the environment, and an event stream cut short yields no end line', async (t) => {
  const baseline = run(t, { 'a.mjs': pass });
  const candidate = run(t, { 'a.mjs': "import 'pkg';",
    'node_modules/pkg/package.json': '{"name":"pkg","type":"module","exports":"./gone.js"}' }, 1);
  assert.match(candidate.failures[0].error.message, /node_modules.pkg.gone\.js/);
  assert.equal(compareResults({ baseline, candidate }).failures[0].class, 'environment');
  async function* cut() { yield { type: 'test:plan', data: { nesting: 0, count: 2 } }; }
  await assert.rejects(async () => { for await (const line of events(cut())) assert.fail(line); }, /Incomplete test plan/);
});

test('an earlier failed assertion cannot hide an interrupted file', (t) => {
  const candidate = run(t, { 'interrupted.mjs': pass + `
    test('broken', () => { throw Error('broken'); });
    test('exit', async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      process.exit(1);
    });
  ` }, 1);
  assert.deepEqual(candidate.tests.map((row) => row.outcome), ['passed', 'failed']);
  assert.deepEqual(candidate.failures.map((row) => row.file), ['interrupted.mjs']);
  const comparison = compareResults({ baseline: candidate, candidate });
  assert.equal(summarize(comparison).counts.preserved, 0);
});

test('a file whose only test quits with exit code 0 is a failure, not an empty file', (t) => {
  const candidate = run(t, { 'quits.mjs': `
    import test from 'node:test';
    test('check', async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      process.exit(0);
    });
  ` });
  assert.deepEqual(candidate.tests, []);
  assert.deepEqual(candidate.failures.map((row) => [row.file, row.error.message]),
    [['quits.mjs', 'Test process ended with unfinished tests.']]);
});

test('the reporter bounds messages and omits output, stacks and subsequent lines', (t) => {
  const output = report(t, { 'error.mjs': `
    import test from 'node:test';
    console.log('private stdout');
    console.error('private stderr');
    test('message', () => { throw Error('a'.repeat(50000) + '\\nprivate'); });
  ` }, 1);
  assert.doesNotMatch(output, /private|node:internal|stack/);
  const { tests } = parseResults(output);
  assert.equal(tests[0].error.message, 'a'.repeat(512));
  assert.ok(output.length < 2000);
});

test('empty files are evidence of loading but never tests or clean by themselves', (t) => {
  const baseline = run(t, { 'empty.mjs': '' });
  assert.deepEqual(baseline.files, ['empty.mjs']);
  assert.deepEqual(baseline.tests, []);
  const candidate = run(t, { 'empty.mjs': pass });
  assert.equal(summarize(compareResults({ baseline, candidate })).clean, false);
  assert.deepEqual(classes(compareResults({ baseline: candidate, candidate: baseline })), [['empty.mjs', 'check', 'missing']]);
});

test('comparison orders identities, counts each class and selects only files needing a rerun', (t) => {
  const baseline = run(t, {
    'z.mjs': pass, 'a.mjs': fail, 'b.mjs': fail, 'c.mjs': pass, 'd.mjs': '', 'e.mjs': pass,
    'f.mjs': pass, 'g.mjs': "import test from 'node:test'; test.todo('check');",
  }, 1);
  const candidate = run(t, {
    'z.mjs': fail, 'a.mjs': pass, 'b.mjs': fail, 'c.mjs': pass, 'd.mjs': pass, 'e.mjs': '',
    'f.mjs': "import test from 'node:test'; test.skip('check');", 'g.mjs': pass,
  }, 1);
  const comparison = compareResults({ baseline, candidate });
  assert.deepEqual(classes(comparison), [
    ['a.mjs', 'check', 'fixed'], ['b.mjs', 'check', 'failing-both'], ['c.mjs', 'check', 'preserved'],
    ['d.mjs', 'check', 'added'], ['e.mjs', 'check', 'missing'], ['f.mjs', 'check', 'not-run'],
    ['g.mjs', 'check', 'not-run'], ['z.mjs', 'check', 'regressed'],
  ]);
  assert.deepEqual(summarize(comparison), { clean: false, counts: {
    preserved: 1, regressed: 1, fixed: 1, 'failing-both': 1, unbound: 0, missing: 1, added: 1, 'not-run': 2,
    flaky: 0, environment: 0,
  } });
  assert.deepEqual(needsRerun(comparison), ['a.mjs', 'e.mjs', 'z.mjs']);
});

test('at least one preserved test with only additions is clean', (t) => {
  const baseline = run(t, { 'ok.mjs': pass });
  const candidate = run(t, { 'ok.mjs': pass + "test('added', () => {});" });
  assert.equal(summarize(compareResults({ baseline, candidate })).clean, true);
  const broken = run(t, { 'ok.mjs': pass + "test('added', () => { throw Error('broken'); });" }, 1);
  const comparison = compareResults({ baseline, candidate: broken });
  assert.deepEqual(classes(comparison), [['ok.mjs', 'added', 'added'], ['ok.mjs', 'check', 'preserved']]);
  assert.equal(summarize(comparison).clean, false);
});

test('partial reruns detect pass to fail, fail to pass, disappearance and reappearance on either side', (t) => {
  const initial = run(t, { 'a.mjs': pass, 'b.mjs': fail, 'c.mjs': pass, 'd.mjs': pass, 'e.mjs': '' }, 1);
  const changes = run(t, { 'a.mjs': fail, 'b.mjs': pass, 'c.mjs': '', 'e.mjs': pass }, 1);
  for (const side of ['baseline', 'candidate']) {
    const comparison = compareResults({ baseline: initial, candidate: initial, reruns: { [side]: [changes, initial] } });
    assert.deepEqual(classes(comparison), [
      ['a.mjs', 'check', 'flaky'], ['b.mjs', 'check', 'flaky'], ['c.mjs', 'check', 'flaky'],
      ['d.mjs', 'check', 'preserved'], ['e.mjs', 'check', 'flaky'],
    ]);
    assert.deepEqual(needsRerun(comparison), ['a.mjs', 'b.mjs', 'c.mjs', 'e.mjs']);
    assert.equal(summarize(comparison).clean, false);
  }
});

test('every truncated prefix, malformed record and inconsistent or misplaced end is rejected', (t) => {
  const output = report(t, { 'case.mjs': pass, 'other.mjs': fail, 'empty.mjs': '' }, 1);
  const lines = output.trimEnd().split('\n');
  assert.equal(lines.length, 4);
  for (let i = 0; i < output.length; i++) assert.throws(() => parseResults(output.slice(0, i)));
  const end = lines.at(-1) + '\n';
  for (const text of [output + end, output + lines[0] + '\n', output + '\n', output.replace(lines[0], '{'),
    output.replace('"passed"', '"unknown"'), output.replace('"ancestry":[]', '"ancestry":[3]'),
    output.replace('"name":"check"', '"name":null'), output.replace('"message":"broken"', '"message":false'),
    output.replace('"passed":1', '"passed":2'), output.replace('"empty":1', '"empty":0'),
    output.replace(lines[0] + '\n', ''), output.replace('"check"', JSON.stringify('x'.repeat(20000)))]) {
    assert.notEqual(text, output);
    assert.throws(() => parseResults(text));
  }
});
