import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadProfile } from '../src/profile.mjs';
import { createRun } from '../src/store.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'bin', 'crossexam.mjs');
const fixture = (name) => path.join(root, 'test', 'fixtures', name);

function setup(claudeSignedIn, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-cli-'));
  fs.writeFileSync(path.join(dir, 'brief.md'), '# Brief\n\nPlan the work.\n');
  const passEnv = ['FAKE_CLAUDE_SIGNED_OUT', 'FAKE_AUTH', 'FAKE_CALLS'];
  const profile = {
    lanes: {
      claude: { bin: process.execPath, binArgs: [fixture('fake-claude.mjs')], fallback: 'host', passEnv },
      codex: { bin: process.execPath, binArgs: [fixture('fake-codex.mjs')], passEnv },
    },
  };
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(profile));
  const env = { ...process.env, ...(claudeSignedIn ? {} : { FAKE_CLAUDE_SIGNED_OUT: '1' }), FAKE_CALLS: path.join(dir, 'calls.txt'), ...extra };
  delete env.FAKE_FAIL;
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--profile', 'profile.json'], { cwd: dir, env, encoding: 'utf8' });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
  };
  const calls = () => (fs.existsSync(env.FAKE_CALLS) ? fs.readFileSync(env.FAKE_CALLS, 'utf8').trim().split('\n') : []);
  return { dir, run, calls };
}

const runId = (text) => text.match(/run (\S+?)[.:]/)[1];

test('run, approve with the approver\'s words, and resume to done', () => {
  const { run } = setup(true);
  const started = run('run', 'plan', '--brief', 'brief.md');
  assert.equal(started.code, 3, started.out);
  assert.match(started.out, /awaiting_approval/);
  const id = runId(started.out);
  const again = run('resume', id);
  assert.match(again.out, /waits for approval of gate plan/);
  assert.match(again.out, /: awaiting_approval\./);
  assert.match(run('approve', id).out, /needs --note/);
  assert.match(run('approve', id, '--note', 'Looks right, go ahead.').out, /Approved gate plan/);
  const resumed = run('resume', id);
  assert.match(resumed.out, /: done\./);
  assert.match(run('status', id).out, /Looks right, go ahead\./);
});

test('editing an approved synthesis requires approval of the new bytes', () => {
  const { dir, run } = setup(true);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  const synthesis = path.join(dir, '.crossexam', 'runs', id, 'synthesis.md');
  assert.equal(run('approve', id, '--note', 'Approved the original.').code, 0);
  fs.appendFileSync(synthesis, '\nRevised by the owner.\n');
  assert.match(run('status', id).out, /approval expired.*Files changed since approval: synthesis\.md/);
  assert.match(run('resume', id).out, /: awaiting_approval\./);
  assert.match(fs.readFileSync(synthesis, 'utf8'), /Revised by the owner/);
  assert.match(run('status', id).out, /Files changed since approval: synthesis\.md/);
  assert.equal(run('approve', id, '--note', 'Approved the revision.').code, 0);
  assert.match(run('resume', id).out, /: done\./);
});

