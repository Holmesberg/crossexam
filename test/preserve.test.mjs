import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { fixedLane } from '../src/lanes/fixed.mjs';
import { validatePack } from '../src/preserve-pack.mjs';
import { createRun, loadRun, runDir } from '../src/store.mjs';
import { readJson, writeJson, writeText } from '../src/util.mjs';
import { latestAttempt, verifyEvidence } from '../src/verify-receipts.mjs';
import { cleanGit } from '../src/verify-source.mjs';
import { workflows } from '../src/workflows/index.mjs';

const fixture = fileURLToPath(new URL('./fixtures/preserve-docker.mjs', import.meta.url));
const pack = {
  appDir: 'app', root: '/project', paths: ['src', 'tests'], frozen: ['tests'], same: ['lock'], imports: [],
  tests: ['tests/a.mjs', 'tests/b.mjs'], concurrency: 2, timeoutSeconds: 20, writable: ['.local'],
  environment: { TEST_X: '1' }, databaseArgs: ['-c', 'max_connections=300'],
};
const regression = { 'app/src/value.mjs': 'export default 2;' };
const build = { command: ['node', 'src/build.mjs'], output: 'dist' };

function setup(t, edits = {}, options = {}, mode = 'normal') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-preserve-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const profileFile = path.join(root, 'profile.json');
  const profile = { preserve: { image: 'app', databaseImage: 'db', stateRoot: state, protected: { paths: [repo] } } };
  writeJson(profileFile, profile);
  writeText(path.join(root, 'mode'), mode);
  writeText(path.join(root, 'image-lock'), mode === 'wrong-image' ? 'old' : 'locked');
  writeJson(path.join(repo, 'pack.json'), { ...pack, ...options });
  writeText(path.join(repo, 'app/lock'), 'locked');
  writeText(path.join(repo, 'app/src/value.mjs'), 'export default 1;');
  writeText(path.join(repo, 'app/src/build.mjs'), `
    import fs from 'node:fs';
    if (process.env.TEST_DATABASE_URL || process.env.TEST_FAIL) process.exit(2);
    fs.writeFileSync('dist/built', 'yes');`);
  writeText(path.join(repo, 'app/tests/a.mjs'), `
    import test from 'node:test';
    import value from '../src/value.mjs';
    test('value', () => {
      if (value !== 1) throw Error('wrong value ' + new URL(process.env.TEST_DATABASE_URL).password + ' token=hidden-value');
    });`);
  writeText(path.join(repo, 'app/tests/b.mjs'), `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    test('control', () => {
      assert.equal(process.env.TEST_X, '1');
      assert.equal(fs.existsSync('tests/extra'), false);
      ${options.build ? "assert.equal(fs.readFileSync('dist/built', 'utf8'), 'yes');" : ''}
    });`);
  if (mode === 'stored') {
    writeJson(path.join(repo, 'empty.json'), { ...pack, ...options, seed: undefined });
    writeText(path.join(repo, 'app/src/key.mjs'), "export default 'old';");
    writeText(path.join(repo, 'app/src/seed.mjs'), `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import key from './key.mjs';
      assert.equal(process.env.TEST_X, '1');
      assert.equal(fs.readFileSync('dist/built', 'utf8'), 'yes');
      assert.equal(fs.readFileSync(process.env.TEST_DB_FILE, 'utf8'), '{}');
      fs.writeFileSync(process.env.TEST_DB_FILE, JSON.stringify({ [key]: 'saved' }));`);
    writeText(path.join(repo, 'app/tests/stored.mjs'), `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import test from 'node:test';
      import key from '../src/key.mjs';
      test('read stored data', () => {
        const data = JSON.parse(fs.readFileSync(process.env.TEST_DB_FILE));
        assert.equal(data[key], Object.keys(data).length ? 'saved' : undefined);
      });`);
  }
  if (options.capabilities) writeJson(path.join(repo, 'app/tests/caps.json'), { capabilities: [
    { id: 'gap', name: 'No checks', status: 'intended', coverage: 'none', paths: ['app/src/**'] },
    ...['value', 'control', 'absent'].map((pattern) => ({ id: pattern, name: pattern, status: 'intended', coverage: 'executable',
      paths: ['app/src/**'], checks: [{ file: pattern === 'value' ? 'tests/a.mjs' : 'tests/b.mjs', pattern }] })),
  ] });
  const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...cleanGit }, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  const commit = () => {
    git('add', '.');
    git('commit', '--allow-empty', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const baseline = commit();
  for (const [file, content] of Object.entries(edits)) {
    if (content === null) fs.unlinkSync(path.join(repo, file));
    else writeText(path.join(repo, file), content);
  }
  const candidate = commit();
  writeText(path.join(repo, 'pack.json'), 'invalid on disk');
  const lanes = { fixed: fixedLane({ docker: [process.execPath, fixture, root] }) };
  const calls = () => fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  function withPack(pack) {
    const inputs = { repo, pack, baseline, candidate: mode === 'self' ? baseline : candidate };
    const run = createRun(state, { workflow: 'preserve', spec: { profileFile, inputs } });
    const dir = runDir(state, run.id);
    const go = () => execute({ state, run: loadRun(state, run.id), lanes, workflow: workflows.preserve, profile });
    const cli = (...args) => execFileSync(process.execPath, ['bin/crossexam.mjs', ...args, run.id, '--state', state], { encoding: 'utf8' });
    return { dir, go, cli, calls, profile, profileFile, withPack, attempt: () => latestAttempt(path.join(dir, 'receipts')),
      report: () => readJson(path.join(dir, 'preservation.json'), null), md: () => fs.readFileSync(path.join(dir, 'preservation.md'), 'utf8') };
  }
  return withPack('pack.json');
}

async function review(f) {
  const result = await f.go();
  assert.equal(result.state, 'awaiting_approval', result.error);
  assert.equal(result.pause.gate, 'behavior');
  assert.deepEqual(result.gates.behavior.files, ['preservation.json', 'preservation.md']);
  assert.equal(f.report().verdict, 'review');
  assert.equal(verifyEvidence(f.dir), null);
  return f.report();
}

test('baseline against itself finishes, uses no agents and tracks sources, outputs, profile and receipts', async (t) => {
  const f = setup(t, regression, {}, 'self');
  const result = await f.go();
  assert.equal(result.state, 'done', result.error);
  assert.deepEqual(result.gates, {});
  assert.equal(result.usage.agentsStarted, 0);
  assert.equal(f.report().verdict, 'preserved');
  assert.equal(f.report().counts.preserved, 2);
  assert.equal(verifyEvidence(f.dir), null);
  const tests = f.calls().filter((a) => a.includes('--test'));
  assert.equal(tests.length, 2);
  assert.ok(tests.every((a) => a.includes('--test-concurrency=2') && a.includes('/project/.local:rw,exec,mode=1777')));
  assert.ok(f.calls().filter((a) => a.includes('--detach')).every((a) => a.at(-1) === 'max_connections=300'));
  for (const file of [f.profileFile, path.join(f.dir, 'preservation.md'), path.join(f.attempt(), 'source/baseline/app/src/value.mjs'),
    path.join(f.attempt(), 'result.json'),
    path.join(f.attempt(), 'outputs/candidate-0/tests.jsonl'), path.join(f.attempt(), '001-git--c.stdout.txt')]) {
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, 'changed');
    assert.match(f.cli('status'), /State \*\*stale/);
    fs.writeFileSync(file, original);
  }
  f.profile.preserve.protected.ports = [5432];
  writeJson(f.profileFile, f.profile);
  const failed = await f.go();
  assert.equal(failed.state, 'failed');
  assert.equal(failed.output, undefined);
  assert.doesNotMatch(f.cli('status'), /Verdict \*\*preserved/);
});

