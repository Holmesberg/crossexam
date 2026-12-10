import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'bin', 'crossexam.mjs');
const fixture = (name) => path.join(root, 'test', 'fixtures', name);

function setup(claudeSignedIn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-cli-'));
  fs.writeFileSync(path.join(dir, 'brief.md'), '# Brief\n\nPlan the work.\n');
  const profile = {
    lanes: {
      claude: { bin: process.execPath, binArgs: [fixture('fake-claude.mjs')], fallback: 'host' },
      codex: { bin: process.execPath, binArgs: [fixture('fake-codex.mjs')] },
    },
  };
  fs.writeFileSync(path.join(dir, 'crossexam.json'), JSON.stringify(profile));
  const env = { ...process.env, ...(claudeSignedIn ? {} : { FAKE_CLAUDE_SIGNED_OUT: '1' }) };
  delete env.FAKE_FAIL;
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
  };
  return { dir, run };
}

const runId = (text) => text.match(/run (\S+?)[.:]/)[1];

test('run, approve with the approver\'s words, and resume to done', () => {
  const { run } = setup(true);
  const started = run('run', 'plan', '--brief', 'brief.md');
  assert.equal(started.code, 0, started.out);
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

test('approvals recorded by older versions still resume', () => {
  const { dir, run } = setup(true);
  const id = runId(run('run', 'plan', '--brief', 'brief.md').out);
  assert.equal(run('approve', id, '--note', 'Approved.').code, 0);
  const file = path.join(dir, '.crossexam', 'runs', id, 'run.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete record.gates.plan.fileHashes;
  delete record.published;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.match(run('resume', id).out, /: done\./);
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
