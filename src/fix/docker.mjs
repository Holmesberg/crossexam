import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fixedLane } from '../lanes/fixed.mjs';
import { bind, localDocker, okay } from '../sandbox.mjs';
import { exitExplained, parseResults } from '../results.mjs';
import { relativeFile, resolvedPath } from '../verify-policy.mjs';
import { fileHash, sha256, stable, writeJson } from '../util.mjs';

export function validateFiles(files) {
  const destinations = new Set();
  for (const [name, content] of Object.entries(files)) {
    relativeFile(name, 'input file');
    const key = name.toLowerCase();
    if (typeof content !== 'string' || !/^[a-z0-9._/-]+$/i.test(name) || destinations.has(key)
      || key.split('/').some((s) => s.startsWith('-') || s.endsWith('.')
        || /^(?:\.git|\.crossexam|\.ssh|\.aws|\.codex|\.claude|node_modules)$/.test(s)
        || /^(?:com\d|lpt\d|aux|nul|prn|con)(?:\.|$)/.test(s))) {
      throw new Error('Unsafe or duplicate input file: ' + name);
    }
    destinations.add(key);
  }
}

// The container has its own deadline even if the driving process disappears.
// Only the reporter sees the test stream. Bound the supervisor output as well.
const supervise = String.raw`
const deadline = Date.now() + Number(process.argv[1]);
for (const name of JSON.parse(process.argv[2])) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) process.exit(124);
  const syntax = require('node:child_process').spawnSync(process.execPath, ['--check', './' + name],
    { timeout: remaining, stdio: 'ignore' });
  if (syntax.status !== 0) process.exit(65);
}
const child = require('node:child_process').spawn(process.execPath, [
  '--test', '--test-concurrency=2', '--test-reporter=file:///cx/fix/reporter.mjs', ...process.argv.slice(3),
]);
const timer = setTimeout(() => process.exit(124), Math.max(1, deadline - Date.now()));
let left = 1024 * 1024;
for (const name of ['stdout', 'stderr']) child[name].on('data', data => {
  if ((left -= data.length) < 0) process.exit(70);
  process[name].write(data);
});
child.on('close', code => { clearTimeout(timer); process.exitCode = code ?? 125; });
`;

const canary = `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
test('sandbox', () => {
  assert.equal(process.platform, 'linux');
  assert.ok(Number(process.versions.node.split('.')[0]) >= 20);
  assert.notEqual(process.getuid(), 0);
  const limit = name => fs.readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim();
  const v2 = fs.existsSync('/sys/fs/cgroup/cgroup.controllers');
  assert.equal(Number(limit(v2 ? 'memory.max' : 'memory/memory.limit_in_bytes')), 512 * 1024 * 1024);
  assert.equal(Number(limit(v2 ? 'pids.max' : 'pids/pids.max')), 96);
  const [quota, period] = v2 ? limit('cpu.max').split(' ') : [limit('cpu/cpu.cfs_quota_us'), limit('cpu/cpu.cfs_period_us')];
  assert.equal(Number(quota) / Number(period), 1);
  assert.ok(Object.values(os.networkInterfaces()).flat().every(n => n.internal));
  assert.throws(() => fs.writeFileSync('/app/test/canary.test.mjs', 'x'), { code: 'EROFS' });
  assert.throws(() => fs.writeFileSync('/cx/fix/reporter.mjs', 'x'), { code: 'EROFS' });
  assert.equal(fs.existsSync('/var/run/docker.sock'), false);
});`;

function stage(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, { flag: 'wx' });
    // The bind starts below our private mkdtemp. UID 65534 needs read access
    // inside that bind even when the caller's umask is 077.
    if (process.platform !== 'win32') {
      fs.chmodSync(target, 0o644);
      for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
        fs.chmodSync(dir, 0o755);
        if (dir === root) break;
      }
    }
  }
}

