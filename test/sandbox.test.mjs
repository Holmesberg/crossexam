import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixedLane } from '../src/lanes/fixed.mjs';
import { assertReconciled, createSandbox } from '../src/sandbox.mjs';
import { cleanGit, exportCandidate } from '../src/verify-source.mjs';

function temporary(t) {
  fs.mkdirSync('.crossexam', { recursive: true });
  const dir = fs.mkdtempSync(path.resolve('.crossexam/sandbox-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(t) {
  const dir = temporary(t);
  const repo = path.join(dir, 'repo');
  const source = path.join(dir, 'source');
  fs.mkdirSync(repo);
  const git = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8', env: { ...process.env, ...cleanGit } });
  git(['init', '--quiet']);
  // Create the link in the index so the fixture needs no host symlink privileges.
  const blob = git(['hash-object', '-w', '--stdin'], 'content').trim();
  const files = ['app/main.js', 'app/lib/helper.js', 'app-extra/file', 'case[1].js', 'case1.js', 'other/file'];
  git(['update-index', '--index-info'], [
    ...files.map((file) => `100644 ${blob}\t${file}\n`), `120000 ${blob}\tother/link\n`,
  ].join(''));
  const tree = git(['write-tree']).trim();
  const author = 'Test <test@example.invalid> 1700000000 +0000';
  const commit = git(['hash-object', '-t', 'commit', '-w', '--stdin'], `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`).trim();
  const tar = (args) => execFileSync('tar', args, { cwd: dir });
  const copy = (paths, reverts = []) => exportCandidate({ dir, repo, source, git, tar, paths, candidate: { commit, tree, reverts } });
  return { copy, source, commit };
}

test('a limited export checks and archives only the declared directory and literal file', async (t) => {
  const { copy, source } = repository(t);
  await assert.rejects(copy(), /unsupported Git tree entry/);
  await copy(['app', 'case[1].js']);
  const entries = fs.readdirSync(source, { recursive: true }).map((file) => file.split(path.sep).join('/')).sort();
  assert.deepEqual(entries, ['app', 'app/lib', 'app/lib/helper.js', 'app/main.js', 'case[1].js']);
});

test('a limited export still rejects links inside a declared directory', async (t) => {
  const { copy } = repository(t);
  await assert.rejects(copy(['other']), /unsupported Git tree entry/);
});

test('every export path must be valid and match the commit, even alongside a valid path', async (t) => {
  const { copy, commit } = repository(t);
  await assert.rejects(copy(['app', 'app/missing']), /No files in commit .*app\/missing/);
  await assert.rejects(copy(['app', '../x']), /Invalid candidate path: \.\.\/x/);
  await assert.rejects(copy([]), /at least one candidate path/);
  await assert.rejects(copy(['app'], [{ commit, parent: commit }]), /Cannot combine candidate paths with reverts/);
});

function setup(t) {
  const dir = temporary(t);
  const fixture = fileURLToPath(new URL('./fixtures/fake-docker.mjs', import.meta.url));
  const lane = fixedLane({ docker: [process.execPath, fixture, dir] });
  fs.writeFileSync(path.join(dir, 'mode'), 'pass');
  const source = path.join(dir, 'source');
  const witnessDir = path.join(dir, 'witness');
  fs.mkdirSync(source);
  fs.mkdirSync(witnessDir);
  const names = { network: 'crossexam-net', database: 'crossexam-db', browser: 'crossexam-browser' };
  const invoke = (tool, args, options) => lane.run(lane.command(tool, args), { cwd: dir, ...options });
  const calls = () => fs.readFileSync(path.join(dir, 'docker.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  const options = { names, source, witnessDir, password: 'synthetic', port: 44990, appDir: '.', entry: 'test.ts',
    timeoutMs: 5000, label: 'Test failed' };
  return { dir, invoke, options, calls };
}

test('database arguments follow the image and loader imports are positional Node arguments', async (t) => {
  const { dir, invoke, options, calls } = setup(t);
  const sandbox = createSandbox({ dir, invoke });
  const image = await sandbox.imageId('example-browser');
  const databaseImage = await sandbox.imageId('postgres:17');
  await sandbox.run({ ...options, image, databaseImage, databaseArgs: ['-c', 'max_connections=400'],
    imports: ['@example/loader', 'tsx'], testName: 'two words' }, (test) => assert.match(test.stdout, /pass 1/));
  const all = calls();
  const [database, browser] = all.filter((args) => args[0] === 'run');
  assert.deepEqual(database.slice(-3), [`sha256:${'b'.repeat(64)}`, '-c', 'max_connections=400']);
  const script = browser.indexOf('-c') + 1;
  assert.match(browser[script], /shift 3\nexec node "\$@"\n$/);
  assert.doesNotMatch(browser[script], /@example|tsx/);
  assert.deepEqual(browser.slice(script + 1), ['crossexam', '.', 'no-build', 'test.ts', '--import', '@example/loader',
    '--import', 'tsx', '--test', '--test-reporter=spec', '--test-name-pattern', 'two words', './test.ts']);
  assert.deepEqual(all.slice(-2), [['rm', '--force', options.names.database], ['network', 'rm', options.names.network]]);
  assert.equal(fs.existsSync(path.join(dir, 'resources.json')), false);
});

test('the network and the test container keep every isolation flag', async (t) => {
  const { dir, invoke, options, calls } = setup(t);
  await createSandbox({ dir, invoke }).run({ ...options, image: 'image', databaseImage: 'database' }, () => {});
  const has = (args, ...expected) => assert.ok(args.some((_, i) => expected.every((value, j) => args[i + j] === value)), expected.join(' '));
  const all = calls();
  const network = all.find((args) => args[0] === 'network' && args[1] === 'create');
  for (const flag of ['--internal', '--ipv6=false', 'com.docker.network.bridge.gateway_mode_ipv4=isolated']) has(network, flag);
  const [database, browser] = all.filter((args) => args[0] === 'run');
  for (const args of [database, browser]) {
    has(args, '--pull', 'never');
    has(args, '--network', options.names.network);
    assert.ok(!args.some((arg) => /^(?:-p|-P|--publish(?:-all)?|--privileged)(?:=|$)/.test(arg)));
  }
  for (const flag of [['--read-only'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges']]) has(browser, ...flag);
});

test('verify hashes every module it imports, so a change to any of them makes its evidence stale', () => {
  const source = fs.readFileSync(new URL('../src/workflows/verify.mjs', import.meta.url), 'utf8');
  const listed = source.slice(source.indexOf('const workflowFiles = ['), source.indexOf('].map('));
  const imported = [...source.matchAll(/^import .* from '(\.[^']+)';$/gm)].map((match) => match[1]);
  assert.ok(imported.includes('../sandbox.mjs'));
  for (const file of imported) assert.ok(listed.includes(`'${file}'`), file);
});

test('invalid loader imports fail before resource creation', async (t) => {
  const { dir, invoke, options } = setup(t);
  const sandbox = createSandbox({ dir, invoke });
  for (const bad of ['../local', 'file:///tmp/x', 'pkg;exit', '--eval', '@scope', 'pkg/../file', '']) {
    await assert.rejects(sandbox.run({ ...options, imports: ['tsx', bad] }), /bare package specifiers/);
  }
  assert.equal(fs.existsSync(path.join(dir, 'docker.ndjson')), false);
});

test('an uncertain database launch blocks cleanup and another run until reconciliation', async (t) => {
  const { dir, invoke, options, calls } = setup(t);
  const pending = path.join(dir, 'in-flight.json');
  const sandbox = createSandbox({ dir, async invoke(tool, args, options) {
    if (args.includes('--detach')) {
      assert.equal(options.uncertain, true);
      fs.writeFileSync(pending, '{}');
      throw new Error('Lost database receipt');
    }
    return invoke(tool, args, options);
  } });
  await assert.rejects(sandbox.run(options), /Lost database receipt/);
  assert.throws(() => assertReconciled(dir), /Reconciliation required.*in-flight\.json/);
  fs.unlinkSync(pending);
  await assert.rejects(sandbox.run(options), /Reconciliation required.*resources\.json/);
  assert.deepEqual(calls().map((args) => args.slice(0, 2)), [['network', 'create']]);
});