test('only a baseline seed exposes a renamed storage key, including on both reruns', async (t) => {
  const edits = {
    'app/src/key.mjs': "export default 'new';",
    'app/src/seed.mjs': 'process.exit(9);',
    'app/src/build.mjs': "import fs from 'node:fs'; fs.writeFileSync('dist/built', 'candidate');",
  };
  const f = setup(t, edits, { build, seed: ['node', 'src/seed.mjs'], tests: ['tests/a.mjs', 'tests/stored.mjs'] }, 'stored');
  const empty = f.withPack('empty.json');
  const result = await empty.go();
  assert.equal(result.state, 'done', result.error);
  assert.equal(empty.report().verdict, 'preserved');
  assert.equal(empty.report().counts.preserved, 2);
  assert.doesNotMatch(empty.md(), /data written by the baseline/);
  assert.equal(empty.calls().filter((args) => args[0] === 'run').length, 7); // lock, two builds, two databases, two tests

  const report = await review(f);
  assert.deepEqual(report.tests.map((row) => [row.name, row.class]), [['value', 'preserved'], ['read stored data', 'regressed']]);
  assert.match(f.md(), /Each side started on data written by the baseline\./);
  const seeds = readJson(path.join(f.attempt(), 'result.json')).commands.filter(({ name }) => name.endsWith('-docker-run'))
    .map(({ name }) => readJson(path.join(f.attempt(), name + '.json')).command.args).filter((args) => args.includes('src/seed.mjs'));
  assert.deepEqual(seeds.map((args) => args[args.indexOf('--name') + 1].split('-').slice(-3).join('-')),
    ['baseline-0-seed', 'candidate-0-seed', 'baseline-1-seed', 'candidate-1-seed', 'baseline-2-seed', 'candidate-2-seed']);
  for (const args of seeds) assert.ok(args.some((arg) => arg.startsWith('TEST_DATABASE_URL=postgresql://verify:[redacted]@')));
});

