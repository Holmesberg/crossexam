import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execute } from '../src/engine.mjs';
import { gateHashes } from '../src/gates.mjs';
import { renderReport } from '../src/report.mjs';
import { acquire, createRun, runDir } from '../src/store.mjs';
import { scrubEnv } from '../src/util.mjs';
import plan, { renderLoss } from '../src/workflows/plan.mjs';

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-'));
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, '# Brief\n\nFinish the work.\n');
  return { state: path.join(dir, 'state'), brief, dir };
}

function fakeLanes({ available = { claude: true, codex: true }, failOnce = new Set(), lossy = true, logs = {} } = {}) {
  const calls = [];
  const make = (name) => ({
    ...(name === 'codex' && { logsCommands: true }),
    async available() {
      return available[name] ? { ok: true, detail: 'fake' } : { ok: false, detail: 'fake: not signed in' };
    },
    async run({ id, role, stepDir }) {
      calls.push(id);
      fs.mkdirSync(stepDir, { recursive: true });
      fs.writeFileSync(path.join(stepDir, 'stdout.txt'), logs[id] ? logs[id]({ stepDir }) : `${name} ran ${id}`);
      if (failOnce.has(id)) {
        failOnce.delete(id);
        fs.writeFileSync(path.join(stepDir, 'stderr.txt'), 'fake failure');
        return { ok: false, error: 'fake failure', usage: { input: 7, output: 1 }, meta: { durationMs: 1 } };
      }
      const usage = { input: 10, output: 5 };
      if (role === 'critic') {
        const json = { verdict: 'sound-with-fixes', findings: [] };
        return { ok: true, json, text: JSON.stringify(json), usage };
      }
      if (role === 'loss-checker') {
        const json = lossy
          ? { complete: false, losses: [{ kind: 'dropped', item: 'a risk', source: 'Codex draft', why: 'it matters' }] }
          : { complete: true, losses: [] };
        return { ok: true, json, text: JSON.stringify(json), usage };
      }
      return { ok: true, text: `${name} ${role} for ${id}`, usage };
    },
  });
  return { lanes: { claude: make('claude'), codex: make('codex') }, calls };
}

const start = (state, brief, spec = {}) => createRun(state, { workflow: 'plan', spec: { cwd: process.cwd(), inputs: { brief, sources: [] }, ...spec } });

test('plan runs both drafts, both critiques, a synthesis, a loss check and a revision, then waits at the gate', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes();
  const run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  assert.deepEqual([...calls].sort(), ['critique-by-claude', 'critique-by-codex', 'draft-claude', 'draft-codex', 'loss-check', 'revision', 'synthesis'].sort());
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'synthesis.md'), 'utf8'), /^claude reviser for revision\n\n---\n\nDraft A was/);
  for (const step of ['synthesis', 'loss-check', 'revision']) {
    const prompt = fs.readFileSync(path.join(runDir(state, run.id), 'steps', step, 'prompt.md'), 'utf8');
    assert.match(prompt, /# Draft A\n/);
    assert.match(prompt, /# Draft B\n/);
    assert.match(prompt, /# Critique of Draft A, by the author of Draft B\n/);
    assert.doesNotMatch(prompt, /Draft by|critique of Claude|critique of Codex/i);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(runDir(state, run.id), 'steps', 'critique-by-claude', 'prompt.md'), 'utf8'), /drafted by (Claude|Codex)/);
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'loss-check.md'), 'utf8'), /a risk/);
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'report.md'), 'utf8'), /awaiting_approval/);
});

test('without approval nothing reruns, and after approval the run finishes from cache', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ lossy: false });
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(calls.length, 6);
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(calls.length, 6);
  run.gates.plan = { ...run.gates.plan, status: 'approved', note: 'go', fileHashes: gateHashes(runDir(state, run.id), run.gates.plan.files) };
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'done');
  assert.equal(calls.length, 6);
});

