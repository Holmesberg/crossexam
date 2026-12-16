import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execute } from '../src/engine.mjs';
import { snapshot } from '../src/eval/snapshot.mjs';
import { createRun } from '../src/store.mjs';
import task from '../src/workflows/task.mjs';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-snapshot-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'fixture');
  function write(name, text) {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }
  const brief = write('../request.md', 'What happens?');
  const source = write('src/code.mjs', 'export const x = 1;');
  const context = write('notes.md', 'الشرط');
  const hash = (inputs = { brief }, profile) => snapshot(inputs, profile, cwd);
  return { base, cwd, write, hash, brief, source, context };
}

test('snapshots compare a standalone fixture across folders and strategies, independent of modification time', t => {
  const a = fixture(t);
  const b = fixture(t);
  fs.utimesSync(a.source, 50, 50);
  const first = a.hash({ brief: a.brief, sources: [a.context], strategy: 'independent' }, { lanes: { codex: { effort: 'low' } } });
  const second = b.hash({ brief: b.brief, sources: ['notes.md'], strategy: 'critique' });
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, second);
  assert.equal(a.hash({ targets: [] }), b.hash({ targets: ['.'] }));
  assert.equal(a.hash({ targets: [a.source] }), b.hash({ targets: ['src/code.mjs'] }));
});

test('snapshot binds the request, constraints, reference list, selected scope and surrounding source', t => {
  const { hash, brief, write, source, context } = fixture(t);
  const first = hash();
  assert.notEqual(hash({ brief, sources: [source] }), first);
  assert.notEqual(hash({ brief }, { context: [context] }), first);
  assert.notEqual(hash({ brief }, { constraints: ['No rounding.'] }), first);
  assert.notEqual(hash({ targets: ['src'] }), hash({ targets: [source] }));
  const controlFile = write('../control.json', '{}');
  const hunt = hash({ targets: ['src'], controlFile });
  write('../control.json', '{"defects":[]}');
  assert.notEqual(hash({ targets: ['src'], controlFile }), hunt);
  const slicesFile = write('../slices.json', '[{"name":"part","paths":["src"]}]');
  const sliced = hash({ slicesFile, targets: [] });
  write('../slices.json', '[{"name":"part","paths":["src/code.mjs"]}]');
  assert.notEqual(hash({ slicesFile, targets: [] }), sliced);
  write('../request.md', 'What changed?');
  assert.notEqual(hash(), first);
  const selected = hash({ targets: [source] });
  write('new.mjs', '// An imported dependency');
  assert.notEqual(hash({ targets: [source] }), selected);
  const withNewFile = hash();
  write('src/code.mjs', 'export const x = 2;');
  assert.notEqual(hash(), withNewFile);
});

test('state, secrets, dependencies and media are excluded and cannot be explicitly selected', t => {
  const { hash, write, brief } = fixture(t);
  const first = hash();
  for (const name of ['.git/HEAD', '.crossexam/runs/x/output.md', 'src/.env.test', '.npmrc',
    'src/auth.json', 'src/local.pem', 'node_modules/dep/file.js', 'cover.PNG', '.claude/hook.js']) {
    const path = write(name, 'ignored');
    assert.equal(hash(), first, name);
    assert.throws(() => hash({ targets: [path] }), /covered/);
    assert.throws(() => hash({ sources: [path], brief }), /covered/);
    assert.throws(() => hash({ brief: path }), /covered/);
  }
  const secret = write('../.env', 'ignored');
  assert.throws(() => hash({ brief: secret }), /excluded/);
  assert.throws(() => hash({ targets: [brief] }), /covered/);
  assert.throws(() => hash({ brief }, { context: ['missing.md'] }), /covered/);
  const slicesFile = write('../slices.json', '[{"name":"part","paths":["../request.md"]}]');
  assert.throws(() => hash({ slicesFile }), /covered/);
});

test('links, including a dangling directory link, cannot supply benchmark inputs', t => {
  const { hash, cwd, base } = fixture(t);
  fs.symlinkSync(path.join(base, 'missing'), path.join(cwd, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => hash(), /link|ENOENT/);
});

test('reject a large source file before reading it', t => {
  const { write, hash } = fixture(t);
  const file = write('large.mjs', '');
  fs.truncateSync(file, 8 * 1024 * 1024 + 1);
  assert.throws(() => hash(), /8 MiB/);
});

test('the engine rejects drift during execution and on resume, even if the files are then restored', async t => {
  for (const during of [true, false]) {
    const { cwd, brief, write, hash } = fixture(t);
    const initial = hash();
    const state = path.join(cwd, '.crossexam');
    const run = createRun(state, { workflow: 'task', spec: { cwd, snapshot: true, inputs: { brief } } });
    let calls = 0;
    const lanes = { claude: {
      async available() { return { ok: true }; },
      async run() {
        calls++;
        if (during) write('notes.md', 'new');
        return { ok: true, text: 'An answer.' };
      },
    } };
    const go = () => execute({ run, state, workflow: task, lanes });
    await go();
    assert.equal(run.snapshot, initial);
    if (!during) {
      assert.equal(run.state, 'awaiting_approval');
      write('notes.md', 'new');
      await go();
    }
    assert.equal(run.state, 'failed');
    assert.match(run.error, /inputs changed/);
    assert.equal(run.snapshotMismatch, true);
    write('notes.md', 'الشرط');
    assert.equal(hash(), initial);
    assert.equal((await go()).state, 'failed');
    assert.equal(calls, 1);
  }
});
