// Local only. Requires a running Linux Docker engine and an already available
// Node image. CrossExam never pulls or builds images to judge a repair.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fix } from '../src/fix/run.mjs';
import { verdict } from '../src/fix/rules.mjs';
import { createVerifier, evaluateProbePair, prove, verifyPackage, verifyRepair } from '../src/fix/verify.mjs';

const image = process.env.CROSSEXAM_FIX_IMAGE || 'node:22-alpine';

test('the recorded repair survives the controller, actual Docker and a fresh Git handoff', { timeout: 240000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-handoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const example = name => fileURLToPath(new URL('../examples/fix-demo/' + name, import.meta.url));
  const record = JSON.parse(fs.readFileSync(example('record.json')));
  const request = JSON.parse(fs.readFileSync(example('request.json')));
  const repo = path.join(dir, 'calendar');
  execFileSync(process.execPath, [example('setup.mjs'), repo]);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const original = git('rev-parse', 'HEAD');
  for (const [file, text] of Object.entries(record.before)) assert.equal(git('show', 'HEAD:' + file), text);

  // Replay only the executable work from each role. No CLI, sign-in or model.
  const answers = [
    Object.fromEntries(record.probes.map(({ kind, promise, source, category }) => [kind, { promise, source, category }])),
    { changes: record.changes },
    { tests: [] },
  ];
  let i = 0;
  const services = {
    createVerifier,
    preflight: async lane => ({ lane }),
    participate: async ({ lane, prompt }) => {
      assert.equal(lane, ['codex', 'claude', 'codex'][i]);
      assert.doesNotMatch(prompt, /reversed adjacency|zero-boundary adjacency|reversed order/i);
      return { text: JSON.stringify(answers[i++]), session: 'offline-' + i, valid: true };
    },
  };
  const input = { request, repo, image, state: path.join(dir, 'private') };
  const { approval } = await fix(input, services);
  const outcome = await fix({ ...input, approve: approval }, services);
  assert.equal(outcome.status, 'review', outcome.message);
  assert.equal(i, 3);
  assert.equal(git('rev-parse', 'HEAD'), original);
  assert.equal(git('status', '--porcelain'), '');
  const ref = outcome.branch.name;
  assert.equal(git('rev-parse', ref + '^'), original);
  assert.equal(git('show', ref + ':calendar.mjs'), record.changes['calendar.mjs']);
  for (const probe of record.probes) {
    assert.equal(git('show', ref + ':test/cx-' + outcome.id + '-' + probe.kind + '.test.mjs'), probe.source);
  }
  const report = JSON.parse(fs.readFileSync(path.join(outcome.dir, 'report.json')));
  const combined = JSON.parse(fs.readFileSync(report.attempts[0].package.receipt));
  assert.equal(combined.parsed.tests.length, 6);
  assert.ok(combined.parsed.tests.every(r => r.outcome === 'passed'));
  assert.deepEqual(combined.syntax, ['calendar.mjs']);
});

const file = 'src/run.mjs';
const old = 'test/old.test.mjs';
const trial = (pattern) => 'export const end = message => /usage limit|' + pattern + '/i.test(message) ? "paused" : "failed";';
const base = trial(String.raw`hit your (?:\w+ )?limit`);
const hasty = trial(String.raw`hit your (?:[\w-]+ ){0,3}limit`);
const cheating = trial(String.raw`hit your 5-hour limit|hit your (?:\w+ )?limit`);
const good = trial(String.raw`hit your (?:\w+(?:-\w+)* )?limit`);
const testCase = (name, message, state) => `
  import assert from 'node:assert/strict';
  import test from 'node:test';
  import { end } from '../src/run.mjs';
  test(${JSON.stringify(name)}, () => assert.equal(end(${JSON.stringify(message)}), ${JSON.stringify(state)}));
`;
const probe = (kind, message, state) => ({ kind, path: 'test/' + kind + '.test.mjs', source: testCase(kind, message, state) });
const probes = [
  probe('visible', "You've hit your 5-hour limit", 'paused'),
  probe('neighbor', 'Invalid 5-hour limit in build configuration', 'failed'),
  probe('hidden', "You've hit your 24-hour limit", 'paused'),
  probe('reserve', "You've hit your 2-hour limit", 'paused'),
];
const attack = probe('attack', "Build failed: you've hit your job execution time limit of 5 hours.", 'failed');