test('a changed brief invalidates the steps that read it', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ lossy: false });
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  fs.writeFileSync(brief, '# Brief\n\nFinish different work.\n');
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(calls.filter((id) => id === 'draft-claude').length, 2);
  assert.equal(run.state, 'awaiting_approval');
});

test('an unavailable lane with a host fallback waits for submitted answers and then continues', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ available: { claude: false, codex: true }, lossy: false });
  const profile = { lanes: { claude: { fallback: 'host' } } };
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes, profile });
  assert.equal(run.state, 'waiting_host');
  assert.deepEqual(run.pause.steps, ['draft-claude']);
  assert.deepEqual(calls, ['draft-codex']);
  let rounds = 0;
  while (run.state === 'waiting_host' && rounds < 10) {
    rounds += 1;
    for (const [id, step] of Object.entries(run.steps)) {
      if (step.status !== 'waiting_host') continue;
      const answer = step.role === 'critic' ? '```json\n{"verdict":"sound","findings":[]}\n```' : `host answer for ${id}`;
      fs.writeFileSync(path.join(runDir(state, run.id), 'steps', id, 'output.md'), answer);
      run.steps[id] = { ...step, status: 'submitted' };
    }
    run = await execute({ state, run, workflow: plan, lanes, profile });
  }
  assert.equal(run.state, 'awaiting_approval');
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'synthesis.md'), 'utf8'), /^host answer for synthesis\n/);
  assert.equal(run.steps['draft-claude'].lane, 'host');
  assert.ok(!calls.includes('draft-claude'));
});

test('a submitted host answer is used even when its lane has since signed in', async () => {
  const { state, brief } = workspace();
  const signedOut = fakeLanes({ available: { claude: false, codex: true }, lossy: false });
  const profile = { lanes: { claude: { fallback: 'host' } } };
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes: signedOut.lanes, profile });
  assert.deepEqual(run.pause.steps, ['draft-claude']);
  fs.writeFileSync(path.join(runDir(state, run.id), 'steps', 'draft-claude', 'output.md'), 'host draft');
  run.steps['draft-claude'] = { ...run.steps['draft-claude'], status: 'submitted' };
  const signedIn = fakeLanes({ lossy: false });
  run = await execute({ state, run, workflow: plan, lanes: signedIn.lanes, profile });
  assert.equal(run.steps['draft-claude'].lane, 'host');
  assert.ok(!signedIn.calls.includes('draft-claude'));
  assert.ok(signedIn.calls.includes('critique-by-claude'));
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'steps', 'critique-by-codex', 'prompt.md'), 'utf8'), /host draft/);
});

test('a host answer that should be JSON but is not fails the step', async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({ available: { claude: false, codex: true } });
  const profile = { lanes: { claude: { fallback: 'host' } } };
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes, profile });
  fs.writeFileSync(path.join(runDir(state, run.id), 'steps', 'draft-claude', 'output.md'), 'draft');
  run.steps['draft-claude'] = { ...run.steps['draft-claude'], status: 'submitted' };
  run = await execute({ state, run, workflow: plan, lanes, profile });
  assert.equal(run.state, 'waiting_host');
  fs.writeFileSync(path.join(runDir(state, run.id), 'steps', 'critique-by-claude', 'output.md'), 'looks fine to me');
  run.steps['critique-by-claude'] = { ...run.steps['critique-by-claude'], status: 'submitted' };
  run = await execute({ state, run, workflow: plan, lanes, profile });
  assert.equal(run.state, 'failed');
  assert.match(run.error, /not JSON/);
});

test('an unavailable lane without a fallback fails clearly', async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({ available: { claude: false, codex: true } });
  const run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(run.state, 'failed');
  assert.match(run.error, /claude is unavailable: fake: not signed in/);
});

test('the agent budget pauses the run, and a larger budget resumes it without repeating work', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ lossy: false });
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes, profile: { budget: { maxAgents: 3 } } });
  assert.equal(run.state, 'paused_budget');
  assert.equal(calls.length, 3);
  run = await execute({ state, run, workflow: plan, lanes, profile: { budget: { maxAgents: 10 } } });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(calls.length, 6);
});

