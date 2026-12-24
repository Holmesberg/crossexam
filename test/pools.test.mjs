import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { claudeLane } from '../src/lanes/claude.mjs';
import { codexLane } from '../src/lanes/codex.mjs';
import { createRun, loadRun } from '../src/store.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fake = (name) => ({ bin: process.execPath, binArgs: [path.join(fixtures, name)], passEnv: ['FAKE_FAIL', 'FAKE_CLAUDE_SIGNED_OUT', 'FAKE_CODEX_SIGNED_OUT', 'FAKE_LIMIT_CLAUDE', 'FAKE_LIMIT_CODEX', 'FAKE_HUNT', 'FAKE_SKEPTIC', 'FAKE_AUTH'] });
const profile = (extra = {}) => ({ lanes: { claude: fake('fake-claude.mjs'), codex: fake('fake-codex.mjs') }, ...extra });
const lanes = () => ({ claude: claudeLane(), codex: codexLane() });

function withEnv(env, body) {
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const restore = () => { for (const [key, value] of Object.entries(old)) value === undefined ? delete process.env[key] : (process.env[key] = value); };
  return Promise.resolve(body()).finally(restore);
}

// Two steps on the same lane, then one on the other.
const twoThenOne = {
  name: 'pools-test',
  async run(ctx) {
    const ask = (id, lane) => ctx.agent({ id, lane, role: 'drafter', prompt: `say ${id}`, cwd: process.cwd() });
    const first = await ctx.parallel([() => ask('a-one', 'claude'), () => ask('a-two', 'claude'), () => ask('b-one', 'codex')]);
    return { lanes: first.map((item) => item.lane) };
  },
};

function start(spec = {}) {
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-pools-')), 'state');
  return { state, run: createRun(state, { workflow: 'pools-test', spec: { cwd: process.cwd(), ...spec } }) };
}

const launches = (state, run, id) => loadRun(state, run.id).steps[id];

for (const [family, message] of [
  ['claude', 'Claude AI usage limit reached|1796000000'],
  ['claude', "You've hit your limit · resets 3am (UTC)"],
  ['claude', "You've hit your 5-hour limit · resets 3:45pm"],
  ['claude', "You've hit your 24-hour limit · resets 9am (UTC)"],
  ['codex', "You've hit your usage limit. Try again at 9:14 PM."],
]) {
  test(`a ${family} usage limit (${message.slice(0, 24)}) pauses the active step, spares the queued one, and resume reuses finished work`, async () => {
    const { state, run } = start();
    const workflow = { name: 'pools-test', async run(ctx) {
      const ask = (id, lane) => ctx.agent({ id, lane, role: 'drafter', prompt: `say ${id}`, cwd: process.cwd() });
      return ctx.parallel([() => ask('other', family === 'claude' ? 'codex' : 'claude'), () => ask('active', family), () => ask('queued', family)]);
    } };
    const paused = await withEnv({ [`FAKE_LIMIT_${family.toUpperCase()}`]: message }, () =>
      execute({ state, run, workflow, lanes: lanes(), profile: profile() }));
    assert.equal(paused.state, 'paused_limit');
    assert.equal(paused.pause.pool, family);
    const ran = ['active', 'queued'].filter((id) => paused.steps[id]);
    assert.equal(ran.length, 1, 'the queued step never launched');
    assert.equal(paused.steps[ran[0]].status, 'failed');
    assert.equal(paused.steps[ran[0]].limited, true);
    assert.equal(paused.pools[family].agentsStarted, 1);
    assert.ok(paused.pools[family].limit.message);
    assert.match(fs.readFileSync(path.join(state, 'runs', run.id, 'report.md'), 'utf8'), /Usage limit/);

    const resumed = await execute({ state, run: loadRun(state, run.id), workflow, lanes: lanes(), profile: profile() });
    assert.equal(resumed.state, 'done', resumed.error);
    assert.equal(resumed.steps.other.attempts, undefined);
    assert.equal(resumed.steps[ran[0]].attempts.length, 1);
    assert.equal(resumed.pools[family].limit, undefined);
  });
}