test('a failing candidate-side seed stops before tests, leaves no verdict and cleans up', async (t) => {
  const seed = ['node', '--eval', "if (process.env.TEST_DATABASE_URL.includes('candidate-0-db')) process.exit(7)"];
  const f = setup(t, {}, { seed });
  const result = await f.go();
  assert.equal(result.state, 'failed');
  assert.match(result.error, /candidate seed failed.*7/);
  assert.equal(f.report(), null);
  const calls = f.calls();
  assert.equal(calls.filter((args) => args.includes('--test')).length, 1);
  const name = calls.at(-3)[calls.at(-3).indexOf('--name') + 1];
  assert.match(name, /candidate-0-seed$/);
  assert.deepEqual(calls.slice(-2), [['rm', '--force', name.replace(/seed$/, 'db')], ['network', 'rm', name.replace(/seed$/, 'net')]]);
  for (const marker of ['resources.json', 'in-flight.json']) assert.ok(!fs.existsSync(path.join(f.attempt(), marker)));
});

test('only the regression is blamed, both sides rerun only its file, and approvals bind the evidence', async (t) => {
  const f = setup(t, regression);
  const report = await review(f);
  assert.deepEqual(report.tests.map((row) => [row.name, row.class]), [['value', 'regressed'], ['control', 'preserved']]);
  assert.match(f.md(), /tests\/a.mjs.*value.*regressed.*wrong value \[redacted\]/);
  assert.doesNotMatch(f.md(), /hidden-value/);
  const tests = f.calls().filter((a) => a.includes('--test'));
  assert.equal(tests.length, 6);
  for (const args of tests.slice(2)) assert.deepEqual(args.filter((a) => a.startsWith('./')), ['./tests/a.mjs']);
  assert.equal(new Set(tests.map((a) => a[a.indexOf('--network') + 1])).size, 6);
  const raw = fs.readFileSync(path.join(f.attempt(), 'outputs/candidate-0/tests.jsonl'), 'utf8');
  assert.match(raw, /wrong value \[redacted\]/);
  assert.doesNotMatch(raw, /hidden-value/);
  f.cli('approve', '--note', 'I accept the change.');
  assert.equal((await f.go()).state, 'done');
  assert.equal(path.basename(f.attempt()), '000002');
  fs.appendFileSync(path.join(f.dir, 'preservation.json'), ' ');
  assert.match(f.cli('status'), /approval expired.*preservation.json/);
  await review(f);
});

test('a candidate cannot weaken the frozen test or replace the pack on disk or in its commit', async (t) => {
  const f = setup(t, { ...regression, 'pack.json': '{}', 'app/tests/a.mjs': "import test from 'node:test'; test('value', () => {});" },
    { capabilities: 'tests/caps.json' });
  const report = await review(f);
  assert.equal(report.counts.regressed, 1);
  assert.equal(report.tests[0].name, 'value');
  assert.ok(report.uncovered.some(({ id }) => id === 'value'));
  assert.deepEqual(report.changedFrozen, ['app/tests/a.mjs']);
  assert.match(f.md(), /app\/tests\/a.mjs/);
});

