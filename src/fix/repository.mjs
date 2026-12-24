// Read committed blobs and construct a sibling branch without checkout, staging,
// smudge/clean filters or executing the target project's hooks.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findBin, scrubEnv, sha256, stable } from '../util.mjs';
import { validateFiles } from './docker.mjs';

const strings = a => Array.isArray(a) && a.every(s => typeof s === 'string' && s.trim());
const digest = v => sha256(stable(v));
const source = p => p.endsWith('.mjs') && !/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.mjs$/i.test(p);
const text = b => {
  const s = b.toString('utf8');
  if (s.includes('\0') || !Buffer.from(s).equals(b)) throw new Error('Only UTF-8 text is supported.');
  return s;
};

export function repository(repo) {
  const env = { ...scrubEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = findBin('git', env);
  if (!git || !path.isAbsolute(git)) throw new Error('Git must be on PATH.');
  function run(args, input, index) {
    return execFileSync(git, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.splitIndex=false', '--no-pager', ...args], {
      env: index ? { ...env, GIT_INDEX_FILE: index } : env, cwd: repo, input,
      timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: 'pipe',
    });
  }
  const head = () => text(run(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (path.relative(repo, fs.realpathSync.native(text(run(['rev-parse', '--show-toplevel'])).trim())))
    throw new Error('Use the root of the Git worktree.');
  const tree = ref => {
    const raw = run(['ls-tree', '-rz', '--full-tree', ref]);
    const entries = new TextDecoder('utf8', { fatal: true }).decode(raw).split('\0').filter(Boolean);
    return new Map(entries.map(line => {
      const match = /^100(644|755) blob ([0-9a-f]+)\t([^\r\n\t]+)$/.exec(line);
      if (!match) throw new Error('Unsupported Git tree. Use regular files without links or submodules.');
      return [match[3], { mode: '100' + match[1], id: match[2] }];
    }));
  };
  function snapshot(request, image) {
    const { promises, files: paths, edit, oldFailures = [], verifyOnly = [] } = request;
    if (!strings(promises) || !promises.length || !strings(paths) || !strings(edit) || !edit.length ||
      !strings(oldFailures) || !edit.every(p => paths.includes(p) && source(p)) ||
      !strings(verifyOnly) || new Set([...paths, ...verifyOnly]).size !== paths.length + verifyOnly.length ||
      Object.keys(request).some(k => !['promises','files','edit','oldFailures','verifyOnly'].includes(k))) {
      throw new Error('Expected promises, files, edit (existing .mjs sources) and optional oldFailures.');
    }
    const base = head();
    const entries = tree(base);
    const tests = [...entries.keys()].filter(p => p.endsWith('.test.mjs'));
    const inputs = [...paths, ...verifyOnly];
    const missing = tests.filter(p => !inputs.includes(p));
    if (missing.length) throw new Error('Include all frozen tests in files: ' + missing.join(', '));
    const omitted = [...entries.keys()].filter(p => !inputs.includes(p));
    if (omitted.length) throw new Error('List all tracked files in files or verifyOnly. Missing ' + omitted.slice(0, 10).join(', '));
    let bytes = 0;
    const files = Object.fromEntries(inputs.map(p => {
      if (!entries.has(p)) throw new Error('Missing committed file: ' + p);
      const data = run(['cat-file', 'blob', entries.get(p).id]);
      bytes += data.length;
      if (paths.includes(p) && bytes > 256 * 1024) throw new Error('Text-only fix exceeds the 256 KiB input limit.');
      if (bytes > 8 * 1024 * 1024) throw new Error('Verification snapshot exceeds 8 MiB.');
      return [p, text(data)];
    }));
    validateFiles(files);
    // Check the local author before a failed commit could waste subscription time.
    run(['var', 'GIT_AUTHOR_IDENT']);
    run(['var', 'GIT_COMMITTER_IDENT']);
    const plan = { base, image, request, content: digest(files) };
    return { ...plan, files, tests, approval: digest(plan) };
  }
  function branch({ base, files }, dir, id, changes, probes) {
    if (!/^[a-z0-9-]+$/.test(id) || head() !== base) throw new Error('Invalid ID or changed HEAD. Recheck the new base.');
    const original = tree(base);
    const occupied = new Set([...original.keys()].map(p => p.toLowerCase()));
    for (const p of probes) {
      if (occupied.has(p.path.toLowerCase())) throw new Error('Refusing to replace an existing test.');
      occupied.add(p.path.toLowerCase());
    }
    const additions = { ...changes, ...Object.fromEntries(probes.map(p => [p.path, p.source])) };
    validateFiles({ ...files, ...additions });
    const index = path.join(dir, 'index');
    if (fs.existsSync(index)) throw new Error('Expected an unused index.');
    run(['read-tree', base], undefined, index);
    const expected = new Map(original);
    const updates = Object.entries(additions).map(([file, body]) => {
      const mode = original.get(file)?.mode ?? '100644';
      const blob = text(run(['hash-object', '-w', '--stdin'], body)).trim();
      expected.set(file, { mode, id: blob });
      return mode + ' ' + blob + '\t' + file + '\0';
    });
    run(['update-index', '-z', '--index-info'], updates.join(''), index);
    const hash = text(run(['write-tree'], undefined, index)).trim();
    if (stable(Object.fromEntries(tree(hash))) !== stable(Object.fromEntries(expected))) {
      throw new Error('Candidate tree differs from checked files.');
    }
    const commit = text(run(['commit-tree', hash, '-p', base, '-m', 'Restore approved behavior with regression tests (' + id + ')'])).trim();
    const name = 'codex/' + id;
    run(['update-ref', '--stdin'], 'start\nverify HEAD ' + base + '\ncreate refs/heads/' + name + ' ' + commit + '\nprepare\ncommit\n');
    return { name, base, commit, tree: hash };
  }
  return { head, snapshot, branch };
}
