// A public two-file fixture. No model calls and no code from the target is run here.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scrubEnv } from '../../src/util.mjs';

if (!process.argv[2]) throw new Error('Name a new directory for the demo.');
const cwd = resolve(process.argv[2]);
mkdirSync(cwd);
mkdirSync(resolve(cwd, 'test'));
const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
  { cwd, env: scrubEnv(), windowsHide: true });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'CrossExam demo');
git('config', 'user.email', 'demo@example.invalid');
git('config', 'core.autocrlf', 'false');
writeFileSync(resolve(cwd, 'calendar.mjs'), `export function overlaps([startA, endA], [startB, endB]) {
  return startA <= endB && startB <= endA;
}
`);
writeFileSync(resolve(cwd, 'test/calendar.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { overlaps } from '../calendar.mjs';

test('shared time', () => assert.equal(overlaps([2, 4], [3, 6]), true));
test('gap', () => assert.equal(overlaps([2, 4], [5, 6]), false));
`);
git('add', 'calendar.mjs', 'test/calendar.test.mjs');
git('commit', '-qm', 'Calendar example');
console.log(cwd);