test('a failed step fails the run, and resuming retries only that step', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ failOnce: new Set(['draft-codex']), lossy: false });
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(run.state, 'failed');
  assert.equal(run.steps['draft-claude'].status, 'done');
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(calls.filter((id) => id === 'draft-claude').length, 1);
  assert.equal(calls.filter((id) => id === 'draft-codex').length, 2);
  assert.equal(run.steps['draft-codex'].attempt, 2);
  assert.equal(run.steps['draft-codex'].attempts[0].status, 'failed');
  assert.equal(fs.readFileSync(path.join(runDir(state, run.id), 'steps', 'draft-codex', 'attempts', '1', 'stderr.txt'), 'utf8'), 'fake failure');
  const report = renderReport(run);
  assert.match(report, /Tokens reported: 67 in, 0 of them cached, and 31 out\./);
  assert.match(report, /- draft-codex, attempt 1: failed, .*fake failure/);
});

test('at a gate, a step whose inputs changed reruns alone, and its earlier attempt is kept', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes();
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  run.steps.revision.hash = 'from an older prompt';
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1), 'revision');
  assert.equal(run.steps.revision.attempts.length, 1);
  assert.ok(fs.existsSync(path.join(runDir(state, run.id), 'steps', 'revision', 'attempts', '1', 'output.md')));
});

test("blind steps are checked against their command logs for the run's files", async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({
    logs: {
      synthesis: () => 'read the repository',
      revision: ({ stepDir }) => `Get-Content ${path.join(path.dirname(stepDir), 'draft-claude', 'output.md')}`,
    },
  });
  const run = await execute({ state, run: start(state, brief, { synthesizer: 'codex' }), workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(run.steps.synthesis.blindness.checked, true);
  assert.deepEqual(run.steps.synthesis.blindness.opened, []);
  assert.equal(run.steps.revision.blindness.opened.length, 1);
  assert.equal(run.steps['loss-check'].blindness.checked, false);
  const footer = fs.readFileSync(path.join(runDir(state, run.id), 'synthesis.md'), 'utf8');
  assert.match(footer, /- synthesis \(Codex\): its prompt itself names draft-claude, draft-codex, which can show who wrote what; its log shows no look at the run's files\./);
  assert.match(
    footer,
    /- loss-check \(Claude\): its prompt itself names draft-claude, draft-codex, which can show who wrote what; its reads weren't checked: the claude lane doesn't log the agent's commands\./,
  );
  assert.match(footer, /- revision \(Codex\): its log shows it opening the run's files/);
  const revision = fs.readFileSync(path.join(runDir(state, run.id), 'steps', 'revision', 'prompt.md'), 'utf8');
  assert.doesNotMatch(revision, /draft-claude|draft-codex|critique-by-claude|critique-by-codex/);
  assert.match(revision, /drafter for draft-a/);
  assert.equal(run.steps.revision.blindness.named, undefined);
  assert.match(renderReport(run), /## Blind steps/);
});

test('a run path that the prompt itself contains is not counted as a look at the run', async () => {
  const { state, brief } = workspace();
  fs.writeFileSync(brief, `# Brief\n\nKeep the state in ${path.resolve(state)}.\n`);
  const { lanes } = fakeLanes({ lossy: false, logs: { synthesis: () => `quoted the brief: ${path.resolve(state)}` } });
  const run = await execute({ state, run: start(state, brief, { synthesizer: 'codex' }), workflow: plan, lanes });
  assert.deepEqual(run.steps.synthesis.blindness.opened, []);
  assert.ok(run.steps.synthesis.blindness.unchecked.includes(path.resolve(state).toLowerCase().replace(/\\+/g, '/')));
});

test('a relative listing that shows an authored folder counts as a look at the run', async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({ lossy: false, logs: { synthesis: () => 'rg --files ..\nruns\\x\\steps\\critique-by-claude\\output.json' } });
  const run = await execute({ state, run: start(state, brief, { synthesizer: 'codex' }), workflow: plan, lanes });
  assert.equal(run.steps.synthesis.blindness.opened.length, 1);
  assert.match(run.steps.synthesis.blindness.opened[0], /critique-by-claude/);
});

test('the parallel limit is respected', async () => {
  const { state, brief } = workspace();
  let active = 0;
  let peak = 0;
  const lane = {
    async available() {
      return { ok: true, detail: 'fake' };
    },
    async run({ role }) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      const json = role === 'critic' ? { verdict: 'sound', findings: [] } : role === 'loss-checker' ? { complete: true, losses: [] } : undefined;
      return { ok: true, text: json ? JSON.stringify(json) : 'text', json };
    },
  };
  const run = await execute({ state, run: start(state, brief), workflow: plan, lanes: { claude: lane, codex: lane }, profile: { budget: { maxParallel: 1 } } });
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(peak, 1);
});

test('an interrupted attempt from a dead process is recovered and logged', () => {
  const { state, brief } = workspace();
  const run = start(state, brief);
  fs.writeFileSync(path.join(runDir(state, run.id), 'active.json'), JSON.stringify({ pid: 999999, since: 'then' }));
  const release = acquire(state, run.id);
  release();
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'events.ndjson'), 'utf8'), /recovered-interrupted-attempt/);
});

