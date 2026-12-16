import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { gateHashes } from '../src/gates.mjs';
import { createRun, runDir } from '../src/store.mjs';
import plan from '../src/workflows/plan.mjs';
import task from '../src/workflows/task.mjs';

const original = 'Keep the output named draft-claude.txt.\r\nPreserve الرصيد.\n';
const response = id => `**${id}** — الرصيد\n\n` + '    leading spaces  \n';

function setup(t, inputs, workflow = task, { complete = false } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-task-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const state = path.join(cwd, 'state');
  const brief = path.join(cwd, 'brief.md');
  fs.writeFileSync(brief, original);
  const run = createRun(state, { workflow: workflow.name, spec: { cwd, inputs: { brief, ...inputs } } });
  const dir = runDir(state, run.id);
  const calls = [];
  const fake = lane => ({
    async available() { return { ok: true }; },
    async run(step) {
      calls.push({ ...step, lane });
      if (step.role === 'critic') return { ok: true, json: { verdict: 'sound', findings: [] } };
      if (step.role === 'loss-checker') return {
        ok: true, json: { complete, losses: complete ? [] : [
          { kind: 'dropped', item: 'filename', source: 'original brief', why: 'absent from both drafts' },
        ] },
      };
      return { ok: true, text: response(step.id), usage: { input: 5, output: 2 } };
    },
  });
  const lanes = { claude: fake('claude'), codex: fake('codex') };
  const go = profile => execute({ run, state, workflow, lanes, profile });
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  function approve() {
    const gate = run.gates[workflow.name];
    Object.assign(gate, { status: 'approved', fileHashes: gateHashes(dir, gate.files) });
  }
  return { brief, run, dir, go, calls, read, approve };
}

test('the default task spends one call and keeps a free-form answer behind an approval gate', async t => {
  const w = setup(t, {});
  assert.equal((await w.go()).state, 'awaiting_approval');
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].schema, undefined);
  assert.equal(w.calls[0].sandbox, 'read-only');
  assert.deepEqual(JSON.parse(w.read('task.json')), {
    strategy: 'single', lead: 'claude', reviews: [],
    answers: [{ id: 'answer-1', wanted: 'claude', lane: 'claude', text: response('answer-1') }],
  });
  assert.deepEqual(w.run.gates.task.files, ['task.md', 'task.json']);
  w.approve();
  assert.equal((await w.go()).state, 'done');
  assert.equal(w.calls.length, 1);
  fs.appendFileSync(path.join(w.dir, 'task.json'), '\n');
  assert.equal((await w.go()).state, 'awaiting_approval');
});

test('minimal keeps the verbatim brief, permissions, user constraints and source references', async t => {
  const w = setup(t, { strategy: 'minimal', lead: 'codex', sources: ['source.md'] });
  await w.go({ constraints: ['Use cents.'], context: ['README.md'] });
  const [step] = w.calls;
  assert.equal(w.calls.length, 1);
  assert.equal(step.lane, 'codex');
  assert.ok(step.prompt.endsWith(original));
  assert.match(step.prompt, /read-only/);
  assert.match(step.prompt, /Use cents\.\nReference files\n- README.md\n- source.md/);
  assert.doesNotMatch(step.prompt, /Check factual claims|sections|another agent|schema/);
});

test('repeat, independent and critique differ only in routing and extra reviews', async t => {
  const baseline = setup(t, { lead: 'codex' });
  await baseline.go();
  for (const strategy of ['repeat', 'independent', 'critique']) {
    const w = setup(t, { strategy, lead: 'codex' });
    assert.equal((await w.go()).state, 'awaiting_approval');
    const { answers, reviews } = JSON.parse(w.read('task.json'));
    assert.deepEqual(answers.map(a => a.lane), ['codex', strategy === 'repeat' ? 'codex' : 'claude']);
    assert.deepEqual(answers.map(a => a.id), ['answer-1', 'answer-2']);
    assert.equal(reviews.length, strategy === 'critique' ? 2 : 0);
    assert.equal(w.calls.length, answers.length + reviews.length);
    for (const call of w.calls) {
      assert.equal(call.sandbox, 'read-only');
      assert.equal(call.schema, undefined);
      if (call.role === 'answer') assert.equal(call.prompt, baseline.calls[0].prompt);
    }
    for (const review of reviews) {
      const call = w.calls.find(c => c.id === review.id);
      const answer = answers.find(a => a.id === review.answerId);
      assert.ok(w.calls.indexOf(call) >= 2);
      assert.notEqual(call.lane, answer.lane);
      assert.ok(call.prompt.includes(original));
      assert.ok(call.prompt.endsWith(answer.text));
      assert.ok(!call.prompt.includes(answers.find(a => a !== answer).text));
      assert.equal(review.text, response(review.id));
    }
  }
});

