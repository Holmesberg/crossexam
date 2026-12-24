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
        const red = (code.startsWith('export') && ['data-visible','data-hidden','data-reserve','counterexample typo','counterexample again'].includes(marker))
          || (code === 'sound' && ['next-visible','next-hidden','next-reserve'].includes(marker))
          || (code === 'shortcut' && marker === 'data-hidden')
          || (code.startsWith('hasty') && marker.startsWith('counterexample'));
        const crash = (code === 'brittle' && marker === 'data-hidden')
          || (code === 'fragile' && ['counterexample', 'counterexample again'].includes(marker))
          || ['counterexample typo', 'counterexample broken'].includes(marker);
        const name = code === 'sound' && marker === 'counterexample renamed' ? 'other' : 'test';
        return { file, name, ancestry: [], ordinal: 1, suite: false, outcome: red || crash ? 'failed' : 'passed',
          ...((red || crash) && { error: { code: red ? 'ERR_ASSERTION' : 'ERR_TEST_FAILURE', failureType: 'testCodeFailure', message: 'private details' } }) };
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

test('an exception that only the candidate throws sends the repair back, in a proof test and in a counterexample', async t => {
  const { prompts, play } = setup(t);
  const r = await play([proof, repair('brittle'), repair('fragile'), { tests: [{ source: 'counterexample', promise: 0 }] }, repair('sound'), attack]);
  assert.equal(r.status, 'review', r.message);
  assert.deepEqual(prompts.map(p => p.lane), ['codex','claude','claude','codex','claude','codex']);
  assert.deepEqual(prompts[2].payload.failedExamples, [{ promise: request.promises[0] }]);
  assert.equal(prompts[4].payload.feedback[0].probe.source, 'counterexample');
  assert.doesNotMatch(JSON.stringify(prompts), /data-hidden|private details/);
  assert.match(fs.readFileSync(path.join(r.dir, 'report.md'), 'utf8'), /hidden \| fail \| unreliable[^]+Challenge · required \| pass \| fail/);
});

const actions = r => JSON.parse(fs.readFileSync(path.join(r.dir, 'report.json'))).attempts.map(a => a.attacks.map(x => x.action).join(' '));

test('weaker objections go back together once and never block the last attempt', async t => {
  const { prompts, play } = setup(t);
  const weak = { tests: [{ source: 'counterexample' }, { source: 'counterexample too' }] };
  const kept = await play([proof, repair('hasty'), weak, repair('hasty again'), attack]);
  assert.equal(kept.status, 'review', kept.message);
  assert.deepEqual(actions(kept), ['return-once return-once', 'objection objection']);
  assert.deepEqual(prompts[3].payload.feedback.map(f => f.probe.source), ['counterexample', 'counterexample too']);
  const last = await play([proof, repair('shortcut'), repair('shortcut'), repair('hasty'), weak]);
  assert.equal(last.status, 'review', last.message);
  assert.equal(last.objections, 2);
  // The second one holds at first. It can still go back when a later repair breaks it.
  const mixed = { tests: [{ source: 'counterexample', promise: 0 }, { source: 'counterexample too' }] };
  const later = await play([proof, repair('fragile'), mixed, repair('hasty'), repair('sound'), attack]);
  assert.equal(later.status, 'review', later.message);
  assert.deepEqual(actions(later), ['required holds', 'required return-once', 'holds holds']);
});

test('unreliable evidence blocks the branch without rejecting the repair as defective', async t => {
  const { prompts, play } = setup(t);
  const tests = (...sources) => ({ tests: sources.map(source => ({ source, promise: 0 })) });
  const both = await play([proof, repair('fragile'), tests('counterexample', 'counterexample broken'), repair('sound'), attack]);
  assert.equal(both.status, 'review', both.message);
  assert.deepEqual(actions(both), ['required inconclusive', 'holds inconclusive']);
  // It fails by assertion on the original and stops at its own mistake once the repair is right.
  const question = 'The counterexample calls a function that does not exist. Should it count?';
  const typo = await play([proof, repair('sound'), tests('counterexample typo'), { question }]);
  assert.deepEqual([typo.status, typo.message, actions(typo)], ['question', question, ['unreliable']]);
  assert.equal(prompts.at(-1).payload.feedback[0].action, 'unreliable');
  // Crashing instead of answering wrongly is no way out.
  const worse = await play([proof, repair('hasty'), tests('counterexample again'), repair('fragile'), repair('fragile')]);
  const unproven = 'A required challenge gives no reliable result. The last repair is unproven, not shown to be defective.';
  assert.deepEqual([worse.status, worse.message, worse.branch, actions(worse)], ['question', unproven, undefined, ['required', 'unreliable', 'unreliable']]);
  assert.match(fs.readFileSync(path.join(worse.dir, 'report.md'), 'utf8'), /Challenge · unreliable \| fail \| unreliable[^]+without demonstrating a defect/);
  // One demonstrated defect on the last candidate is enough to set it aside.
  const mixed = await play([proof, repair('hasty'), tests('counterexample', 'counterexample again'), repair('fragile'), repair('fragile')]);
  assert.deepEqual([mixed.status, actions(mixed).at(-1)], ['set-aside', 'required unreliable']);
  // The same holds when a counterexample that sent a repair back is gone afterwards.
  const gone = await play([proof, repair('hasty'), tests('counterexample renamed'), repair('sound'), repair('sound')]);
  assert.deepEqual([gone.status, gone.message, gone.branch], ['question', unproven, undefined]);
  const never = await play([proof, repair('sound'), tests('counterexample renamed'), repair('sound'), repair('sound')]);
  assert.deepEqual([never.status, never.branch, actions(never)], ['question', undefined, ['unreliable', 'unreliable', 'unreliable']]);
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
