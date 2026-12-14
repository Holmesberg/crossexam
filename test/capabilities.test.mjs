import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { coverageReport, isDeclared, matchesGlob, renderCoverage, touched, validateManifest } from '../src/capabilities.mjs';

const cli = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'bin', 'crossexam.mjs');

const good = () => ({
  capabilities: [
    { id: 'login', name: 'Sign in', coverage: 'executable', status: 'intended', checks: [{ file: 'test/login.test.js', pattern: 'signs in' }], paths: ['src/auth/**'], upgradeRisk: 'high', dependsOn: [] },
    { id: 'export', name: 'Export', coverage: 'executable', status: 'known-defect', issue: '#12', checks: [{ file: 'test/export.test.js' }], paths: ['src/export/*.js'], dependsOn: ['login'] },
    { id: 'notes', name: 'Notes', coverage: 'documentation', status: 'unverified', paths: ['docs/notes.md'] },
    { id: 'theme', name: 'Theme', coverage: 'none', status: 'intended' },
  ],
});
const withItem = (change) => ({ capabilities: [{ ...good().capabilities[0], ...change }] });
const errorsOf = (manifest) => validateManifest(manifest).join('\n');

test('a good manifest has no errors', () => assert.deepEqual(validateManifest(good()), []));

test('bad manifests are rejected with clear messages', () => {
  assert.match(errorsOf(null), /must be an object/);
  assert.match(errorsOf({ capabilities: [], extra: 1 }), /Unknown top-level field "extra"/);
  assert.match(errorsOf({}), /needs a "capabilities" list/);
  assert.match(errorsOf(withItem({ colour: 'red' })), /unknown field "colour"/);
  assert.match(errorsOf(withItem({ coverage: 'full' })), /"coverage" must be one of/);
  assert.match(errorsOf(withItem({ status: 'preserved' })), /"status" must be one of/);
  assert.match(errorsOf(withItem({ status: undefined })), /"status" must be one of/);
  assert.match(errorsOf(withItem({ upgradeRisk: 'huge' })), /"upgradeRisk" must be one of/);
  assert.match(errorsOf(withItem({ checks: [{ file: 'a.js', extra: 1 }] })), /unknown field "extra"/);
  assert.match(errorsOf(withItem({ checks: [{ pattern: 'x' }] })), /needs a non-empty "file"/);
  assert.match(errorsOf(withItem({ paths: 'src/**' })), /"paths" must be a list/);
  assert.match(errorsOf(withItem({ issue: '#3' })), /belongs only to a known-defect/);
});

test('duplicate ids, missing dependencies, empty executable checks and a known-defect without an issue are rejected', () => {
  const twice = good();
  twice.capabilities.push({ ...twice.capabilities[0] });
  assert.match(errorsOf(twice), /"login"\): duplicate id/);
  assert.match(errorsOf(withItem({ dependsOn: ['ghost'] })), /dependsOn names "ghost"/);
  assert.match(errorsOf(withItem({ checks: [] })), /executable coverage needs at least one check/);
  assert.match(errorsOf(withItem({ checks: undefined })), /executable coverage needs at least one check/);
  assert.match(errorsOf(withItem({ status: 'known-defect' })), /must name its "issue"/);
  assert.match(errorsOf(withItem({ status: 'known-defect', issue: ' ' })), /must name its "issue"/);
  assert.equal(validateManifest(withItem({ status: 'known-defect', issue: 'https://example.test/issues/1' })).length, 0);
});

test('only an intended capability with executable checks is declared', () => {
  const [login, exported, notes, theme] = good().capabilities;
  assert.deepEqual([login, exported, notes, theme].map(isDeclared), [true, false, false, false]);
  assert.equal(isDeclared({ ...login, status: 'unverified' }), false);
  assert.equal(isDeclared({ ...login, coverage: 'source' }), false);
});

test('the coverage table and summary are right', () => {
  const report = coverageReport(good());
  assert.deepEqual(report.rows.map((row) => [row.id, row.checks, row.declared]), [['login', 1, true], ['export', 1, false], ['notes', 0, false], ['theme', 0, false]]);
  assert.equal(report.summary.declared, 1);
  assert.deepEqual(report.summary.status, { intended: 2, 'known-defect': 1, unverified: 1 });
  const out = renderCoverage(report);
  assert.match(out, /^capability\s+coverage\s+status\s+checks\s+declared/);
  assert.match(out, /export\s+executable\s+known-defect \(#12\)\s+1\s+no/);
  assert.match(out, /login\s+executable\s+intended\s+1\s+yes/);
  assert.match(out, /4 capabilities, 1 declared/);
  assert.match(out, /never counted as declared/);
});

test('globs: **, *, ? and Windows separators', () => {
  assert.ok(matchesGlob('src/**', 'src/a/b/c.js'));
  assert.ok(matchesGlob('src/**/c.js', 'src/c.js'));
  assert.ok(matchesGlob('src/**/c.js', 'src/a/b/c.js'));
  assert.ok(!matchesGlob('src/**/c.js', 'src/a/b/d.js'));
  assert.ok(matchesGlob('src/*.js', 'src/a.js'));
  assert.ok(!matchesGlob('src/*.js', 'src/a/b.js'));
  assert.ok(matchesGlob('a/?.js', 'a/b.js'));
  assert.ok(!matchesGlob('a/?.js', 'a/bc.js'));
  assert.ok(!matchesGlob('a/?.js', 'a//.js'));
  assert.ok(matchesGlob('src/a.js', 'src\\a.js'));
  assert.ok(matchesGlob('src\\**', 'src\\a\\b.js'));
  assert.ok(matchesGlob('src/a.js', './src/a.js'));
  assert.ok(!matchesGlob('src/a.js', 'src/axjs'));
  assert.ok(!matchesGlob('src/a.js', 'SRC/a.js'));
});

test('touched names the capabilities whose paths match a changed file', () => {
  const ids = (files) => touched(good(), files).map((capability) => capability.id);
  assert.deepEqual(ids(['src\\auth\\token.js']), ['login']);
  assert.deepEqual(ids(['src/export/csv.js', 'docs/notes.md']), ['export', 'notes']);
  assert.deepEqual(ids(['src/export/deep/csv.js', 'README.md']), []);
  assert.deepEqual(ids([]), []);
});

test('crossexam coverage prints the table, is read-only, and fails on an invalid manifest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-cap-'));
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const file = path.join(dir, 'capabilities.json');
  fs.writeFileSync(file, JSON.stringify(good()));
  const before = fs.readdirSync(dir);
  const ok = run('coverage', file);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /4 capabilities, 1 declared/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.match(ok.out, /No check was run/);
  const absent = run('coverage', file, '--cwd', dir);
  assert.equal(absent.code, 1);
  assert.match(absent.out, /Check files not found: /);
  fs.writeFileSync(file, JSON.stringify(withItem({ coverage: 'executable', checks: [{ file: 'a.mjs', pattern: '[' }] })));
  assert.match(run('coverage', file).err, /invalid "pattern": \[/);
  fs.writeFileSync(file, JSON.stringify(withItem({ coverage: 'executable', checks: [] })));
  const bad = run('coverage', file);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /executable coverage needs at least one check/);
  assert.equal(run('coverage').code, 1);
  assert.equal(run('coverage', path.join(dir, 'missing.json')).code, 1);
});