test('a paused critique keeps both independent answers and spends only the two reviews on resume', async t => {
  const w = setup(t, { strategy: 'critique' });
  assert.equal((await w.go({ budget: { maxAgents: 2 } })).state, 'paused_budget');
  for (const id of ['answer-1', 'answer-2']) assert.equal(w.read(`steps/${id}/output.md`), response(id));
  assert.equal((await w.go()).state, 'awaiting_approval');
  assert.equal(w.calls.length, 4);
  assert.equal(w.run.pools.claude.tokens.input + w.run.pools.codex.tokens.input, 20);
});

test('rerouting two independent answers to one lane is disclosed', async t => {
  const w = setup(t, { strategy: 'independent' });
  w.run.spec.laneOverrides = { codex: 'claude' };
  await w.go();
  assert.match(w.read('task.md'), /same lane/);
  const [, second] = JSON.parse(w.read('task.json')).answers;
  assert.equal(second.wanted, 'codex');
  assert.equal(second.lane, 'claude');
});

test('bad task inputs spend no calls', async t => {
  for (const inputs of [{ strategy: 'unknown' }, { lead: 'unknown' }, { brief: null }, {}]) {
    const w = setup(t, inputs);
    if (!Object.keys(inputs).length) fs.writeFileSync(w.brief, '  \n');
    assert.equal((await w.go()).state, 'failed');
    assert.equal(w.calls.length, 0);
  }
  const w = setup(t, { strategy: 'minimal' });
  assert.equal((await w.go({ constraints: 'Do not round.' })).state, 'failed');
  assert.match(w.run.error, /constraints must be an array of strings/);
  assert.equal(w.calls.length, 0);
});

test('a host can run a minimal task through the CLI and approve the unedited response', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-host-task-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/crossexam.mjs', import.meta.url));
  const run = (expected, ...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
    assert.equal(status, expected, stdout + stderr);
  };
  fs.writeFileSync(path.join(cwd, 'brief.md'), original);
  fs.writeFileSync(path.join(cwd, 'reply.md'), response('answer-1'));
  run(4, 'run', 'task', '--brief', 'brief.md', '--strategy', 'minimal', '--lead', 'codex', '--lane', 'codex=host');
  run(0, 'submit', 'last', 'answer-1', 'reply.md', '--tokens', '40');
  run(3, 'resume', 'last');
  const runs = path.join(cwd, '.crossexam', 'runs');
  const dir = path.join(runs, fs.readdirSync(runs)[0]);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8'));
  assert.equal(data.strategy, 'minimal');
  assert.deepEqual(data.answers, [{ id: 'answer-1', wanted: 'codex', lane: 'host', text: response('answer-1') }]);
  assert.match(fs.readFileSync(path.join(dir, 'task.md'), 'utf8'), /Host submissions/);
  run(0, 'approve', 'last', '--note', 'Reviewed the answer.');
  run(0, 'resume', 'last');
});

test('the plan checker and reviser receive the exact brief, even when both drafts missed a requirement', async t => {
  const w = setup(t, {}, plan);
  assert.equal((await w.go()).state, 'awaiting_approval');
  assert.equal(w.calls.length, 7);
  for (const step of w.calls) assert.ok(step.prompt.includes(original), step.id);
  for (const file of ['loss-check.md', 'synthesis.md']) assert.match(w.read(file), /revision has not been checked again/);
  assert.ok(w.read('loss-check.md').includes(original));

  // All fake answers stay identical. A changed requirement must still invalidate approval.
  w.approve();
  fs.appendFileSync(w.brief, 'Do not round.');
  assert.equal((await w.go({ budget: { maxAgents: 14 } })).state, 'awaiting_approval');
  assert.equal(w.calls.length, 14);
  assert.match(w.read('loss-check.md'), /Do not round/);
});

test('an optional final check assesses the revision without seeing the initial verdict or triggering a loop', async t => {
  const w = setup(t, { recheckRevision: true }, plan);
  assert.equal((await w.go({ budget: { maxAgents: 7 } })).state, 'paused_budget');
  assert.equal(w.run.pause.step, 'revision-check');
  assert.equal((await w.go()).state, 'awaiting_approval');
  assert.equal(w.calls.length, 8);
  const last = w.calls.at(-1);
  assert.equal(last.id, 'revision-check');
  assert.equal(last.lane, 'codex');
  assert.ok(last.prompt.includes(original));
  assert.ok(last.prompt.includes(response('revision')));
  assert.ok(!last.prompt.includes(response('synthesis')));
  assert.doesNotMatch(last.prompt, /absent from both drafts/);
  assert.match(w.read('synthesis.md'), /judged the revision incomplete/);
  assert.match(w.read('loss-check.md'), /Revision check by Codex[\s\S]*No further revision[\s\S]*Initial synthesis check by Codex/);
  w.approve();
  assert.equal((await w.go()).state, 'done');
  assert.equal(w.calls.length, 8);
});

test('requesting a revision check adds no calls when the first check found no losses', async t => {
  const w = setup(t, { recheckRevision: true }, plan, { complete: true });
  assert.equal((await w.go()).state, 'awaiting_approval');
  assert.equal(w.calls.length, 6);
  assert.equal(w.run.steps['revision-check'], undefined);
  assert.match(w.read('synthesis.md'), /covers the initial synthesis/);
});
