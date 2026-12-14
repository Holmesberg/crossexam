import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.argv.length < 3) process.exit(0);
const [control, host, socket, ...args] = process.argv.slice(2);
assert.equal(host, '--host');
assert.match(socket, /^(?:npipe|unix):/);
const option = (flag) => args[args.indexOf(flag) + 1];
const mode = fs.readFileSync(path.join(control, 'mode'), 'utf8');
const name = option('--name');
const env = { ...process.env };
for (const [i, arg] of args.entries()) {
  if (arg !== '--env') continue;
  const [key, ...value] = args[i + 1].split('=');
  env[key] = value.join('=');
}
fs.appendFileSync(path.join(control, 'calls'), JSON.stringify(args.map((arg) => arg.replace(/^(?:TEST_DATABASE_URL|POSTGRES_PASSWORD)=.*/, 'hidden'))) + '\n');
if (args[0] === 'image') console.log('sha256:' + (args.at(-1) === 'db' ? 'b' : 'a').repeat(64));
if (args[0] === 'run' && args.includes('--detach')) fs.writeFileSync(path.join(control, name), '{}', { flag: 'wx' });
if (args[0] !== 'run' || !args.includes('--entrypoint')) process.exit(0);

const argv = args.slice(args.indexOf('--entrypoint') + 3);
assert.equal(option('--entrypoint'), 'node');
assert.equal(option('--pull'), 'never');
assert.equal(option('--security-opt'), 'no-new-privileges');
assert.equal(option('--cap-drop'), 'ALL');
assert.ok(args.includes('--read-only'));
const seed = name.endsWith('-seed');
if (seed || argv.includes('--test')) {
  const database = new URL(env.TEST_DATABASE_URL).hostname;
  assert.equal(database, name.replace(/(tests|seed)$/, 'db'));
  assert.equal(option('--network'), database.replace(/db$/, 'net'));
  env.TEST_DB_FILE = path.join(control, database);
  assert.ok(fs.existsSync(env.TEST_DB_FILE));
} else assert.equal(option('--network'), 'none');
if (seed) {
  assert.equal(JSON.parse(fs.readFileSync('resources.json')).names.seed, name);
  assert.ok(JSON.parse(fs.readFileSync('in-flight.json')).command.args.includes(name));
  assert.ok(args.includes('/project/.local:rw,exec,mode=1777'));
  assert.ok(!args.some((arg) => arg.includes('target=/crossexam/')));
}
if (argv[0] === '-e') {
  assert.equal(argv[2], '/project/lock');
  argv[2] = path.join(control, 'image-lock');
  process.exit(spawnSync(process.execPath, argv, { stdio: 'inherit' }).status ?? 1);
}

const cwd = fs.mkdtempSync(path.join(control, 'mounts-'));
const root = option('--workdir');
assert.equal(root, '/project');
let reporter, output;
for (const arg of args.filter((a) => a.startsWith('type=bind'))) {
  const [, source, target, readonly] = /^type=bind,source=(.*),target=([^,]+)(,readonly)?$/.exec(arg);
  if (target === '/crossexam/results') {
    assert.ok(!readonly);
    output = source;
  } else if (target === '/crossexam/reporter') {
    assert.ok(readonly);
    reporter = source;
  } else {
    assert.ok(target.startsWith(root + '/'));
    assert.equal(Boolean(readonly), seed || argv.includes('--test') || target !== '/project/dist');
    fs.cpSync(source, path.join(cwd, target.slice(root.length)), { recursive: true });
  }
}
if (argv.includes('--test')) {
  if (mode === 'missing') argv.splice(argv.indexOf('./tests/a.mjs'), 1);
  const both = ['tests/a.mjs', 'tests/b.mjs'];
  const [files, source] = { silent: [['tests/a.mjs'], ''], skipped: [both, "import test from 'node:test'; test.skip('later');"] }[mode] ?? [[]];
  for (const file of files) fs.writeFileSync(path.join(cwd, file), source);
  for (const [i, arg] of argv.entries()) {
    if (arg.startsWith('--test-reporter=')) argv[i] = arg.replace('file:///crossexam/reporter', pathToFileURL(reporter).href);
    if (arg.startsWith('--test-reporter-destination=')) argv[i] = arg.replace('/crossexam/results', output);
  }
}
const child = spawnSync(process.execPath, argv, { cwd, env, stdio: 'inherit' });
if (!output && !seed && child.status === 0) {
  const dest = args.find((a) => a.endsWith(',target=/project/dist')).split(',')[1].slice(7);
  fs.cpSync(path.join(cwd, 'dist'), dest, { recursive: true });
}
if (output && name.includes('candidate')) {
  const file = path.join(output, 'tests.jsonl');
  if (mode === 'truncate') fs.truncateSync(file, fs.statSync(file).size - 1);
  if (mode === 'omit' && name.includes('candidate-1')) {
    const end = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
    for (const key in end.totals) end.totals[key] = 0;
    fs.writeFileSync(file, JSON.stringify(end) + '\n');
  }
}
if (output && name.includes('candidate') && mode.startsWith('exit-')) process.exit(Number(mode.slice(5)));
process.exit(child.status ?? 1);
