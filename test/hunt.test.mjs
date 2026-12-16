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
import { fileHash } from '../src/util.mjs';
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

const missingWitness = { ...real, witness: { kind: 'none', content: '' } };
const opinion = (verdict) => ({ verdict, reason: 'Model judgment', evidence: 'Read a.js' });

async function simulate(strategy, { control, lead, slices, answer, budget } = {}) {
  const w = workspace({}, control);
  const inputs = w.run.spec.inputs;
  if (!control) delete inputs.controlFile;
  if (slices) {
    inputs.slicesFile = path.join(w.dir, 'slices.json');
    fs.writeFileSync(inputs.slicesFile, JSON.stringify(slices));
  }
  Object.assign(inputs, { strategy, lead });
  const calls = [];
  const lane = (name) => ({
    available: async () => ({ ok: true }),
    async run(step) {
      calls.push({ ...step, lane: name });
      return { ok: true, json: answer?.(step, name) ?? (step.role === 'hunter' ? { findings: [missingWitness] } : opinion('rejected')) };
    },
  });
  const run = await execute({ state: w.state, run: w.run, workflow: hunt,
    lanes: { claude: lane('claude'), codex: lane('codex') }, profile: { hunt: { sliceFiles: 1 }, budget } });
  return { calls, run, report: () => findings(w), dir: runDir(w.state, run.id) };
}

test('independent and critique give both models the whole target and keep identical discoveries, including disputed claims', async () => {
  const independent = await simulate('independent');
  const critique = await simulate('critique');
  assert.equal(independent.run.state, 'done', independent.run.error);
  assert.equal(critique.run.state, 'done', critique.run.error);
  assert.deepEqual(critique.report().raw, independent.report().raw);
  assert.deepEqual(independent.report().slices, [{ name: 'whole', paths: ['.'] }]);
  assert.deepEqual(independent.report().raw.map(item => item.id), ['whole-claude-1', 'whole-codex-1']);
  assert.deepEqual(independent.calls.map(call => call.lane).sort(), ['claude', 'codex']);
  assert.equal(critique.calls.length, 4);
  assert.deepEqual(critique.calls.map(call => call.role), ['hunter', 'hunter', 'skeptic', 'skeptic']);
  assert.ok([...independent.calls, ...critique.calls.slice(0, 2)].every(call =>
    call.prompt === independent.calls[0].prompt && call.sandbox === 'read-only'));
  assert.equal(critique.report().rejected.length, 0);
  assert.ok(critique.report().surviving.every(item => item.hunter !== item.skeptic.lane));
  assert.equal(critique.report().surviving.length, 2);
  assert.ok(independent.report().classifications.every(item => item.assessment === 'unreviewed'));
  assert.ok(critique.report().classifications.every(item => item.assessment === 'disputed' && item.witness === 'missing' && !item.executed));
  assert.equal(critique.run.output.findingsHash, fileHash(critique.run.output.findings));
});

test('a second model can find a defect on the first model’s target without receiving its answer', async () => {
  const { calls, report, run } = await simulate('independent', {
    slices: [{ name: 'first', paths: ['a.js'] }, { name: 'second', paths: ['b.js'] }],
    answer: (step, name) => ({ findings: name === 'codex' && step.prompt.includes('a.js') ? [real] : [] }),
  });
  assert.equal(run.state, 'done', run.error);
  for (const file of ['a.js', 'b.js']) {
    assert.deepEqual(calls.filter(call => call.prompt.includes(file)).map(call => call.lane).sort(), ['claude', 'codex']);
  }
  assert.ok(calls.every(call => !call.prompt.includes(real.claim)));
  assert.deepEqual(report().surviving.map(item => item.id), ['first-codex-1']);
  assert.deepEqual(report().discovery.map(({ wanted, lane, reports }) => [wanted, lane, reports]), [
    ['claude', 'claude', 0], ['codex', 'codex', 1], ['claude', 'claude', 0], ['codex', 'codex', 0],
  ]);
});

