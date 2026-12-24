import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fix, assignment } from '../src/fix/run.mjs';
import { challenge, verdict } from '../src/fix/rules.mjs';

const fixture = fileURLToPath(new URL('../examples/fix-demo/setup.mjs', import.meta.url));
const request = JSON.parse(fs.readFileSync(new URL('../examples/fix-demo/request.json', import.meta.url)));
const proof = Object.fromEntries(['visible','neighbor','hidden','reserve'].map(kind =>
  [kind, { promise: 0, category: 'case-' + kind, source: 'data-' + kind }]));
const repair = body => ({ changes: { 'calendar.mjs': body } });
const attack = { tests: [] };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-one-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'target'), state = path.join(root, 'state');
  execFileSync(process.execPath, [fixture, repo]);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const config = { repo, state, request, image: 'example' };
  const prompts = [];
  const verifier = {
    image: 'sha256:fake',
    run({ files, tests }) {
      // Text markers stand in for parsed Docker outcomes. No model output is executed.
      const code = files['calendar.mjs'];
      const rows = tests.map(file => {
        const marker = files[file];
        const red = (code.startsWith('export') && ['data-visible','data-hidden','data-reserve'].includes(marker))
          || (code === 'sound' && ['next-visible','next-hidden','next-reserve'].includes(marker))
          || (code === 'shortcut' && marker === 'data-hidden')
          || (code === 'hasty' && marker === 'counterexample');
        return { file, name: 'test', ancestry: [], ordinal: 1, suite: false, outcome: red ? 'failed' : 'passed',
          ...(red && { error: { code: 'ERR_ASSERTION', failureType: 'testCodeFailure', message: 'private details' } }) };
      });
      return { tests: rows, suites: [], failures: [], files: tests, code: Number(rows.some(x => x.error)) };
    },
  };
  async function play(answers, extra = {}) {
    const options = { ...config, ...extra };
    const services = {
      createVerifier: async () => verifier, preflight: async lane => ({ lane }),
      participate: async ({ lane, prompt }) => {
        prompts.push({ lane, payload: JSON.parse(prompt.split('\n\n').at(-1)) });
        const response = answers.shift();
        if (!response) throw new Error('Unexpected model call');
        return { text: JSON.stringify(response), session: 'session-' + prompts.length, valid: true };
      },
    };
    const preview = await fix(options, services);
    assert.equal(preview.status, 'preview');
    return fix({ ...options, approve: preview.approval }, services);
  }
  return { git, repo, prompts, play, config, verifier };
}

test('stage 3 preserves staged edits, publishes exactly the checked source and carries an attack forward', async t => {
  const { git, repo, prompts, play } = setup(t);
  const main = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'calendar.mjs'), 'private change');
  git('add', 'calendar.mjs');
  const staged = git('write-tree');
  const r = await play([proof, repair('hasty'), { tests: [{ source: 'counterexample', promise: 0 }] }, repair('sound'), attack]);
  assert.equal(r.status, 'review', r.message);
  assert.deepEqual(prompts.map(p => p.lane), ['codex','claude','codex','claude','codex']);
  assert.ok(!JSON.stringify(prompts).includes('private change'));
  assert.equal(prompts[3].payload.feedback[0].probe.source, 'counterexample');
  assert.equal(git('rev-parse', 'HEAD'), main);
  assert.equal(git('write-tree'), staged);
  assert.equal(git('show', r.branch.name + ':calendar.mjs'), 'sound');
  assert.equal(git('show', r.branch.name + ':test/cx-' + r.id + '-1-0.test.mjs'), 'counterexample');
  assert.equal(git('rev-parse', r.branch.name + '^'), main);
  assert.equal(git('diff', '--name-only', main, r.branch.name).split('\n').length, 6);
  const summary = fs.readFileSync(path.join(r.dir, 'report.md'), 'utf8');
  assert.ok(summary.includes(r.branch.commit));
  assert.match(summary, /Challenge · required \| pass \| fail/);
  assert.match(summary, /Combined suite · preserved/);
});

test('two accepted fixes retain prior regression files without sending verification-only sources', async t => {
  const { git, prompts, play, config } = setup(t);
  const first = await play([proof, repair('sound'), attack]);
  assert.equal(first.status, 'review', first.message);
  git('switch', '-q', first.branch.name);
  const verifyOnly = git('ls-files', 'test').split('\n');
  assert.equal(verifyOnly.length, 5);
  const more = { ...request, files: ['calendar.mjs'], verifyOnly };
  const next = JSON.parse(JSON.stringify(proof).replaceAll('data-', 'next-'));
  await assert.rejects(fix({ ...config, request: { ...more, verifyOnly: verifyOnly.slice(1) } }), /all frozen/);
  const second = await play([next, repair('sounder'), attack], { request: more });
  assert.equal(second.status, 'review', second.message);
  assert.equal(git('rev-parse', second.branch.name + '^'), first.branch.commit);
  assert.equal(git('ls-tree', '-r', '--name-only', second.branch.name).split('\n').length, 10);
  assert.doesNotMatch(JSON.stringify(prompts.slice(3)), /data-hidden|data-reserve|shared time|calendar.test.mjs/);
});

