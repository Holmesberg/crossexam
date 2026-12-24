import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeArgs, claudeLane } from '../src/lanes/claude.mjs';
import { codexArgs, codexLane, parseCodex } from '../src/lanes/codex.mjs';
import { CRITIQUE_SCHEMA } from '../src/workflows/plan.mjs';
import { redactLog } from '../src/redact.mjs';
import { findBin, runProcess } from '../src/util.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fake = (name) => ({ bin: process.execPath, binArgs: [path.join(fixtures, name)], passEnv: ['FAKE_FAIL', 'FAKE_CLAUDE_SIGNED_OUT', 'FAKE_CODEX_SIGNED_OUT', 'FAKE_LIMIT_CLAUDE', 'FAKE_LIMIT_CODEX', 'FAKE_HUNT', 'FAKE_SKEPTIC', 'FAKE_AUTH'] });
const stepDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-step-'));

function withEnv(values, body) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return body().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('the claude lane runs read-only, without billed keys, and parses text, usage and session', async () => {
  await withEnv({ ANTHROPIC_API_KEY: 'should-not-pass' }, async () => {
    const result = await claudeLane().run({ prompt: 'hello', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-claude.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
    assert.equal(result.ok, true);
    const seen = JSON.parse(result.text.replace(/^draft /, ''));
    assert.equal(seen.billedKey, false);
    assert.equal(seen.prompt, 5);
    assert.ok(seen.args.includes('--disallowedTools'));
    assert.deepEqual(result.usage, { input: 160, cachedInput: 50, output: 20 });
    assert.equal(result.session, 's-1');
  });
});

test('the claude lane returns structured output for a schema', async () => {
  const result = await claudeLane().run({ prompt: 'critique', schema: CRITIQUE_SCHEMA, sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-claude.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.json, { verdict: 'sound', findings: [] });
});

test('the claude lane reports a failed run with its reason', async () => {
  await withEnv({ FAKE_FAIL: '1' }, async () => {
    const result = await claudeLane().run({ prompt: 'x', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-claude.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
    assert.equal(result.ok, false);
    assert.match(result.error, /error_max_turns/);
  });
});

test('the claude lane checks sign-in', async () => {
  assert.equal((await claudeLane().available(fake('fake-claude.mjs'))).ok, true);
  await withEnv({ FAKE_CLAUDE_SIGNED_OUT: '1' }, async () => {
    const status = await claudeLane().available(fake('fake-claude.mjs'));
    assert.equal(status.ok, false);
    assert.match(status.detail, /claude auth login/);
  });
});

test('the codex lane runs the sandbox it is given, without billed keys, and parses the last message and usage', async () => {
  await withEnv({ OPENAI_API_KEY: 'should-not-pass' }, async () => {
    const result = await codexLane().run({ prompt: 'hello', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-codex.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
    assert.equal(result.ok, true);
    const seen = JSON.parse(result.text.replace(/^draft /, ''));
    assert.equal(seen.billedKey, false);
    assert.deepEqual(seen.args.slice(seen.args.indexOf('-s'), seen.args.indexOf('-s') + 2), ['-s', 'read-only']);
    assert.equal(seen.args.at(-1), '-');
    assert.deepEqual(result.usage, { input: 200, cachedInput: 80, output: 30 });
    assert.equal(result.session, 't-1');
  });
});

test('the codex lane returns JSON for a schema and reports a failed turn', async () => {
  const ok = await codexLane().run({ prompt: 'critique', schema: CRITIQUE_SCHEMA, sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-codex.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
  assert.deepEqual(ok.json, { verdict: 'sound', findings: [] });
  await withEnv({ FAKE_FAIL: '1' }, async () => {
    const failed = await codexLane().run({ prompt: 'x', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: fake('fake-codex.mjs'), stepDir: stepDir(), timeoutMs: 30000 });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /usage limit reached/);
  });
});

test('a lane that outlives its time limit is killed and reported', async () => {
  const slow = { bin: process.execPath, binArgs: ['-e', 'setTimeout(() => {}, 60000)'] };
  const started = Date.now();
  const result = await codexLane().run({ prompt: 'x', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config: slow, stepDir: stepDir(), timeoutMs: 500 });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  assert.ok(Date.now() - started < 15000);
});

test('the lanes refuse sandboxes they should never run', () => {
  assert.throws(() => codexArgs({ sandbox: 'danger-full-access', cwd: '.', lastMessageFile: 'x' }), /refuses/);
  assert.throws(() => claudeArgs({ sandbox: 'workspace-write' }), /read-only/);
  assert.ok(!claudeArgs({ sandbox: 'read-only' }).some((arg) => /dangerously/.test(arg)));
});

test('an unsuccessful sign-in probe cannot attest to subscription access', async () => {
  const config = { bin: process.execPath, binArgs: ['-e',
    'console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exitCode = 1;', '--'] };
  assert.equal((await claudeLane().available(config)).ok, false);
});

test('inherited output pipes cannot outlive the command deadline', async () => {
  const script = `const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 7000)'],
      { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: process.platform === 'win32' });
    c.unref();
    console.log('exiting');`;
  const result = await runProcess({ bin: process.execPath, args: ['-e', script], timeoutMs: 2500 });
  assert.match(result.stdout, /exiting/);
  assert.equal(result.code, null);
  assert.ok(result.timedOut || /pipe remained open/.test(result.error));
  assert.ok(result.durationMs < 6000);
});

test('the byte cap stops a process even when its first write overflows', async () => {
  for (const stream of ['stdout', 'stderr']) {
    const script = `process.${stream}.write('x'.repeat(65536)); setTimeout(() => {}, 5000);`;
    const result = await runProcess({ bin: process.execPath, args: ['-e', script], timeoutMs: 5000, maxBytes: 47 });
    assert.equal(result.code, null);
    assert.ok(result.truncated);
    assert.equal(result.timedOut, false);
    assert.equal(result[stream], 'x'.repeat(47));
  }
});

test('fake CLIs exit at once when node --test loads them as test files', () => {
  for (const name of ['fake-claude.mjs', 'fake-codex.mjs', 'fake-docker.mjs']) {
    const result = spawnSync(process.execPath, [path.join(fixtures, name)], { input: undefined, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 });
    assert.equal(result.error, undefined, `${name} did not exit`);
    assert.equal(result.status, 0, name);
  }
});

test('codex is found in the Windows desktop app folder when it is not on PATH, newest first', { skip: process.platform !== 'win32' }, (t) => {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-local-'));
  t.after(() => fs.rmSync(local, { recursive: true, force: true }));
  for (const [name, age] of [['old', 1000], ['new', 0]]) {
    const file = path.join(local, 'OpenAI', 'Codex', 'bin', name, 'codex.exe');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    const time = new Date(Date.now() - age * 1000);
    fs.utimesSync(file, time, time);
  }
  assert.equal(findBin('codex', { PATH: '', LOCALAPPDATA: local }), path.join(local, 'OpenAI', 'Codex', 'bin', 'new', 'codex.exe'));
  assert.equal(findBin('claude', { PATH: '', LOCALAPPDATA: local }), null);
});

test('claude loads only the owner\'s settings, so a target repository cannot add hooks', () => {
  const args = claudeArgs({ sandbox: 'read-only' });
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
});

test('agents get only the variables they need, and the owner can add one by name', async () => {
  await withEnv({ DATABASE_URL: 'postgres://u:hunter2@db/x', NODE_OPTIONS: '', EXTRA_NAME: 'x', ANTHROPIC_API_KEY: 'k' }, async () => {
    const seen = async (passEnv) => {
      const config = { ...fake('fake-claude.mjs'), passEnv };
      const result = await claudeLane().run({ prompt: 'x', sandbox: 'read-only', cwd: process.cwd(), addDirs: [], config, stepDir: stepDir(), timeoutMs: 30000 });
      return JSON.parse(result.text.replace(/^draft /, '')).env.map((name) => name.toUpperCase());
    };
    const plain = await seen([]);
    for (const name of ['DATABASE_URL', 'NODE_OPTIONS', 'EXTRA_NAME', 'ANTHROPIC_API_KEY']) assert.ok(!plain.includes(name), name);
    assert.ok(plain.includes('PATH'));
    const named = await seen(['EXTRA_NAME', 'ANTHROPIC_API_KEY']);
    assert.ok(named.includes('EXTRA_NAME'));
    assert.ok(!named.includes('ANTHROPIC_API_KEY'));
  });
});

test('binArgs cannot lift a sandbox', () => {
  for (const arg of ['--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--yolo']) {
    assert.throws(() => claudeArgs({ sandbox: 'read-only', config: { binArgs: [arg] } }), /may not include/);
    assert.throws(() => codexArgs({ sandbox: 'read-only', cwd: '.', lastMessageFile: 'x', config: { binArgs: [arg] } }), /may not include/);
  }
});

test('only a plan sign-in is accepted unless the owner says otherwise', async () => {
  for (const [lane, name] of [[claudeLane(), 'fake-claude.mjs'], [codexLane(), 'fake-codex.mjs']]) {
    assert.equal((await lane.available(fake(name))).ok, true);
    await withEnv({ FAKE_AUTH: 'an API key' }, async () => {
      assert.equal((await lane.available(fake(name))).ok, false);
      assert.equal((await lane.available({ ...fake(name), anySignIn: true })).ok, true);
    });
  }
  const liar = { bin: process.execPath, binArgs: ['-e', "console.log('Not logged in')", '--'] };
  assert.equal((await codexLane().available(liar)).ok, false);
});

test('logs lose secrets, even inside escaped JSON, and stay readable', () => {
  const event = { type: 'item.completed', usage: { input_tokens: 7 }, item: { text: 'set "apiKey": "hunter2" and postgres://u:hunter2@db/x', password: 'hunter2' } };
  const log = redactLog(`${JSON.stringify(event)}\nplain token=hunter2\n`);
  assert.ok(!log.includes('hunter2'), log);
  assert.equal(JSON.parse(log.split('\n')[0]).usage.input_tokens, 7);
});

test('redaction keeps pace with megabytes of unbroken text, and reaches JSON nested inside strings', () => {
  const started = Date.now();
  for (const unit of ['a', 'a.b-', 'token', 'ab+', 'eyJa-', 'x@']) redactLog(JSON.stringify({ item: { aggregated_output: unit.repeat(400000 / unit.length) } }));
  assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`);
  const nested = JSON.stringify({ text: JSON.stringify({ text: JSON.stringify({ secret: 'hunter2' }) }) });
  assert.ok(!redactLog(nested).includes('hunter2'));
  assert.equal(redactLog('see https://user:hunter2@example.test/x and mail a.b@example.test'), 'see https://user:[redacted]@example.test/x and mail [redacted email]');
});

test('a model or effort that is not a plain name never reaches a command line', () => {
  for (const bad of ['--dangerously-skip-permissions', 'x" sandbox_mode="danger-full-access', 'a b', '']) {
    if (bad) assert.throws(() => claudeArgs({ sandbox: 'read-only', config: { model: bad } }), /plain name/);
    if (bad) assert.throws(() => codexArgs({ sandbox: 'read-only', cwd: '.', lastMessageFile: 'x', config: { effort: bad } }), /plain name/);
  }
  assert.ok(claudeArgs({ sandbox: 'read-only', config: { model: 'claude-opus-5-5[1m]', effort: 'high' } }).includes('claude-opus-5-5[1m]'));
});

test('claude gets no blanket permission to read, so it stays in the working folder unless the owner says otherwise', () => {
  assert.ok(!claudeArgs({ sandbox: 'read-only' }).includes('--allowedTools'));
  const args = claudeArgs({ sandbox: 'read-only', addDirs: ['/more'], config: { allowedTools: ['Read'] } });
  assert.deepEqual(args.slice(args.indexOf('--allowedTools'), args.indexOf('--allowedTools') + 2), ['--allowedTools', 'Read']);
  assert.equal(args[args.indexOf('--add-dir') + 1], '/more');
});

test('a reconnect needs fresh, unambiguous completion with no other errors', () => {
  const start = [{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' }];
  const notice = { type: 'error', message: 'Reconnecting... 2/5 (stream disconnected before completion: reset)' };
  const answer = { type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } };
  const done = { type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } };
  const read = (events, last = '') => parseCodex([...start,...events].map(e => JSON.stringify(e)).join('\n'), last, {});
  const valid = [notice, notice, answer, done];
  assert.equal(read(valid).reconnects, 2);
  assert.equal(read(valid).json.ok, true);
  assert.equal(read(valid).usage.input, 3);
  assert.equal(read(valid, '{"stale":true}').ok, false);
  for (const events of [
    [notice], [notice, done], [answer, notice, done], [notice, answer],
    [notice, { type: 'error', message: 'quota' }, answer, done],
    [notice, { type: 'turn.failed' }, answer, done],
    [notice, { ...answer, item: { ...answer.item, text: 'bad {}' } }, done],
    [notice, ...start, answer, done], [notice, done, answer, done], [answer, done, notice],
  ]) assert.equal(read(events).ok, false);
  const privateEvent = { item: { type: 'reasoning', text: 'sensitive' }, thinking: 'sensitive' };
  assert.doesNotMatch(redactLog(JSON.stringify(privateEvent)), /sensitive/);
});

test('nonzero process exit overrides successful transport', async () => {
  const result = await codexLane().run({ prompt: 'x', sandbox: 'read-only', cwd: process.cwd(), addDirs: [],
    config: { ...fake('fake-codex.mjs'), binArgs: [path.join(fixtures, 'fake-codex.mjs'), '--fake-nonzero'] },
    stepDir: stepDir(), timeoutMs: 30000 });
  assert.equal(result.ok, false);
  assert.equal(result.meta.exitCode, 7);
  assert.equal(result.usage.input, 200);
});