export async function createVerifier({ image, dir, timeoutMs = 120000 }) {
  if (typeof image !== 'string' || !/^[a-z0-9][a-z0-9._/:@-]*$/i.test(image)) throw new Error('Specify a local Docker image.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) throw new Error('Invalid verifier time limit.');
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(resolvedPath(dir), 'checks-'));
  if (/[",\r\n]/.test(root)) throw new Error('Unsupported Docker scratch path.');
  const lane = fixedLane();
  const cli = lane.command('docker', []).bin;
  const cliHash = fileHash(cli);
  const { docker, imageId } = localDocker({ dir: root, invoke: (_, args, options) => {
    if (fileHash(cli) !== cliHash) throw new Error('Docker CLI changed during verification.');
    return lane.run({ bin: cli, args }, { cwd: root, timeoutMs: 15000, ...options });
  } });
  const id = await imageId(image);
  const inspect = await docker(['image', 'inspect', '--format', '{{.Os}} {{if .Config.Volumes}}volumes{{else}}plain{{end}}', id]);
  if (!okay(inspect) || inspect.stdout.trim() !== 'linux plain') {
    throw new Error('Verification needs a local Linux Node image with no image-defined volumes.');
  }
  const runner = path.join(root, 'runner');
  const harness = Object.fromEntries(['fix/reporter.mjs', 'reporters/node-test.mjs', 'redact.mjs']
    .map((name) => [name, fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')]));
  stage(runner, harness);
  const reporterHash = sha256(stable(harness));

  async function run({ files, tests, syntax = [] }) {
    validateFiles(files);
    if (!syntax.every(file => Object.hasOwn(files, file) && file.endsWith('.mjs')))
      throw new Error('Invalid syntax check target.');
    for (const [file, content] of Object.entries(harness)) {
      const staged = path.join(runner, file);
      if (!fs.lstatSync(staged).isFile() || fileHash(staged) !== sha256(content)) throw new Error('Verifier reporter changed.');
    }
    if (!tests.length || !tests.every((file) => Object.hasOwn(files, file) && file.endsWith('.test.mjs'))) {
      throw new Error('Missing or unsupported Node test file.');
    }
    const name = 'crossexam-fix-' + randomBytes(12).toString('hex');
    const receipt = path.join(root, name + '.json');
    const folder = path.join(root, name);
    const cid = folder + '.cid';
    const meta = { name, image: id, cliHash, reporterHash, snapshot: sha256(stable(files)), tests, syntax, timeoutMs };
    writeJson(receipt, { ...meta, status: 'starting' });
    try {
      stage(folder, files);
      const result = await docker([
        'run', '--rm', '--pull', 'never', '--name', name, '--cidfile', cid, '--init',
        '--network', 'none', '--log-driver', 'none', '--no-healthcheck', '--read-only',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '65534:65534',
        '--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--pids-limit', '96',
        '--shm-size', '8m', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
        '--env', 'HOME=/tmp', '--env', 'NODE_OPTIONS=', '--env', 'NODE_PATH=',
        ...bind(folder, '/app', true), ...bind(runner, '/cx', true), '--workdir', '/app',
        '--entrypoint', 'node', id, '-e', supervise, String(timeoutMs), JSON.stringify(syntax), ...tests.map((file) => './' + file),
      ], { timeoutMs: timeoutMs + 15000 });
      const { stdout, stderr, ...status } = result;
      writeJson(receipt, { ...meta, ...status, status: 'unverified', stdoutHash: sha256(stdout), stderrHash: sha256(stderr) });
      if (result.timedOut || result.error || result.signal || result.truncated || ![0, 1].includes(result.code)) {
        if (fs.existsSync(cid)) {
          const container = fs.readFileSync(cid, 'utf8').trim();
          if (/^[a-f0-9]{64}$/.test(container)) await docker(['rm', '--force', container]);
        }
        if (result.code === 65) throw new Error('Changed source failed syntax validation. See ' + receipt);
        throw new Error('Interrupted Docker test run (' + (result.error || result.code) + '). See ' + receipt);
      }
      const parsed = parseResults(stdout);
      // Node reports a suite whose own body or hook failed, but it can still exit with 0.
      const explained = [parsed, { ...parsed, suites: [] }].some((r) => exitExplained(result.code, r));
      if (!explained || stable([...tests].sort()) !== stable(parsed.files)) {
        throw new Error('Incomplete or inconsistent test results. See ' + receipt);
      }
      writeJson(receipt, { ...meta, ...status, status: 'observed', parsed });
      return { ...parsed, code: result.code, receipt };
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }

  const probe = 'test/canary.test.mjs';
  const check = await run({ files: { [probe]: canary }, tests: [probe] });
  if (check.code !== 0 || check.tests.length !== 1 || check.tests[0].outcome !== 'passed') {
    throw new Error('Docker isolation check failed. See ' + check.receipt);
  }
  return { image: id, run };
}
