// Local only. Requires a running Linux Docker engine and an already available
// Node image. CrossExam never pulls or builds images to judge a repair.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createVerifier, evaluateProbePair, prove, verifyPackage, verifyRepair } from '../src/fix/verify.mjs';

const image = process.env.CROSSEXAM_FIX_IMAGE || 'node:22-alpine';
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
