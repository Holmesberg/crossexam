// A refactor that passes its own tests and still charges customers twice.
// Builds a throwaway repository, runs the refactor's own tests, then runs the real `preserve` workflow.
// The "refactor" is scripted, not written by a model. Needs a running Docker; starts no agents and costs nothing.
//
//   node examples/preserve-demo/demo.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../bin/crossexam.mjs', import.meta.url));
const images = { image: 'node:22-alpine', databaseImage: 'postgres:17-alpine' };
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-demo-')));
const repo = path.join(root, 'shop');
const state = path.join(root, 'state');

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const run = (bin, args, cwd = repo) => {
  const result = spawnSync(bin, args, { cwd, env, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  return result;
};
const must = (bin, args, cwd) => {
  const result = run(bin, args, cwd);
  if (result.status !== 0) throw new Error(`${bin} ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
};
const write = (name, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), text);
};
const commit = (message) => {
  must('git', ['add', '.']);
  must('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message]);
  return must('git', ['rev-parse', 'HEAD']);
};

try {
  if (run('docker', ['version'], root).status !== 0) throw new Error('Start Docker first; preserve runs both versions in containers.');
  for (const image of Object.values(images)) {
    if (run('docker', ['image', 'inspect', image], root).status === 0) continue;
    console.log(`Downloading ${image} once...`);
    must('docker', ['pull', image], root);
  }
  fs.mkdirSync(repo);
  must('git', ['init', '-q']);

  // Before: a payment that is retried with the same key is charged once.
  write('src/charge.mjs', `export function createLedger() {
  const charges = new Map();
  return {
    charge({ key, customer, cents }) {
      if (charges.has(key)) return charges.get(key);
      const charge = { customer, cents };
      charges.set(key, charge);
      return charge;
    },
    total: (customer) => [...charges.values()].filter((c) => c.customer === customer).reduce((sum, c) => sum + c.cents, 0),
  };
}
`);
  write('tests/charge.test.mjs', `import assert from 'node:assert/strict';
import test from 'node:test';
import { createLedger } from '../src/charge.mjs';

test('a payment is charged', () => {
  const ledger = createLedger();
  ledger.charge({ key: 'order-1', customer: 'ada', cents: 4900 });
  assert.equal(ledger.total('ada'), 4900);
});

test('a retried payment charges the customer once', () => {
  const ledger = createLedger();
  const payment = { key: 'order-1', customer: 'ada', cents: 4900 };
  ledger.charge(payment);
  ledger.charge(payment);
  assert.equal(ledger.total('ada'), 4900);
});
`);
  write('pack.json', JSON.stringify({
    appDir: '.', root: '/app', paths: ['src', 'tests'], frozen: ['tests'], same: [], imports: [], tests: ['tests/charge.test.mjs'],
    concurrency: 1, timeoutSeconds: 60, environment: {}, databaseArgs: [], writable: [],
  }, null, 2));
  const baseline = commit('charge customers');

  // After: "simplify the ledger". The key is gone, and the test that cared about it was updated to match.
  write('src/charge.mjs', `export function createLedger() {
  const charges = [];
  return {
    charge({ customer, cents }) {
      charges.push({ customer, cents });
      return charges.at(-1);
    },
    total: (customer) => charges.filter((c) => c.customer === customer).reduce((sum, c) => sum + c.cents, 0),
  };
}
`);
  write('tests/charge.test.mjs', fs.readFileSync(path.join(repo, 'tests/charge.test.mjs'), 'utf8')
    .replace('a retried payment charges the customer once', 'repeated payments are recorded')
    .replace(/4900\);\n\}\);\n$/, '9800);\n});\n'));
  const candidate = commit('simplify the ledger');

  console.log('1. The refactor, judged by its own tests\n');
  const own = run(process.execPath, ['--test', '--test-reporter=tap', 'tests/charge.test.mjs']);
  for (const line of own.stdout.split('\n')) if (/^(ok|not ok|# pass|# fail) /.test(line)) console.log('   ' + line);

  console.log('\n2. The same refactor, judged by the tests from before it\n');
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ preserve: { ...images, stateRoot: state, protected: { paths: [], ports: [], prefixes: [] } } }));
  const result = run(process.execPath, [cli, 'run', 'preserve', '--repo', repo, '--baseline', baseline, '--candidate', candidate,
    '--pack', 'pack.json', '--profile', profile, '--state', state], root);
  const runs = fs.existsSync(path.join(state, 'runs')) ? fs.readdirSync(path.join(state, 'runs')) : [];
  const report = runs.length ? path.join(state, 'runs', runs[0], 'preservation.md') : '';
  if (!fs.existsSync(report)) throw new Error(`preserve did not finish:\n${result.stdout}${result.stderr}`);
  console.log(fs.readFileSync(report, 'utf8').trim().replace(/^/gm, '   '));
  console.log(`\n   exit code ${result.status}: ${result.status === 3 ? 'stopped for your approval' : 'unexpected'}`);
  process.exitCode = own.status === 0 && result.status === 3 ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