test('a run held by this process cannot be taken again until it is released', () => {
  const { state, brief } = workspace();
  const run = start(state, brief);
  const release = acquire(state, run.id);
  assert.throws(() => acquire(state, run.id), /already active/);
  release();
  acquire(state, run.id)();
});

test('of many processes racing for a dead lock, only one holds it at a time', async () => {
  const { state, brief, dir } = workspace();
  const run = start(state, brief);
  fs.writeFileSync(path.join(runDir(state, run.id), 'active.json'), JSON.stringify({ pid: 999999, since: 'then' }));
  fs.writeFileSync(path.join(runDir(state, run.id), 'active.json.takeover'), JSON.stringify({ pid: 999998 }));
  fs.writeFileSync(path.join(runDir(state, run.id), 'active.json.takeover.takeover'), '');
  const count = path.join(dir, 'count.txt');
  const inside = path.join(dir, 'inside');
  fs.writeFileSync(count, '0');
  const script = `
    import { spawn } from 'node:child_process';
import fs from 'node:fs';
    import { acquire } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
    const [state, id, count, inside] = process.argv.slice(1);
    for (let i = 0; i < 5; i += 1) {
      const release = acquire(state, id, { waitMs: 60000 });
      fs.mkdirSync(inside); // fails if another process is in here
      const n = Number(fs.readFileSync(count, 'utf8'));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
      fs.writeFileSync(count, String(n + 1));
      fs.rmdirSync(inside);
      release();
    }`;
  const codes = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, state, run.id, count, inside], { stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('close', resolve);
  })));
  assert.deepEqual(codes, Array(8).fill(0));
  assert.equal(fs.readFileSync(count, 'utf8'), '40');
  assert.deepEqual(fs.readdirSync(runDir(state, run.id)).filter(file => file.startsWith('active.json')), []);
});

test('the report separates cached input from the rest', () => {
  const report = renderReport({
    id: 'r',
    workflow: 'plan',
    state: 'waiting_host',
    elapsedMs: 60000,
    usage: { agentsStarted: 1 },
    steps: { 'draft-codex': { lane: 'codex', role: 'drafter', status: 'done', durationMs: 60000, usage: { input: 1224487, cachedInput: 1123584, output: 10554 } } },
    gates: {},
  });
  assert.match(report, /1,224,487 in, 1,123,584 of them cached, and 10,554 out/);
  assert.match(report, /\| 1,224,487 \(1,123,584 cached\) \/ 10,554 \|/);
});