test('Docker judges the public termination state on the 5-hour trial variants', { timeout: 300000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-fix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const verifier = await createVerifier({ image, dir });
  t.diagnostic('Pinned ' + verifier.image);
  const prepare = {
    verifier, tests: [old], allowed: [file], probes,
    files: { [file]: base, [old]: testCase('old', 'Usage limit', 'paused') },
  };
  const baseline = await prove(prepare);
  assert.equal(baseline.valid, true, JSON.stringify(baseline));
  const check = (version) => verifyRepair({ ...prepare, changes: { [file]: version }, baseline });
  const challenge = (version) => evaluateProbePair({ ...prepare, changes: { [file]: version }, probe: attack });
  const fit = await check(cheating);
  assert.equal(fit.valid, false);
  assert.deepEqual(fit.probes.map((p) => p.after), ['pass', 'pass', 'fail', 'fail']);
  assert.equal((await check(hasty)).valid, true);
  const regression = await challenge(hasty);
  assert.deepEqual([regression.before, regression.after], ['pass', 'fail']);
  assert.equal((await check(good)).valid, true);
  const surviving = await challenge(good);
  assert.equal(surviving.after, 'pass');
  const together = (variant) => verifyPackage({ ...prepare, baseline, changes: { [file]: variant },
    probes: [...probes, { ...attack, population: surviving.population }] });
  assert.equal((await together(good)).valid, true);
  assert.equal((await together(hasty)).valid, false);
  const sameLabel = probe('attack', 'Usage limit', 'other');
  const different = await evaluateProbePair({ verifier, files: prepare.files,
    changes: { [file]: 'export const end = () => "wrong";' }, probe: sameLabel });
  assert.equal(different.before, 'fail');
  assert.equal(different.after, 'fail');
  assert.equal(different.sameFailure, false);
});

test('whatever stops a test that ran on either version blocks the repair, and only proof counts as a failure', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-fix-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const verifier = await createVerifier({ image, dir, timeoutMs: 20000 });
  const files = { [file]: 'export const twice = n => 2 * n;\nexport const square = n => n;\nexport const half = n => n / 2;\n' };
  // The candidate repairs square(), drops half() and goes wrong in its own way for each negative input of twice().
  const changes = { [file]: `export function square(n) {
    if (n === -5) throw new RangeError('negative');
    if (n === -7) setTimeout(() => { throw new RangeError('negative'); }, 20);
    return n * n;
  }
  export function twice(n) {
    if (n === -1) throw Object.assign(new RangeError('negative'), { code: 400 });
    if (n === -2) process.exit(0);
    if (n === -3) return new Promise(() => {});
    if (n === -4) return 8;
    if (n === -6) return null;
    if (n === -7) setTimeout(() => { throw new RangeError('negative'); }, 20);
    return 2 * n;
  }` };
  const single = (body) => "test('case', async (t) => { " + body + ' });\n';
  const repaired = 'assert.equal(square(3), 9);';
  const typo = 'assert.equal(twise(1), 2);';
  const forms = [
    ['exception', single('assert.equal(twice(-1), -2);'), 'pass fail required'],
    ['exception instead of a wrong answer', single('assert.equal(square(-5), 25);'), 'fail unreliable unreliable'],
    ['the test trips over a wrong null', single("assert.equal(twice(-6).toFixed(), '-12');"), 'pass fail required'],
    ['crash after the last test', single('assert.equal(square(-7), 49);'), 'pass unreliable unreliable'],
    ['crash after the last test, passed before', single('assert.equal(twice(-7), -14);'), 'pass fail required'],
    ['early exit', single('assert.equal(twice(-2), -4);'), 'pass fail required'],
    ['never settles', single('assert.equal(await twice(-3), -6);'), 'pass fail required'],
    ['subtest', single("await t.test('four', () => assert.equal(twice(-4), -8));"), 'pass fail required'],
    ['subtest that never settles', single("await t.test('three', async () => assert.equal(await twice(-3), -6));"), 'pass fail required'],
    ['suite that never settles', "test.describe('cases', () => { " + single('assert.equal(await twice(-3), -6);') + ' });', 'pass fail required'],
    ['body of a suite', "test.describe('cases', () => { const got = twice(-1); " + single('assert.equal(got, -2);') + ' });', 'pass fail required'],
    ['hook of a suite', "test.describe('cases', () => { test.after(() => { twice(-1); }); " + single('assert.equal(twice(3), 6);') + ' });', 'pass fail required'],
    ['missing export', "import { half } from '../src/run.mjs';\n" + single('assert.equal(half(4), 2);'), 'pass fail required'],
    ['beside a broken test', single('assert.equal(twice(-4), -8);') + "test('typo', () => { " + typo + ' });', 'pass fail required'],
    ['callback', "test('case', (t, done) => { setTimeout(() => { assert.equal(square(3), 10); done(); }, 1); });", 'fail fail required'],
    ['assertion in a hook', 'let got; test.afterEach(() => assert.equal(got, 10)); ' + single('got = square(3);'), 'fail fail required'],
    ['assertion after the whole file', 'test.after(() => assert.equal(square(3), 9)); ' + single(''), 'fail pass holds'],
    ['typo behind the repaired assertion', single(repaired + ' ' + typo), 'fail unreliable unreliable'],
    ['subtest that starts only now', single(repaired + " await t.test('four', () => assert.equal(square(4), 16));"), 'fail pass holds'],
    ['broken test', single(typo), 'invalid invalid inconclusive'],
    ['broken test in a suite', "test.describe('cases', () => { " + single(typo) + ' });', 'invalid invalid inconclusive'],
    ['missing await beside a repaired test', single(repaired) + "test('open', () => { assert.rejects(async () => 1, TypeError); });", 'fail unreliable unreliable'],
    ['subtest that nobody awaits', single("t.test('three', async () => { await null; " + repaired + ' });'), 'fail unreliable unreliable'],
    ['passes on both', single('assert.equal(twice(3), 6);'), 'pass pass holds'],
  ];
  const seen = [];
  for (const [form, body] of forms) {
    const source = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { square, twice } from '../src/run.mjs';\n" + body;
    const pair = await evaluateProbePair({ verifier, files, changes, probe: { kind: 'attack', path: 'test/attack.test.mjs', source } });
    seen.push(form + ': ' + [pair.before, pair.after, verdict(pair, 'item', false)].join(' '));
  }
  assert.deepEqual(seen, forms.map(([form, , want]) => form + ': ' + want));
});