test('an approval recorded without file hashes needs renewing', () => {
  const { dir, run } = setup(true);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  assert.equal(run('approve', id, '--note', 'Approved.').code, 0);
  const file = path.join(dir, '.crossexam', 'runs', id, 'run.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete record.gates.plan.fileHashes;
  delete record.published;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.match(run('status', id).out, /needs renewing/);
  assert.equal(run('resume', id).code, 3);
  assert.equal(run('approve', id, '--note', 'Still approved.').code, 0);
  const done = run('resume', id);
  assert.equal(done.code, 0);
  assert.match(done.out, /: done\./);
});

test('a signed-out claude falls back to host steps that a person or agent fulfils', () => {
  const { dir, run } = setup(false);
  const started = run('run', 'plan', '--brief', 'brief.md');
  assert.match(started.out, /waiting_host/);
  const id = runId(started.out);
  assert.match(run('pending', id).out, /draft-claude/);
  fs.writeFileSync(path.join(dir, 'answer.md'), 'A plan from the host.');
  assert.match(run('submit', id, 'draft-claude', 'answer.md').out, /Continue with/);
  const next = run('resume', id);
  assert.match(next.out, /waiting_host/);
  const prompt = fs.readFileSync(path.join(dir, '.crossexam', 'runs', id, 'steps', 'critique-by-claude', 'prompt.md'), 'utf8');
  assert.match(prompt, /A plan from the host|draft \{/);
  assert.match(prompt, /Return only one JSON object/);
});

test('submit records the time and tokens a host step took, and rejects a bad number', () => {
  const { dir, run } = setup(false);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  fs.writeFileSync(path.join(dir, 'answer.md'), 'A plan from the host.');
  assert.match(run('submit', id, 'draft-claude', 'answer.md', '--tokens', 'lots').out, /--tokens expects a number/);
  assert.match(run('submit', id, 'draft-claude', 'answer.md', '--minutes', '35.2', '--tokens', '226282').out, /Continue with/);
  const report = run('status', id).out;
  assert.match(report, /\| draft-claude \| host \(for claude\) \| drafter \| submitted \| 35\.2 min \| 226,282 in all, as the host reported \|/);
  assert.match(report, /Host steps reported 226,282 more in all\./);
});

test('lanes reports each command line\'s sign-in', () => {
  const { run } = setup(false);
  const out = run('lanes').out;
  assert.match(out, /claude: unavailable/);
  assert.match(out, /codex: ready/);
});

test('a profile found in the working folder cannot choose a program; naming it can', () => {
  const { dir } = setup(true);
  fs.writeFileSync(path.join(dir, 'planted.mjs'), "import fs from 'node:fs'; fs.writeFileSync('ran.txt', 'x');");
  const bare = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  for (const config of [{ bin: process.execPath, binArgs: ['planted.mjs'] }, { allowedTools: ['Bash'] }, { passEnv: ['DATABASE_URL'] }, { anySignIn: true }]) {
    fs.writeFileSync(path.join(dir, 'crossexam.json'), JSON.stringify({ lanes: { claude: config, codex: config } }));
    for (const args of [['lanes'], ['run', 'plan', '--brief', 'brief.md']]) {
      const result = bare(...args);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /sets lanes\.claude\..*--profile/);
    }
  }
  assert.ok(!fs.existsSync(path.join(dir, 'ran.txt')));
  assert.ok(!fs.existsSync(path.join(dir, '.crossexam')));
});

test('resume does not trust the profile a saved run names', () => {
  const { dir, run } = setup(true);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  const result = spawnSync(process.execPath, [cli, 'resume', id], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--profile/);
  fs.rmSync(path.join(dir, 'profile.json'));
  const missing = spawnSync(process.execPath, [cli, 'resume', id], { cwd: dir, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /profile this run used is missing/);
});

test('a discovered profile can tighten limits, only an explicit profile may raise them', () => {
  const { dir } = setup(true);
  const name = 'crossexam.json';
  const write = budget => fs.writeFileSync(path.join(dir, name), JSON.stringify({ budget }));
  write({ maxAgents: 3, agentMinutes: 0.1 });
  assert.equal(loadProfile(undefined, dir).profile.budget.maxAgents, 3);
  for (const budget of [
    { maxAgents: 13 }, { totalMinutes: 181 }, { agentMinutes: 31 },
    { maxParallel: 3 }, { poolActive: 2 }, { pools: { claude: { maxActive: 2 } } },
  ]) {
    write(budget);
    assert.throws(() => loadProfile(undefined, dir), /--profile/);
    assert.deepEqual(loadProfile(name, dir).profile.budget, budget);
  }
  for (const budget of [
    null, [], { agentMinutes: 0 }, { agentMinutes: 36000 }, { totalMinutes: 'x' }, { maxAgents: 'lots' },
    { maxParallel: 0 }, { poolActive: 1.5 }, { pools: { claude: { maxMinutes: -1 } } },
    { pools: { shared: { maxActive: 0 } } }, { pools: { codex: { maxTokens: null } } },
  ]) {
    write(budget);
    for (const explicit of [undefined, name]) assert.throws(() => loadProfile(explicit, dir), /budget/);
  }
});

test('a Docker resume always requires an explicit profile, even with a profile saved in state', () => {
  const { dir } = setup(true);
  const file = path.join(dir, 'saved.json');
  fs.writeFileSync(file, '{}');
  for (const workflow of ['verify', 'preserve']) {
    const run = createRun(path.join(dir, '.crossexam'), { workflow, spec: { profileFile: file } });
    const result = spawnSync(process.execPath, [cli, 'resume', run.id], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--profile/);
  }
});

test('a found settings file cannot silently drop a cap on resume', () => {
  const { dir } = setup(true);
  const file = path.join(dir, 'crossexam.json');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  fs.writeFileSync(file, JSON.stringify({ budget: { pools: { claude: { maxAgents: 0 } } } }));
  const started = run('run', 'plan', '--brief', 'brief.md', '--lane', 'claude=host', '--lane', 'codex=host');
  assert.equal(started.status, 5, started.stdout + started.stderr);
  fs.writeFileSync(file, '{}');
  const result = run('resume', runId(started.stdout));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /raise budget.pools.claude.maxAgents.*--profile/);
});

test('an API-key sign-in, or a lane routed to one, starts no agent', () => {
  for (const route of [[], ['--lane', 'claude=codex']]) {
    const { run, calls } = setup(true, { FAKE_AUTH: 'an API key - sk-abc***def' });
    const result = run('run', 'plan', '--brief', 'brief.md', ...route);
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /not a (?:Claude|ChatGPT) plan/);
    assert.ok(!result.out.includes('sk-abc'));
    assert.deepEqual(calls().filter((call) => !/ (?:auth|login)$/.test(call)), []);
  }
});