test('single, repeat and minimal honor the lead and spend no agents on review', async () => {
  const single = await simulate('single', { lead: 'codex' });
  const repeat = await simulate('repeat', { lead: 'codex' });
  const minimal = await simulate('minimal', { lead: 'codex' });
  assert.equal(single.calls.length, 1);
  assert.equal(minimal.calls.length, 1);
  assert.equal(repeat.calls.length, 2);
  assert.ok([...single.calls, ...repeat.calls, ...minimal.calls].every(call => call.lane === 'codex' && call.role === 'hunter'));
  assert.ok(repeat.calls.every(call => call.prompt === single.calls[0].prompt));
  assert.ok(minimal.calls[0].prompt.length < single.calls[0].prompt.length);
  assert.deepEqual(repeat.report().raw.map(item => item.id), ['whole-codex-1', 'whole-codex-repeat-1']);
});

test('review pauses cannot hide, overwrite or silently approve the original discoveries', async () => {
  const { run, dir } = await simulate('critique', { budget: { maxAgents: 2 } });
  assert.equal(run.state, 'paused_budget', run.error);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'raw-findings.json'), 'utf8'));
  assert.deepEqual(saved.raw.map(item => item.answeredBy), ['claude', 'codex']);
  assert.equal(fs.existsSync(path.join(dir, 'findings.json')), false);
});

test('a filename or a wrong diagnosis never satisfies the pager smoke control', () => {
  const control = JSON.parse(fs.readFileSync(path.join(fixtures, '../../examples/hunt-smoke/control.json'), 'utf8'));
  const wrong = { ...real, file: 'pager.mjs', title: 'Mutation in pager.mjs', claim: 'Reading a page mutates the array.', mechanism: 'Removes entries.' };
  assert.deepEqual(judgeControl(control, [wrong]).missedDefects, ['D1']);
  assert.deepEqual(judgeControl({ defects: [{ id: 'D', match: 'pager.mjs' }] }, [wrong]).missedDefects, ['D']);
  assert.deepEqual(judgeControl(control, [real]).missedDefects, ['D1'], 'right keyword in wrong file');
  assert.deepEqual(judgeControl(control, [{ ...real, file: './pager.mjs' }]).matchedDefects, ['D1']);
});

test('text controls never present a witness as tested, even when reviewers agree on prose', async () => {
  const prose = { ...real, witness: { kind: 'failing-test', content: 'This is not a runnable test.' } };
  const { run, report } = await simulate('scripted', {
    control: { defects: [{ id: 'D', match: 'skips the last' }] },
    answer: (step) => step.role === 'hunter' ? { findings: [prose] } : opinion('confirmed'),
  });
  assert.equal(run.state, 'done', run.error);
  assert.equal(report().control.measure, 'diagnosis-text');
  assert.equal(report().control.witnesses, 'unverified');
  assert.ok(report().classifications.every(item => item.witness === 'proposed' && !item.executed));
});

test('unresolved or untested negative controls cannot pass, and an independent hunt spends no hidden review calls', async () => {
  const control = { defects: [], falseFindings: [planted] };
  for (const strategy of ['independent', 'critique', 'scripted']) {
    const { run, calls, report } = await simulate(strategy, {
      control, answer: (step) => step.role === 'hunter' ? { findings: [] } : opinion('unverifiable'),
    });
    assert.equal(run.state, 'failed');
    assert.match(run.error, /inconclusive/);
    assert.equal(report().control.status, 'inconclusive');
    assert.deepEqual(report().control.unresolvedFalseFindings, ['F1']);
    assert.ok(calls.filter(call => call.role === 'hunter').every(call => !call.prompt.includes(planted.claim)));
    assert.equal(calls.filter(call => call.role === 'skeptic').length, strategy === 'independent' ? 0 : 1);
  }
});