test('a frozen addition is absent and a frozen deletion restored without a gate', async (t) => {
  const f = setup(t, { 'app/tests/extra': 'extra', 'app/tests/a.mjs': null });
  const result = await f.go();
  assert.equal(result.state, 'done', result.error);
  assert.equal(f.report().counts.preserved, 2);
  assert.deepEqual(f.report().changedFrozen, ['app/tests/a.mjs', 'app/tests/extra']);
  assert.match(f.md(), /app\/tests\/extra/);
});

test('removing the imported module leaves the frozen check unbound', async (t) => {
  const report = await review(setup(t, { 'app/src/value.mjs': null, 'app/src/build.mjs': null }));
  assert.equal(report.counts.unbound, 1);
  assert.match(report.tests[0].message, /value.mjs/);
});

for (const mode of ['once', 'omit']) test(mode === 'once' ? 'one failure then passes is flaky' : 'a file missing from a rerun is flaky', async (t) => {
  const edit = mode === 'omit' ? regression : { 'app/src/value.mjs': "export default process.env.TEST_DATABASE_URL.includes('candidate-0-db') ? 2 : 1;" };
  const report = await review(setup(t, edit, {}, mode));
  assert.equal(report.counts.flaky, 1);
  assert.equal(report.counts.regressed, 0);
  assert.deepEqual(report.flakyFiles, ['tests/a.mjs']);
});

for (const mode of ['wrong-image', 'changed-lock']) test(`same refuses ${mode} before tests`, async (t) => {
  const f = setup(t, mode === 'wrong-image' ? {} : { 'app/lock': 'new' }, {}, mode);
  const result = await f.go();
  assert.equal(result.state, 'failed');
  assert.match(result.error, /rebuilt from lock/);
  assert.ok(!f.calls().some((args) => args.includes('--test')));
});

test('a candidate build failure blocks review and a baseline failure stops the run', async (t) => {
  const f = setup(t, { 'app/src/build.mjs': 'process.exit(7)' }, { build });
  const report = await review(f);
  assert.match(report.buildFailure, /candidate build failed.*7/);
  assert.equal(report.counts.preserved, 0);
  assert.equal(f.calls().filter((a) => a.includes('--test')).length, 1);
  const broken = setup(t, {}, { build, environment: { TEST_FAIL: '1' } });
  const result = await broken.go();
  assert.equal(result.state, 'failed');
  assert.match(result.error, /baseline build failed.*2/);
  assert.equal(broken.report(), null);
});

test('builds run once per side and their outputs are available on every rerun', async (t) => {
  const f = setup(t, regression, { build });
  const report = await review(f);
  assert.equal(report.counts.preserved, 1);
  assert.equal(report.counts.regressed, 1);
  assert.equal(f.calls().filter((a) => a.includes('src/build.mjs')).length, 2);
  assert.equal(f.calls().filter((a) => a.some((s) => s.endsWith('target=/project/dist,readonly'))).length, 6);
});

test('truncated results never produce a verdict and a pending action prevents resume', async (t) => {
  const f = setup(t, {}, {}, 'truncate');
  const result = await f.go();
  assert.equal(result.state, 'failed');
  assert.match(result.error, /Incomplete results/);
  assert.equal(f.report(), null);
  const calls = f.calls();
  for (const marker of ['resources.json', 'in-flight.json']) {
    writeJson(path.join(f.attempt(), marker), {});
    assert.match((await f.go()).error, /Reconciliation required/);
    assert.deepEqual(f.calls(), calls);
  }
});

test('a passing control cannot stand in for a missing or silent baseline file, and a skipped baseline cannot pass', async (t) => {
  for (const [mode, error] of [['missing', /Missing baseline results for tests\/a.mjs/],
    ['silent', /baseline ran no tests in tests\/a.mjs/], ['skipped', /No passing baseline/]]) {
    const f = setup(t, {}, {}, mode);
    assert.match((await f.go()).error, error);
    assert.equal(f.report(), null);
    assert.equal(f.calls().filter((args) => args.includes('--test')).length, 1);
  }
});

