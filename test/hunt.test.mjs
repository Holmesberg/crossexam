import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execute } from '../src/engine.mjs';
import { claudeLane } from '../src/lanes/claude.mjs';
import { codexLane } from '../src/lanes/codex.mjs';
import { createRun, loadRun, runDir } from '../src/store.mjs';
import hunt, { judgeControl, makeSlices } from '../src/workflows/hunt.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fake = (name) => ({ bin: process.execPath, binArgs: [path.join(fixtures, name)], passEnv: ['FAKE_FAIL', 'FAKE_CLAUDE_SIGNED_OUT', 'FAKE_CODEX_SIGNED_OUT', 'FAKE_LIMIT_CLAUDE', 'FAKE_LIMIT_CODEX', 'FAKE_HUNT', 'FAKE_SKEPTIC', 'FAKE_AUTH'] });
const profile = { lanes: { claude: fake('fake-claude.mjs'), codex: fake('fake-codex.mjs') }, hunt: { sliceFiles: 1 } };
const lanes = () => ({ claude: claudeLane(), codex: codexLane() });
const witness = { kind: 'failing-test', content: "import test from 'node:test'; test('x', () => { throw new Error('boom'); });" };
const real = { title: 'off-by-one in a.js', claim: 'The loop skips the last item.', file: 'a.js', lines: '3-5', mechanism: 'i < n - 1 stops early.', severity: 'important', witness };
const unproven = { ...real, title: 'vague in b.js', file: 'b.js', witness: { kind: 'failing-test', content: '' } };
const planted = { id: 'F1', title: 'PLANTED-FALSE cache bug', claim: 'The cache never expires.', file: 'c.js', lines: '1', mechanism: 'PLANTED-FALSE: no ttl is read.', severity: 'important', witness };
const rules = [{ when: 'a.js', findings: [real] }, { when: 'b.js', findings: [unproven] }];

function workspace(spec = {}, control = { defects: [{ id: 'D1', match: 'off-by-one' }], falseFindings: [planted] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-hunt-'));
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  for (const name of ['a.js', 'b.js', 'c.js']) fs.writeFileSync(path.join(target, name), `// ${name}\n`);
  const controlFile = path.join(dir, 'control.json');
  fs.writeFileSync(controlFile, JSON.stringify(control));
  const state = path.join(dir, 'state');
  const run = createRun(state, { workflow: 'hunt', spec: { cwd: target, inputs: { targets: [target], controlFile }, ...spec } });
  return { dir, target, state, run };
}

async function withEnv(env, body) {
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try { return await body(); } finally { for (const [key, value] of Object.entries(old)) value === undefined ? delete process.env[key] : (process.env[key] = value); }
}

const go = (w, run = w.run, extra = {}) => execute({ state: w.state, run, workflow: hunt, lanes: lanes(), profile: { ...profile, ...extra } });
const findings = (w) => JSON.parse(fs.readFileSync(path.join(runDir(w.state, w.run.id), 'findings.json'), 'utf8'));

test('slices are deterministic and bounded', () => {
  const { target } = workspace();
  assert.deepEqual(makeSlices([target], target, { sliceFiles: 2 }).map((slice) => slice.paths), [['a.js', 'b.js'], ['c.js']]);
  assert.deepEqual(makeSlices([target], target, { sliceFiles: 1 }).map((slice) => slice.name), ['s01', 's02', 's03']);
});

test('hunt alternates lanes, sends each witnessed finding to the other family, and passes its control', async () => {
  const w = workspace();
  const run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w));
  assert.equal(run.state, 'done', run.error);
  assert.deepEqual(['s01', 's02', 's03'].map((slice) => run.steps[`hunt-${slice}`].lane), ['claude', 'codex', 'claude']);
  const result = findings(w);
  assert.equal(result.control.status, 'passed');
  assert.deepEqual(result.surviving.map((finding) => finding.id), ['s01-1']);
  assert.equal(result.surviving[0].skeptic.lane, 'codex');
  assert.deepEqual(result.rejected.map((finding) => finding.id).sort(), ['F1', 's02-1']);
  assert.match(result.rejected.find((finding) => finding.id === 's02-1').reason, /no runnable witness/);
  assert.equal(run.steps['skeptic-f1'].lane, 'codex', 'the planted claim was sent to the other family from its notional hunter');
  assert.equal(run.steps['skeptic-s02-1'], undefined, 'a finding with no witness never reaches a skeptic');
  assert.equal(run.pools.claude.agentsStarted + run.pools.codex.agentsStarted, 3 + 2);
});

test('hunt fails when it misses a planted defect', async () => {
  const w = workspace();
  const run = await withEnv({ FAKE_HUNT: '[]' }, () => go(w));
  assert.equal(run.state, 'failed');
  assert.match(run.error, /missed planted defect\(s\) D1/);
  assert.equal(findings(w).control.status, 'failed');
});

test('hunt fails when a skeptic accepts a planted false finding', async () => {
  const w = workspace();
  const run = await withEnv({ FAKE_HUNT: JSON.stringify(rules), FAKE_SKEPTIC: 'accept-all' }, () => go(w));
  assert.equal(run.state, 'failed');
  assert.match(run.error, /accepted planted false finding\(s\) F1/);
  assert.deepEqual(findings(w).control.acceptedFalseFindings, ['F1']);
});