test('billed routes, GitHub tokens and nested-session markers are removed from agent environments, whatever their case', () => {
  const env = scrubEnv({
    ANTHROPIC_API_KEY: 'a',
    openai_api_key: 'b',
    CODEX_API_KEY: 'c',
    ANTHROPIC_BASE_URL: 'u',
    CLAUDE_CODE_USE_BEDROCK: '1',
    OPENAI_BASE_URL: 'o',
    GH_TOKEN: 'g',
    CLAUDECODE: '1',
    PATH: 'p',
    HOME: 'h',
  });
  assert.deepEqual(env, { PATH: 'p', HOME: 'h' });
});

test('an answer that is empty or wrong below the top level fails its step, and a kept one is run again', async () => {
  const { state, brief } = workspace();
  const { lanes, calls } = fakeLanes({ lossy: false });
  const real = lanes.claude.run;
  let mode = 'nested';
  lanes.claude.run = async (step) => {
    if (step.role === 'critic' && mode === 'nested') return (calls.push(step.id), { ok: true, json: { verdict: 'sound', findings: 'none' }, text: '{}' });
    if (step.role === 'drafter' && mode === 'empty') return (calls.push(step.id), { ok: true, text: '  ' });
    return real(step);
  };
  let run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.equal(run.state, 'failed');
  assert.match(run.error, /critique-by-claude.*findings must be array/);
  mode = 'ok';
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval');
  const kept = path.join(runDir(state, run.id), 'steps', 'loss-check', 'output.md');
  fs.writeFileSync(kept, '{"complete": "none", "losses": "none"}');
  const before = calls.length;
  run = await execute({ state, run, workflow: plan, lanes });
  assert.equal(run.state, 'awaiting_approval', run.error);
  assert.deepEqual(calls.slice(before), ['loss-check']);
  mode = 'empty';
  const other = workspace();
  const failed = await execute({ state: other.state, run: start(other.state, other.brief), workflow: plan, lanes });
  assert.match(failed.error, /draft-claude.*answer is empty/);
});

test('a loss check that says incomplete but names nothing is not reported as nothing lost', () => {
  assert.match(renderLoss({ complete: false, losses: [] }, 'codex', ['claude', 'codex']), /named no loss/);
  assert.match(renderLoss({ complete: true, losses: [] }, 'codex', ['claude', 'codex']), /Nothing material was lost/);
});

test('a run whose process died is reported as interrupted, not running', async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({ lossy: false });
  const run = await execute({ state, run: start(state, brief), workflow: plan, lanes });
  assert.match(renderReport({ ...run, state: 'running' }, runDir(state, run.id)), /State \*\*interrupted\*\*[\s\S]*crossexam resume/);
  const release = acquire(state, run.id);
  assert.match(renderReport({ ...run, state: 'running' }, runDir(state, run.id)), /State \*\*running\*\*/);
  release();
});

test('an agent left running by a killed run is stopped before the run continues', { skip: process.platform === 'win32' && 'on Windows a child dies with its parent' }, async () => {
  const { state, brief } = workspace();
  const { lanes } = fakeLanes({ lossy: false });
  const run = start(state, brief);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve(signal)));
  const stranger = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  const steps = path.join(runDir(state, run.id), 'steps');
  for (const [id, note] of [['draft-claude', { pid: child.pid, bin: process.execPath }], ['draft-codex', { pid: stranger.pid, bin: '/usr/bin/some-other-program' }]]) {
    fs.mkdirSync(path.join(steps, id), { recursive: true });
    fs.writeFileSync(path.join(steps, id, 'agent.json'), JSON.stringify(note));
  }
  await execute({ state, run, workflow: plan, lanes });
  assert.equal(await closed, 'SIGKILL');
  assert.equal(stranger.exitCode, null, 'a process that only shares the id is left alone');
  stranger.kill();
  assert.match(fs.readFileSync(path.join(runDir(state, run.id), 'events.ndjson'), 'utf8'), /left-agent-stopped/);
  assert.ok(!fs.existsSync(path.join(steps, 'draft-codex', 'agent.json')));
});
