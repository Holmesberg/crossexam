import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { fixedLane } from '../src/lanes/fixed.mjs';
import { renderReport } from '../src/report.mjs';
import { createRun, loadRun, runDir } from '../src/store.mjs';
import { readJson, writeJson } from '../src/util.mjs';
import { latestAttempt, verifyEvidence } from '../src/verify-receipts.mjs';
import verify from '../src/workflows/verify.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-docker.mjs', import.meta.url));

function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-verify-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'journey.test.ts'), '// synthetic journey\n');
  fs.writeFileSync(path.join(repo, 'fixture.json'), '{"control": true}\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'fixture.json'), '{"control": false}\n');
  git('commit', '-qam', 'change fixture');
  const commit = git('rev-parse', 'HEAD');
  const profile = { verify: {
    stateRoot: state, image: 'example-browser', databaseImage: 'postgres:17',
    journeys: { consent: { appDir: '.', port: 44990, timeoutSeconds: 5, entry: 'journey.test.ts', fixtures: ['fixture.json'], witnesses: ['consent.png'] } },
    protected: { paths: [{ path: root, allowRun: true }], ports: [], prefixes: [], destinations: [] },
  } };
  const profileFile = path.join(root, 'profile.json');
  const mode = (value) => fs.writeFileSync(path.join(root, 'mode'), value);
  mode('pass');
  const lanes = { fixed: fixedLane({ docker: [process.execPath, fixture, root] }) };
  const create = (options = {}) => createRun(state, { workflow: 'verify', spec: { profileFile, inputs: {
    repo, candidate: commit, journey: 'consent', ...options,
  } } });
  const go = (run) => {
    writeJson(profileFile, profile);
    return execute({ state, run: loadRun(state, run.id), workflow: verify, lanes, profile });
  };
  const receipts = (run) => latestAttempt(path.join(runDir(state, run.id), 'receipts'));
  const evidence = (run) => verifyEvidence(runDir(state, run.id));
  const calls = () => {
    const file = path.join(root, 'docker.ndjson');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
  };
  return { root, repo, state, profile, mode, create, go, evidence, receipts, calls, git, commit };
}

for (const [rule, protect, message] of [
  ['path', (f) => f.profile.verify.protected.paths.push(path.join(f.state, 'runs')), /Protected resource: path/],
  ['port', (f) => f.profile.verify.protected.ports.push(44990), /Protected resource: port 44990/],
  ['destination', (f) => f.profile.verify.protected.destinations.push('http://localhost:44990/example'), /Protected resource: destination/],
  ['foreign name', (f) => f.profile.verify.protected.prefixes.push('crossexam-'), /Protected resource: name/],
]) {
  test(`verify denies a protected ${rule} before Docker`, async (t) => {
    const f = setup(t);
    const run = f.create();
    protect(f);
    const result = await f.go(run);
    assert.equal(result.state, 'failed');
    assert.match(result.error, message);
    assert.deepEqual(f.calls(), []);
    assert.match(f.evidence(run), message);
  });
}

test('verify rejects tracked secrets before archiving or launching Docker', async (t) => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.repo, '.env'), 'synthetic-placeholder');
  f.git('add', '.env');
  f.git('commit', '-qm', 'track forbidden fixture');
  const result = await f.go(f.create({ candidate: f.git('rev-parse', 'HEAD') }));
  assert.equal(result.state, 'failed');
  assert.match(result.error, /Invalid candidate file: \.env/);
  assert.deepEqual(f.calls(), []);
});

test('verify uses run-owned resources, redacts receipts, reuses the copy and refreshes the browser', async (t) => {
  const f = setup(t);
  const run = f.create({ without: [f.commit] });
  let result = await f.go(run);
  assert.equal(result.state, 'done', result.error);
  assert.equal(result.output.reusedSource, false);
  const first = f.receipts(run);
  assert.equal(fs.readFileSync(path.join(first, 'source', 'fixture.json'), 'utf8'), '{"control": true}\n');
  assert.equal(fs.readFileSync(path.join(f.repo, 'fixture.json'), 'utf8'), '{"control": false}\n');
  assert.equal(result.usage.agentsStarted, 0);
  assert.equal(f.evidence(run), null);
  const all = f.calls();
  assert.ok(all.some((args) => args.includes('--internal') && args.some((arg) => arg.endsWith('=isolated'))));
  assert.ok(all.every((args) => !args.includes('-p') && !args.includes('--publish') && !args.includes('--privileged')));
  const launches = all.filter((args) => args[0] === 'run');
  assert.equal(launches.length, 2);
  assert.ok(launches.every((args) => args[args.indexOf('--name') + 1].startsWith(`crossexam-${run.id}-`.toLowerCase())));
  assert.equal(launches[1].filter((arg) => arg.startsWith('type=bind')).length, 2);
  assert.ok(launches[1].some((arg) => arg.includes(',target=/candidate,readonly') && !arg.includes(f.repo)));
  const raw = fs.readdirSync(first).filter((file) => file.endsWith('.txt')).map((file) => fs.readFileSync(path.join(first, file), 'utf8')).join('\n');
  assert.match(raw, /\[redacted email\]/);
  assert.doesNotMatch(raw, /person@example|sample-pass|test-key|synthetic-token/);

  result = await f.go(run);
  assert.equal(result.state, 'done', result.error);
  assert.equal(result.output.reusedSource, true);
  assert.notEqual(f.receipts(run), first);
  assert.equal(f.calls().filter((args) => args.includes('--entrypoint')).length, 2);
  const current = f.receipts(run);
  assert.equal(fs.existsSync(path.join(current, 'source')), false);

  fs.writeFileSync(path.join(first, 'source', 'fixture.json'), 'tampered');
  assert.match(f.evidence(run), /inputs are stale/);
  result = await f.go(run);
  assert.equal(result.state, 'done', result.error);
  assert.equal(result.output.reusedSource, false);
  const repaired = f.receipts(run);
  const oldImage = readJson(path.join(repaired, 'result.json')).inputs.image;
  f.mode('new-image');
  assert.equal((await f.go(run)).state, 'done');
  assert.notEqual(readJson(path.join(f.receipts(run), 'result.json')).inputs.image, oldImage);
});