test('without a control the output says nothing checked the hunt', async () => {
  const w = workspace();
  delete w.run.spec.inputs.controlFile;
  const run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w));
  assert.equal(run.state, 'done', run.error);
  assert.equal(findings(w).control.status, 'not run');
});

test('judgeControl matches survivors by text and ignores planted ones', () => {
  const control = { defects: [{ id: 'D1', match: 'Off-By-One' }] };
  assert.equal(judgeControl(control, [{ ...real, planted: true }]).status, 'failed');
  assert.equal(judgeControl(control, [real]).status, 'passed');
});

for (const family of ['claude', 'codex']) {
  test(`the host lane answers for ${family} when its CLI is not signed in, and the run resumes`, async () => {
    const w = workspace({ laneOverrides: { [family]: 'host' } });
    let run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w));
    assert.equal(run.state, 'waiting_host');
    const waiting = Object.entries(run.steps).filter(([, step]) => step.status === 'waiting_host');
    assert.ok(waiting.length > 0 && waiting.every(([, step]) => step.wanted === family));
    for (const [id] of waiting) {
      const dir = path.join(runDir(w.state, run.id), 'steps', id);
      const prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');
      const answer = id.startsWith('hunt-') ? { findings: rules.filter((rule) => prompt.includes(rule.when)).flatMap((rule) => rule.findings) }
        : { verdict: prompt.includes('PLANTED-FALSE') ? 'rejected' : 'confirmed', reason: 'host answer', evidence: 'read the code' };
      fs.writeFileSync(path.join(dir, 'output.md'), JSON.stringify(answer));
      run = loadRun(w.state, run.id);
      run.steps[id].status = 'submitted';
      fs.writeFileSync(path.join(runDir(w.state, run.id), 'run.json'), JSON.stringify(run));
    }
    // Skeptics are created only after the hunters finish, so a second round may wait too.
    for (let round = 0; round < 4 && run.state !== 'done'; round += 1) {
      run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w, loadRun(w.state, run.id)));
      for (const [id, step] of Object.entries(run.steps).filter(([, item]) => item.status === 'waiting_host')) {
        const dir = path.join(runDir(w.state, run.id), 'steps', id);
        const prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');
        fs.writeFileSync(path.join(dir, 'output.md'), JSON.stringify({ verdict: prompt.includes('PLANTED-FALSE') ? 'rejected' : 'confirmed', reason: 'host', evidence: 'read' }));
        const fresh = loadRun(w.state, run.id);
        fresh.steps[id] = { ...step, status: 'submitted' };
        fs.writeFileSync(path.join(runDir(w.state, run.id), 'run.json'), JSON.stringify(fresh));
      }
    }
    assert.equal(run.state, 'done', run.error);
    assert.equal(findings(w).control.status, 'passed');
  });
}

test('the shipped smoke example passes its own control', async () => {
  const example = path.join(path.dirname(fixtures), '..', 'examples', 'hunt-smoke');
  const target = path.join(example, 'target');
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-smoke-')), 'state');
  const run = createRun(state, { workflow: 'hunt', spec: { cwd: target, inputs: { targets: [target], controlFile: path.join(example, 'control.json') } } });
  const found = [{ when: 'pager.mjs', findings: [{ ...real, title: 'page drops its last item', file: 'pager.mjs' }] }];
  const { total } = await import(pathToFileURL(path.join(target, 'total.mjs')));
  assert.equal(total([]), 0, 'the shipped false finding really is false');
  const done = await withEnv({ FAKE_HUNT: JSON.stringify(found) }, () => execute({ state, run, workflow: hunt, lanes: lanes(), profile }));
  // The fake skeptic confirms anything unmarked, so only the false finding may fail the control here.
  assert.match(done.error, /Hunt control failed: accepted planted false finding\(s\) F1\./);
});

test('a finding from a slice a host answered for Claude still goes to a Codex skeptic', async () => {
  const w = workspace({ laneOverrides: { claude: 'host' } }, { defects: [], falseFindings: [] });
  let run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w, w.run, { hunt: { sliceFiles: 1 } }));
  assert.equal(run.state, 'waiting_host');
  for (const [id, step] of Object.entries(run.steps).filter(([, item]) => item.status === 'waiting_host')) {
    fs.writeFileSync(path.join(runDir(w.state, run.id), 'steps', id, 'output.md'), JSON.stringify({ findings: id === 'hunt-s01' ? [real] : [] }));
    run.steps[id] = { ...step, status: 'submitted' };
  }
  run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w, run, { hunt: { sliceFiles: 1 } }));
  assert.equal(run.state, 'done', run.error);
  assert.equal(run.steps['hunt-s01'].lane, 'host');
  assert.equal(run.steps['skeptic-s01-1'].wanted, 'codex');
  assert.equal(run.steps['skeptic-s01-1'].lane, 'codex');
  assert.equal(findings(w).sameFamily, 0);
});

test('routing one command line to the other marks every finding as judged by the same family', async () => {
  const w = workspace({ laneOverrides: { claude: 'codex' } });
  const run = await withEnv({ FAKE_HUNT: JSON.stringify(rules) }, () => go(w));
  assert.equal(run.state, 'done', run.error);
  const all = [...findings(w).surviving, ...findings(w).rejected].filter((finding) => finding.skeptic);
  assert.ok(all.length && all.every((finding) => finding.sameFamily));
  assert.equal(run.output.sameFamily, all.length);
});