test('a concurrent owner commit prevents publishing a stale candidate', async t => {
  const { git, play, verifier } = setup(t);
  const run = verifier.run;
  verifier.run = input => {
    if (input.tests.length > 1) git('commit', '--allow-empty', '-m', 'moved during verification');
    return run(input);
  };
  const result = await play([proof, repair('sound'), attack]);
  assert.equal(result.status, 'stopped');
  assert.match(result.message, /changed HEAD/);
  assert.equal(git('branch', '--format=%(refname:short)'), 'main');
});

test('an explicit question preserves the objection as passive text and ends the run', async t => {
  const { play, prompts } = setup(t);
  const r = await play([{ question: 'Which conflicting promise applies?\n![x](https://example.invalid)' }]);
  assert.equal(r.status, 'question');
  assert.equal(prompts.length, 1);
  assert.match(fs.readFileSync(path.join(r.dir, 'report.md'), 'utf8'), /\n    !\[x\]/);
});

test('a real CLI preview never needs participant credentials, state or Docker', async t => {
  const { config } = setup(t);
  const cli = fileURLToPath(new URL('../bin/crossexam.mjs', import.meta.url));
  const input = fileURLToPath(new URL('../examples/fix-demo/request.json', import.meta.url));
  const printed = execFileSync(process.execPath, [cli, 'fix', input, '--repo', config.repo,
    '--state', config.state, '--image', config.image], { encoding: 'utf8', stdio: 'pipe' });
  assert.deepEqual(JSON.parse(printed), JSON.parse(JSON.stringify(await fix(config))));
  assert.equal(fs.existsSync(config.state), false);
});

test('a reserve stays sealed through three hidden failures and a separately approved disclosure', async t => {
  const { prompts, play } = setup(t);
  const r = await play([proof, ...Array(3).fill(repair('shortcut'))]);
  assert.equal(r.status, 'set-aside', r.message);
  assert.equal(r.branch, undefined);
  assert.deepEqual(prompts[2].payload.failedExamples, [{ promise: request.promises[0] }]);
  assert.equal(prompts[3].payload.failedExamples[0].category, 'case-hidden');
  assert.doesNotMatch(JSON.stringify(prompts), /data-hidden|data-reserve|private details/);
  const again = await play([repair('sound'), attack], { disclose: r.id });
  assert.equal(again.status, 'review', again.message);
  assert.equal(prompts[4].payload.failedExamples[0].source, 'data-hidden');
  assert.doesNotMatch(JSON.stringify(prompts), /data-reserve|private details/);
  await assert.rejects(play([], { disclose: r.id }), /already been used/);
});

test('ambiguous contracts, missing changes, unapproved edits and incomplete challenges produce no branch', async t => {
  const { play, git, prompts } = setup(t);
  for (const [status, answers] of [
    ['question', [{ question: 'Are endpoints included?' }]],
    ['question', [proof, { decline: 'Already fixed' }]],
    ['stopped', [proof, { changes: {} }]],
    ['stopped', [proof, { changes: { 'test/calendar.test.mjs': 'delete' } }]],
    ['stopped', [proof, repair('sound'), {}]],
  ]) {
    const r = await play(answers);
    assert.equal(r.status, status, r.message);
    assert.equal(r.branch, undefined);
  }
  assert.equal(prompts.at(-1).lane, 'claude');
  assert.equal(git('branch', '--format=%(refname:short)'), 'main');
  assert.equal(assignment(5).repair, 'codex');
});

test('approval binds scope, source and assignment. State stays outside the target', async t => {
  const { config, git } = setup(t);
  const { approval } = await fix(config);
  await assert.rejects(fix({ ...config, approve: approval, request: { ...request, promises: ['other'] } }), /Approval/);
  await assert.rejects(fix({ ...config, state: path.join(config.repo, '.cx') }), /separate/);
  await assert.rejects(fix({ ...config, repo: path.join(config.repo, 'test') }), /root of the Git/);
  await assert.rejects(fix({ ...config, state: config.state + '2', approve: approval }), /Approval/);
  await assert.rejects(fix({ ...config, request: { ...request, files: ['calendar.mjs'] } }), /all frozen/);
  git('commit', '--allow-empty', '-m', 'moved base');
  await assert.rejects(fix({ ...config, approve: approval }), /Approval/);
});

test('fresh counterexamples have different authority from incidental prior behavior', () => {
  const seen = { before: 'pass', after: 'fail' };
  assert.equal(verdict(seen, 'item', true), 'required');
  assert.equal(verdict(seen, 'prior', false), 'return-once');
  assert.equal(verdict(seen, 'prior', true), 'objection');
  assert.equal(verdict({ before: 'fail', after: 'fail', sameFailure: true }, 'written', false), 'separate');
  assert.equal(verdict({ before: 'invalid', after: 'pass' }, 'item', true), 'inconclusive');
  const cite = quote => challenge({ source: 'A', file: 'guide.md', quote }, { 'guide.md': 'Every input' }, [], 'a');
  assert.equal(cite('Invented').basis, 'prior');
  assert.equal(cite('Every input').basis, 'written');
});