test('verify requires successful setup, the latest pass and an intact witness and receipts', async (t) => {
  const f = setup(t);
  const run = f.create();
  f.mode('setup-error');
  assert.equal((await f.go(run)).state, 'failed');
  assert.match(f.evidence(run), /network setup failed/);
  f.mode('missing-witness');
  assert.equal((await f.go(run)).state, 'failed');
  assert.match(f.evidence(run), /Missing or invalid browser witness/);
  f.mode('no-tests');
  assert.equal((await f.go(run)).state, 'failed');
  assert.match(f.evidence(run), /no complete passing tests/);
  f.mode('pass');
  const clean = await f.go(run);
  assert.equal(clean.state, 'done', clean.error);
  const dir = f.receipts(run);
  const accepted = readJson(path.join(dir, 'result.json'));
  const receipt = readJson(path.join(dir, `${accepted.commands[0].name}.json`));
  const log = path.join(dir, receipt.output.stdout.file);
  fs.appendFileSync(log, 'stale');
  assert.match(f.evidence(run), /receipts are missing, stale or failed/);
  fs.rmSync(clean.output.witnesses[0]);
  assert.match(f.evidence(run), /witness is missing or stale/);
  f.mode('browser-error');
  assert.equal((await f.go(run)).state, 'failed');
  assert.match(f.evidence(run), /Browser journey failed/);
});

test('a staged adapter changes browser evidence while leaving the candidate copy reusable', async (t) => {
  const f = setup(t);
  const journey = f.profile.verify.journeys.consent;
  journey.entry = 'tests/browser.test.ts';
  journey.adapter = 'external.test.ts';
  journey.closest = { entry: 'journey.test.ts', missing: 'The closest test does not drive Chromium.' };
  const run = f.create();
  assert.match((await f.go(run)).error, /Missing browser witness.*does not drive Chromium/);
  const adapter = path.join(f.root, journey.adapter);
  fs.writeFileSync(adapter, '// synthetic browser adapter\n');
  const passed = await f.go(run);
  assert.equal(passed.state, 'done', passed.error);
  assert.equal(passed.output.reusedSource, true);
  const launch = f.calls().filter((args) => args.includes('--entrypoint')).at(-1);
  assert.ok(launch.some((arg) => arg.endsWith(',target=/adapter,readonly')));
  fs.appendFileSync(adapter, '// updated\n');
  assert.match(f.evidence(run), /inputs are stale/);
  const refreshed = await f.go(run);
  assert.equal(refreshed.state, 'done', refreshed.error);
  assert.equal(refreshed.output.reusedSource, true);
});

test('verify leaves an interrupted Docker action for reconciliation without dispatching again', async (t) => {
  const f = setup(t);
  const run = f.create();
  f.mode('interrupted');
  const result = await f.go(run);
  if (!fs.existsSync(path.join(f.receipts(run), 'in-flight.json'))) {
    // Windows can report self-termination with an ordinary exit code. Simulate a process lost before receipt persistence.
    assert.equal(result.state, 'failed');
    writeJson(path.join(f.receipts(run), 'in-flight.json'), { command: { args: ['run'] } });
  }
  const before = f.calls();
  f.mode('pass');
  assert.match((await f.go(run)).error, /Reconciliation required/);
  assert.match(f.evidence(run), /requires reconciliation/);
  assert.deepEqual(f.calls(), before);
});

test('verify notices an edited result and says that the browser is unproven', async (t) => {
  const f = setup(t);
  const run = f.create();
  const done = await f.go(run);
  assert.equal(done.state, 'done', done.error);
  const dir = runDir(f.state, run.id);
  assert.match(renderReport(done, dir), /did not check that a browser made the screenshots/);
  assert.doesNotMatch(renderReport(done, dir), /State \*\*stale/);
  const file = path.join(f.receipts(run), 'result.json');
  const edited = readJson(file);
  edited.inputs.image = 'sha256:' + 'f'.repeat(64);
  writeJson(file, edited);
  assert.match(renderReport(done, dir), /State \*\*stale[\s\S]*result receipt is missing or stale/);
  assert.match(renderReport({ ...done, output: { ...done.output, resultHash: undefined } }, dir), /State \*\*stale/);
});

for (const rule of ['export-ignore', 'export-subst']) test(`verify refuses a full export changed by ${rule}`, async (t) => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.repo, 'module.mjs'), '// $Format:%H$\n');
  fs.writeFileSync(path.join(f.repo, '.gitattributes'), `module.mjs ${rule}\n`);
  f.git('add', '.');
  f.git('commit', '-qm', 'attributes');
  const result = await f.go(f.create({ candidate: f.git('rev-parse', 'HEAD') }));
  assert.equal(result.state, 'failed');
  assert.match(result.error, /Archived file missing or changed: module\.mjs/);
  assert.deepEqual(f.calls(), []);
});