test('a pool refuses to dispatch past its agent limit, host steps included, before any launch', async () => {
  const { state, run } = start({ laneOverrides: { claude: 'host' } });
  const workflow = { name: 'pools-test', async run(ctx) {
    await ctx.agent({ id: 'one', lane: 'claude', role: 'drafter', prompt: 'p1' });
    await ctx.agent({ id: 'two', lane: 'claude', role: 'drafter', prompt: 'p2' });
  } };
  const budget = { pools: { claude: { maxAgents: 1 } } };
  const withBudget = { ...run, spec: { ...run.spec, budget } };
  let result = await execute({ state, run: withBudget, workflow, lanes: lanes(), profile: profile() });
  assert.equal(result.state, 'waiting_host');
  assert.equal(result.pools.claude.agentsStarted, 1);
  fs.writeFileSync(path.join(state, 'out.md'), 'answer');
  const stepFile = path.join(state, 'runs', run.id, 'steps', 'one', 'output.md');
  fs.copyFileSync(path.join(state, 'out.md'), stepFile);
  result.steps.one = { ...result.steps.one, status: 'submitted', usage: { total: 1234 }, durationMs: 60000 };
  fs.writeFileSync(path.join(state, 'runs', run.id, 'run.json'), JSON.stringify(result));
  result = await execute({ state, run: loadRun(state, run.id), workflow, lanes: lanes(), profile: profile() });
  assert.equal(result.state, 'paused_budget');
  assert.match(result.pause.reason, /pool claude agent limit 1/);
  assert.equal(result.steps.two, undefined, 'the second host request was never written');
  assert.equal(result.pools.claude.tokens.host, 1234);
});

const one = { run: ctx => ctx.agent({ id: 'step', lane: 'claude', role: 'reader', prompt: 'check' }) };

test('timeouts and invalid configuration mentioning limits remain ordinary failed runs', async () => {
  for (const message of [
    'Invalid configuration: cannot parse the 5-hour limit in build.yml',
    "Build failed: you've hit your 5-hour execution time limit for this job.",
    "Build failed: you've hit your 5-hour limit on execution time for this job.",
    "Build timed out: you've hit your per-job limit of 5 hours of execution time.",
    "Build failed: you've hit your wall-clock limit of 5 hours for this job.",
  ]) {
    const run = await withEnv({ FAKE_LIMIT_CLAUDE: message }, () =>
      execute({ ...start(), workflow: one, lanes: lanes(), profile: profile() }));
    assert.equal(run.state, 'failed', message);
    assert.ok(run.steps.step.error.includes(message), message);
    assert.equal(run.pools.claude.limit, undefined);
  }
});

test('a failed Claude terminal result carrying an API status takes precedence over prose', async () => {
  for (const [status, message, state] of [
    [429, 'capacity exhausted', 'paused_limit'],
    [400, "Invalid argument: You've hit your 5-hour limit", 'failed'],
  ]) {
    const terminal = { type: 'result', is_error: true, subtype: 'success', api_error_status: status, result: message };
    const config = { bin: process.execPath, binArgs: ['-e', `process.stdin.resume(); console.log(JSON.stringify(process.argv[1] === 'auth' ?
      {loggedIn:true, authMethod:'claude.ai'} : ${JSON.stringify(terminal)}))`, '--'] };
    const run = await execute({ ...start(), workflow: one, lanes: lanes(), profile: { lanes: { claude: config } } });
    assert.equal(run.state, state, run.error);
    assert.equal(Boolean(run.steps.step.limited), status === 429);
  }
});

test('remaining run time limits the lane timeout and exhaustion pauses the run', async () => {
  let given;
  const lane = {
    async available() { return { ok: true }; },
    async run({ timeoutMs }) { given = timeoutMs; return { ok: false, error: 'timeout', meta: { timedOut: true } }; },
  };
  const result = await execute({ ...start({ budget: { agentMinutes: 5, totalMinutes: 1 } }), workflow: one, lanes: { claude: lane } });
  assert.equal(result.state, 'paused_budget');
  assert.ok(given > 0 && given <= 60000);
  assert.equal(result.steps.step.status, 'failed');
});

test('only one agent per pool is active at a time, and a pool time reservation blocks a step that cannot finish', async () => {
  const { state, run } = start({ budget: { agentMinutes: 10, pools: { claude: { maxMinutes: 15 } } } });
  let active = 0;
  let overlap = 0;
  const slow = { claude: { async available() { return { ok: true }; }, async run({ stepDir }) {
    active += 1; overlap = Math.max(overlap, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    fs.mkdirSync(stepDir, { recursive: true });
    return { ok: true, text: 'x', usage: { input: 3, output: 2 }, meta: { durationMs: 600000 } };
  } } };
  const workflow = { name: 'pools-test', async run(ctx) {
    await ctx.parallel(['a', 'b'].map((id) => () => ctx.agent({ id, lane: 'claude', role: 'drafter', prompt: id, cwd: process.cwd() })));
  } };
  const result = await execute({ state, run, workflow, lanes: slow, profile: {} });
  assert.equal(overlap, 1);
  assert.equal(result.state, 'paused_budget');
  assert.match(result.pause.reason, /time limit 15 minutes/);
  assert.equal(result.pools.claude.tokens.input, 3);
});