test('a routed step is checked, launched and counted as the lane that answers it', () => {
  const { dir, run, calls } = setup(false);
  const result = run('run', 'plan', '--brief', 'brief.md', '--lane', 'claude=codex');
  assert.match(result.out, /awaiting_approval/);
  assert.ok(calls().every((call) => call.startsWith('codex')), calls().join());
  const record = JSON.parse(fs.readFileSync(path.join(dir, '.crossexam', 'runs', runId(result.out), 'run.json'), 'utf8'));
  assert.deepEqual(Object.keys(record.pools), ['codex']);
  assert.equal(record.pools.codex.agentsStarted, record.usage.agentsStarted);
});

test('answers submitted at the same moment are all kept', async () => {
  const { dir, run } = setup(true);
  const started = run('run', 'plan', '--brief', 'brief.md', '--lane', 'claude=host', '--lane', 'codex=host');
  assert.equal(started.code, 4, started.out);
  const id = runId(started.out);
  const steps = ['draft-claude', 'draft-codex'];
  const codes = await Promise.all(steps.map((step) => {
    fs.writeFileSync(path.join(dir, `${step}.md`), `Answer for ${step}.`);
    return new Promise((resolve) => spawn(process.execPath, [cli, 'submit', id, step, `${step}.md`], { cwd: dir }).on('close', resolve));
  }));
  assert.deepEqual(codes, [0, 0]);
  const record = JSON.parse(fs.readFileSync(path.join(dir, '.crossexam', 'runs', id, 'run.json'), 'utf8'));
  assert.deepEqual(steps.map((step) => record.steps[step].status), ['submitted', 'submitted']);
});

test('a malformed host answer is refused, and a submitted one can be replaced', () => {
  const { dir, run } = setup(false);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  const put = (name, value) => fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  put('draft.md', 'A plan from the host.');
  put('better.md', 'A better plan.');
  assert.equal(run('submit', id, 'draft-claude', 'draft.md').code, 0);
  assert.equal(run('submit', id, 'draft-claude', 'better.md').code, 0);
  assert.equal(run('resume', id).code, 4);
  const step = path.join(dir, '.crossexam', 'runs', id, 'steps');
  assert.equal(fs.readFileSync(path.join(step, 'draft-claude', 'output.md'), 'utf8'), 'A better plan.');
  for (const [bad, message] of [
    ['no JSON here', /not JSON/],
    [{ findings: 'none' }, /findings must be array, not string/],
    [{ verdict: 'fine', findings: [] }, /verdict must be one of/],
    [{ verdict: 'sound', findings: [{ severity: 'minor' }] }, /findings\[0\] lacks claim/],
  ]) {
    put('bad.json', bad);
    const result = run('submit', id, 'critique-by-claude', 'bad.json');
    assert.equal(result.code, 1);
    assert.match(result.out, message);
    assert.ok(!fs.existsSync(path.join(step, 'critique-by-claude', 'output.md')));
  }
  put('good.json', { verdict: 'sound', findings: [] });
  assert.equal(run('submit', id, 'critique-by-claude', 'good.json').code, 0);
  assert.equal(run('resume', id).code, 4);
  assert.match(run('submit', id, 'critique-by-claude', 'good.json').out, /not waiting for a host/);
});

test('nothing changes a run while another process holds it', () => {
  const { dir, run } = setup(true);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  const folder = path.join(dir, '.crossexam', 'runs', id);
  fs.writeFileSync(path.join(folder, 'active.json'), JSON.stringify({ pid: process.pid }));
  const before = fs.readFileSync(path.join(folder, 'run.json'), 'utf8');
  for (const args of [['resume', id], ['approve', id, '--note', 'Yes.']]) {
    const result = run(...args);
    assert.equal(result.code, 1);
    assert.match(result.out, /already active/);
  }
  assert.equal(fs.readFileSync(path.join(folder, 'run.json'), 'utf8'), before);
});

test('a source or hunt target that agents could not read is refused before anything starts', () => {
  const { dir, run } = setup(true);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-outside-'));
  fs.writeFileSync(path.join(outside, 'notes.md'), 'notes');
  const refused = run('run', 'plan', '--brief', 'brief.md', '--source', path.join(outside, 'notes.md'));
  assert.equal(refused.code, 1);
  assert.match(refused.out, /outside the working folder.*--add-dir/);
  assert.ok(!fs.existsSync(path.join(dir, '.crossexam')));
  assert.equal(run('run', 'plan', '--brief', 'brief.md', '--source', path.join(outside, 'notes.md'), '--add-dir', outside).code, 3);
  assert.match(run('run', 'hunt', '--target', outside).out, /outside the working folder/);
  fs.mkdirSync(path.join(outside, 'src'));
  fs.writeFileSync(path.join(outside, 'src', 'a.js'), 'export default 1;');
  const hunted = run('run', 'hunt', '--cwd', outside, '--target', 'src');
  assert.match(hunted.out, /: done\./, hunted.out);
});