test('controls refuse empty patterns, ambiguous text, normalized duplicate IDs and malformed probes', async () => {
  for (const control of [
    { defects: [{ id: 'D', match: ' ' }] },
    { defects: [{ id: 'D', anyOf: [] }] },
    { defects: [{ id: 'D', match: 'x', anyOf: ['y'] }] },
    { defects: [{ id: 'D1', match: 'x' }, { id: 'd1', match: 'y' }] },
    { defects: [], falseFindings: [{ ...planted, severity: 'invalid' }] },
  ]) {
    const { calls, run } = await simulate('critique', { control });
    assert.equal(calls.length, 0);
    assert.equal(run.state, 'failed');
  }
  const ambiguous = judgeControl({ defects: [{ id: 'D1', match: 'off-by-one' }, { id: 'D2', match: 'last item' }] }, [real]);
  assert.equal(ambiguous.status, 'inconclusive');
  assert.deepEqual(ambiguous.ambiguousDefects, ['D1', 'D2']);
  const { run, calls } = await simulate('critique', { slices: [{ name: 'a.b', paths: ['a.js'] }, { name: 'A B', paths: ['b.js'] }] });
  assert.equal(run.state, 'failed');
  assert.equal(calls.length, 0);
});

const note = { kind: 'verification', text: 'Run a separate check', evidence: ['a.js'] };
const turn = (findings = []) => ({ findings, messages: [note, note], done: true });

test('simultaneous exchange and private control differ only in peer visibility', async () => {
  for (const strategy of ['reinvestigate', 'private-followup']) {
    const w = await simulate(strategy, { answer: (step, lane) => step.id.startsWith('hunt-exchange')
      ? turn([real]) : { findings: [{ ...real, title: lane + '-seed' }] } });
    assert.equal(w.run.state, 'done', w.run.error);
    assert.equal(w.calls.length, 4);
    for (const step of w.calls.slice(2)) {
      assert.ok(step.prompt.includes(step.lane + '-seed'));
      assert.equal(step.prompt.includes((step.lane === 'codex' ? 'claude' : 'codex') + '-seed'), strategy === 'reinvestigate');
      assert.ok(!step.prompt.includes(note.text));
    }
    assert.equal(w.report().raw.length, 4);
    assert.equal(w.report().communication.verification.length, 2);
    assert.ok(w.report().communication.verification.every(r => r.status === 'pending'));
  }
});

test('interrupted exchanges survive a budget pause, a failed call and resume without duplicate deliveries', async () => {
  const w = workspace();
  w.run.spec.inputs = { strategy: 'collaborate' };
  const calls = [];
  let interrupt = true;
  const lane = { available: async () => ({ ok: true }), async run(step) {
    calls.push(step);
    if (interrupt && step.id === 'hunt-exchange-1-codex') {
      interrupt = false;
      return { ok: false, error: 'offline' };
    }
    return { ok: true, json: step.id.startsWith('hunt-exchange') ? turn([real]) :
      { findings: [{ ...real, title: step.id + '-seed' }], messages: [], done: false } };
  } };
  const resume = maxAgents => execute({ state: w.state, run: w.run, workflow: hunt,
    lanes: { claude: lane, codex: lane }, profile: { budget: { maxAgents } } });
  assert.equal((await resume(3)).state, 'paused_budget');
  const history = () => JSON.parse(fs.readFileSync(path.join(runDir(w.state, w.run.id), 'communication.json'), 'utf8'));
  assert.equal(history().events.length, 3);
  assert.equal(history().state, 'in-progress');
  assert.equal((await resume(6)).state, 'failed');
  assert.equal(history().events.length, 3);
  assert.equal((await resume(6)).state, 'done', w.run.error);
  assert.equal(history().state, 'both-done');
  assert.equal(calls.length, 5);
  assert.ok(calls.slice(0,2).every(c => !c.prompt.includes('seed')));
  assert.equal(calls[3].prompt, calls[4].prompt);
  assert.equal(calls[4].prompt.split(note.text).length, 2);
  assert.equal(history().events.length, 4);
  assert.equal(findings(w).raw.length, 4);
  assert.equal(w.run.steps['hunt-exchange-1-codex'].attempts[0].status, 'failed');
});

test('round caps preserve disagreement and full-target exchanges refuse slices', async () => {
  const w = await simulate('collaborate', { answer: () => ({ ...turn(), done: false }) });
  assert.equal(w.run.state, 'done', w.run.error);
  assert.equal(w.report().communication.state, 'round-limit');
  assert.equal(w.report().communication.events.length, 8);
  assert.equal(w.report().communication.verification.length, 2);
  assert.equal((await simulate('collaborate', { slices: [] })).run.state, 'failed');
});