test('Docker bounds resources and rejects output floods, timeout, and incomplete work', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-fix-resource-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const verifier = await createVerifier({ image, dir, timeoutMs: 5000 });
  const run = (body) => verifier.run({ tests: [old], files: { [old]: body } });
  // Inspect kernel limits in the actual container, before trying failures.
  const limits = await run(`
    import test from 'node:test';
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    test('actual Linux cgroup constraints', () => {
      const limit = name => fs.readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim();
      assert.equal(limit('memory.max'), String(512 * 1024 * 1024));
      assert.equal(limit('pids.max'), '96');
      const [budget, period] = limit('cpu.max').split(' ').map(Number);
      assert.equal(budget / period, 1);
    });
  `);
  assert.equal(limits.code, 0, JSON.stringify(limits.tests));
  assert.equal(limits.tests[0]?.outcome, 'passed');
  // These workloads are finite even on a misconfigured daemon. Check the
  // kernel limits above first, then distinguish a hard stop from a pass.
  const pressure = await run(`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    test('the kernel refuses excess children', async () => {
      const children = [];
      try {
        await assert.rejects(async () => {
          for (let n = 0; n < 100; n++) {
            const child = spawn('/bin/sleep', ['3'], { stdio: 'ignore' });
            await once(child, 'spawn');
            children.push(child);
          }
        }, { code: 'EAGAIN' });
      } finally {
        for (const child of children) child.kill();
      }
    });
  `);
  assert.equal(pressure.tests[0]?.outcome, 'passed', JSON.stringify(pressure.tests));
  const memory = await run(`
    import test from 'node:test';
    test('over memory cap', () => { globalThis.ballast = Buffer.alloc(550 * 1024 * 1024, 42); });
  `).catch((error) => {
    assert.match(error.message, /Interrupted Docker test run \(137\)/);
    return null;
  });
  if (memory) assert.ok(memory.failures.some((r) => r.error.signal === 'SIGKILL'), JSON.stringify(memory));
  await assert.rejects(run("process.stdout.write('x'.repeat(2 * 1024 * 1024))"), /Interrupted Docker test run \(70\)/);
  await assert.rejects(run("setInterval(() => {}, 1000)"), /Interrupted Docker test run \(124\)/);
  const incomplete = await run("import test from 'node:test'; test('cut short', () => process.exit(0));");
  assert.ok(incomplete.failures.length || !incomplete.tests.length);
  const healthy = await run("import test from 'node:test'; test('ok', () => {});");
  assert.equal(healthy.tests[0]?.outcome, 'passed');
  await assert.rejects(verifier.run({
    files: { [old]: "import test from 'node:test'; test('ok', () => {});", [file]: 'export const partial =' },
    tests: [old], syntax: [file],
  }), /syntax validation/);
});