test('protected database ports block preserve before Docker', async (t) => {
  const f = setup(t);
  f.profile.preserve.protected.ports = [5432];
  writeJson(f.profileFile, f.profile);
  assert.match((await f.go()).error, /Protected resource: port 5432/);
  assert.deepEqual(f.calls(), []);
});

test('touched capabilities require intended coverage and a matching preserved test in the baseline manifest', async (t) => {
  const f = setup(t, { 'app/src/new': 'changed', 'app/tests/caps.json': '{}', 'README.md': 'changed' }, { capabilities: 'tests/caps.json' });
  const report = await review(f);
  assert.equal(report.counts.preserved, 2);
  assert.deepEqual(report.uncovered.map((item) => item.id), ['gap', 'absent']);
  assert.match(f.md(), /not covered[\s\S]*gap/);
  assert.deepEqual(report.unmapped, ['README.md', 'app/tests/caps.json']);
  assert.match(f.md(), /no capability names[\s\S]*README\.md/);
});

test('Git archive attributes cannot silently remove a changed module', async (t) => {
  const f = setup(t, { ...regression, '.gitattributes': 'app/src/value.mjs export-ignore\n' });
  assert.match((await f.go()).error, /Archived file missing or changed: app\/src\/value.mjs/);
  assert.deepEqual(f.calls(), []);
});

test('invalid packs fail validation before Docker', async (t) => {
  for (const bad of [{ unexpected: true }, { paths: [] }, { appDir: '..' }, { root: 'app' }, { root: '/app/../x' },
    { tests: ['tests-other/a'] }, { tests: ['tests/../x'] }, { frozen: ['other'] }, { imports: ['--eval'] }, { same: [2] },
    { databaseArgs: {} }, { writable: ['tests/x'] }, { writable: ['node_modules'] }, { writable: ['/project/tests/x'] },
    { writable: ['/tmp/x'] }, { writable: ['/'] }, { writable: ['/home/../etc'] }, { environment: { TEST_DATABASE_URL: 'x' } },
    { timeoutSeconds: 0 }, { concurrency: 1.5 }, { build: { ...build, other: 2 } }, { build: { ...build, output: '../dist' } },
    { seed: null }, { seed: 'node' }, { seed: [] }, { seed: [''] }, { seed: ['node', 2] }, { seed: ['node', 'a\0b'] },
    { seed: ['../node'] }, { seed: ['/bin/node'] }, { capabilities: '/abs' }]) assert.throws(() => validatePack({ ...pack, ...bad }), Error, JSON.stringify(bad));
  assert.doesNotThrow(() => validatePack({ ...pack, writable: ['.local', '/home/someone'] }));
  const f = setup(t, {}, { tests: ['src/value.mjs'] });
  assert.match((await f.go()).error, /outside frozen/);
  assert.deepEqual(f.calls(), []);
});

for (const [mode, edits] of [['exit-7', {}], ['exit-1', {}], ['exit-137', regression], ['exit-0', regression]]) {
  test(`a candidate test process that ends with ${mode}, against its own results, is never preserved`, async (t) => {
    const f = setup(t, edits, {}, mode);
    const report = await review(f);
    assert.equal(report.unexplainedExits[0].side, 'candidate');
    assert.equal(report.unexplainedExits[0].code, Number(mode.slice(5)));
    assert.match(f.md(), /ended in a way its results do not explain/);
    if (edits === regression) assert.equal(report.counts.regressed, 1);
  });
}

test('an ordinary regression needs no exit explanation', async (t) => {
  const report = await review(setup(t, regression));
  assert.deepEqual(report.unexplainedExits, []);
});

test('a clean rerun keeps an unanswered gate, and an answer releases it', async (t) => {
  const once = { 'app/src/value.mjs': `
    const url = process.env.TEST_DATABASE_URL;
    export default url.includes('000001-candidate-0-db') ? 2 : 1;` };
  const f = setup(t, once);
  await review(f);
  for (const _ of [1, 2]) {
    const report = await review(f);
    assert.equal(report.counts.flaky, 0);
    assert.equal(report.unanswered.attempt, '000001');
    assert.match(f.md(), /nobody has reviewed[\s\S]*value · flaky/);
  }
  f.cli('approve', '--note', 'Seen.');
  const done = await f.go();
  assert.equal(done.state, 'done', done.error);
  assert.equal(f.report().verdict, 'preserved');
});
