// Opt-in: runs verify and preserve against the local Docker daemon.
// Start it with `npm run test:docker`. It is not part of `npm test`.
// It builds one image from test/docker/Dockerfile (needs the network once, free), uses
// postgres:17-alpine, and removes only what it created. Every resource name below carries the
// prefix crossexam-it-, except the run's own network and containers, which verify names itself and
// which are removed by verify and, as a fallback, by exact name.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { fixedLane } from '../src/lanes/fixed.mjs';
import { createRun, loadRun, runDir } from '../src/store.mjs';
import { readJson, writeJson } from '../src/util.mjs';
import { latestAttempt, verifyEvidence } from '../src/verify-receipts.mjs';
import verify from '../src/workflows/verify.mjs';
import preserve from '../src/workflows/preserve.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const unique = randomBytes(4).toString('hex');
const imageTag = `crossexam-it-image:${unique}`;
const controlName = `crossexam-it-control-${unique}`;
const databaseImage = 'postgres:17-alpine';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function docker(args, timeout = 600000) {
  return new Promise((resolve) => execFile('docker', args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })));
}
const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

test('verify against a real Docker daemon', { timeout: 900000 }, async (t) => {
  const version = await docker(['version', '--format', '{{.Server.Version}}'], 30000);
  assert.equal(version.code, 0, `The Docker daemon is not reachable: ${version.stderr}`);
  console.log(`# Docker server ${version.stdout.trim()} on ${process.platform}`);

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-it-')));
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const volumesBefore = lines((await docker(['volume', 'ls', '-q'])).stdout);
  const created = { names: new Set(), image: false };
  let listener;
  let hostConnections = 0;

  t.after(async () => {
    // Remove only what this test created, by exact name.
    for (const name of [...created.names, controlName]) await docker(['rm', '--force', name]);
    for (const name of created.names) await docker(['network', 'rm', name]);
    if (created.image) await docker(['image', 'rm', imageTag]);
    listener?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await t.test('image and database image are ready', async () => {
    if ((await docker(['image', 'inspect', databaseImage])).code !== 0) {
      const pulled = await docker(['pull', databaseImage]);
      assert.equal(pulled.code, 0, pulled.stderr);
    }
    const built = await docker(['build', '--quiet', '--tag', imageTag, path.join(here, 'docker')]);
    assert.equal(built.code, 0, built.stderr);
    created.image = true;
  });

  // A listener on the host's own LAN address only, not every interface: an isolated container
  // must not be able to reach it.
  const hostAddress = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
  let hostEndpoint = '';
  if (hostAddress) {
    listener = net.createServer((socket) => { hostConnections += 1; socket.destroy(); });
    await new Promise((resolve) => listener.listen(0, hostAddress, resolve));
    hostEndpoint = `${hostAddress}:${listener.address().port}`;
  }

  // Positive control: a plain container on the default network. If it cannot reach the host
  // listener or the internet either, the matching "cannot reach" assertion proves nothing.
  const controlScript = `
    const reach = (host, port) => new Promise((resolve) => {
      const s = require('net').connect({ host, port });
      s.setTimeout(4000, () => { s.destroy(); resolve(false); });
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    (async () => {
      const [host, port] = process.argv[1].split(':');
      console.log(JSON.stringify({ host: host ? await reach(host, Number(port)) : false, internet: await reach('1.1.1.1', 443) }));
    })();`;
  const control = await docker(['run', '--rm', '--pull', 'never', '--name', controlName, '--entrypoint', 'node', imageTag, '-e', controlScript, hostEndpoint]);
  const positive = control.code === 0 ? JSON.parse(control.stdout.trim().split('\n').at(-1)) : { host: false, internet: false };
  console.log(`# Positive control on the default network: host listener ${positive.host}, internet ${positive.internet}`);

  // The synthetic two-file application, in a temporary Git repository.
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => new Promise((resolve, reject) => execFile('git', args, { cwd: repo, encoding: 'utf8' }, (error, out) => (error ? reject(error) : resolve(out.trim()))));
  await git('init', '--quiet');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('config', 'core.autocrlf', 'false');
  for (const file of ['lib.ts', 'journey.test.ts']) fs.copyFileSync(path.join(here, 'docker', 'app', file), path.join(repo, file));
  await git('add', '.');
  await git('commit', '-qm', 'synthetic application');
  const commit = await git('rev-parse', 'HEAD');

  const profile = { verify: {
    stateRoot: state, image: imageTag, databaseImage,
    journeys: { sandbox: {
      appDir: '.', entry: 'journey.test.ts', port: 44990, timeoutSeconds: 120, witnesses: ['consent.png'],
      environment: { TEST_HOST_ENDPOINT: hostEndpoint },
    } },
    protected: { paths: [repo], ports: [4320, 4350], prefixes: [], destinations: [] },
  } };
  const profileFile = path.join(root, 'profile.json');
  writeJson(profileFile, profile);
  const run = createRun(state, { workflow: 'verify', spec: { profileFile, inputs: { repo, candidate: commit, journey: 'sandbox' } } });
  const stateRun = runDir(state, run.id);

  // While verify works, watch the daemon: the network and the containers live only that long.
  const seen = { network: null, database: null, browser: null, names: null, passwordLeak: null };
  let polling = true;
  const watcher = (async () => {
    while (polling) {
      const resources = path.join(stateRun, 'receipts', '000001', 'resources.json');
      if (fs.existsSync(resources)) {
        seen.names ??= readJson(resources, null)?.names ?? null;
        if (seen.names) {
          for (const name of Object.values(seen.names)) created.names.add(name);
          for (const [kind, args] of [['network', ['network', 'inspect', seen.names.network]], ['database', ['inspect', seen.names.database]],
            ['browser', ['inspect', seen.names.browser]]]) {
            if (seen[kind]) continue;
            const result = await docker(args, 15000);
            if (result.code === 0) seen[kind] = JSON.parse(result.stdout)[0];
          }
        }
      }
      await sleep(60);
    }
  })();

  const lane = { fixed: fixedLane() };
  const result = await execute({ state, run: loadRun(state, run.id), workflow: verify, lanes: lane, profile });
  polling = false;
  await watcher;

  await t.test('verify passes and its receipts validate', () => {
    assert.equal(result.state, 'done', result.error);
    assert.equal(result.usage.agentsStarted, 0);
    assert.equal(verifyEvidence(stateRun), null);
    const attempt = latestAttempt(path.join(stateRun, 'receipts'));
    const final = readJson(path.join(attempt, 'result.json'));
    assert.equal(final.result, 'passed');
    assert.ok(final.commands.length >= 8, `${final.commands.length} receipts`);
  });

  const attempt = latestAttempt(path.join(stateRun, 'receipts'));
  const report = () => readJson(path.join(attempt, 'witness', 'report.json'));
  if (process.env.CROSSEXAM_IT_VERBOSE) console.log(JSON.stringify({ network: { Internal: seen.network?.Internal, Options: seen.network?.Options }, journey: report() }, null, 1));

  await t.test('the internal network is created with isolated gateway mode', () => {
    const create = fs.readdirSync(attempt).filter((file) => file.endsWith('.json') && /^\d{3}-docker-/.test(file))
      .map((file) => readJson(path.join(attempt, file))).find((receipt) => receipt.command.args.includes('network') && receipt.command.args.includes('create'));
    assert.ok(create, 'no network create receipt');
    for (const flag of ['--internal', '--ipv6=false', 'com.docker.network.bridge.gateway_mode_ipv4=isolated']) assert.ok(create.command.args.includes(flag), flag);
    assert.equal(create.exitCode, 0);
    assert.ok(seen.network, 'the network was never seen on the daemon');
    assert.equal(seen.network.Internal, true);
    assert.equal(seen.network.EnableIPv6, false);
    assert.equal(seen.network.Options['com.docker.network.bridge.gateway_mode_ipv4'], 'isolated');
    assert.equal(seen.network.Driver, 'bridge');
  });

  await t.test('the containers are locked down and publish no ports', () => {
    assert.ok(seen.database, 'the database container was never seen');
    for (const container of [seen.database, seen.browser].filter(Boolean)) {
      assert.deepEqual(Object.keys(container.NetworkSettings.Networks), [seen.names.network]);
      assert.deepEqual(container.HostConfig.PortBindings ?? {}, {});
      assert.equal(container.HostConfig.Privileged, false);
    }
    if (seen.browser) {
      assert.equal(seen.browser.HostConfig.ReadonlyRootfs, true);
      assert.deepEqual(seen.browser.HostConfig.CapDrop, ['ALL']);
      assert.ok(seen.browser.HostConfig.SecurityOpt.includes('no-new-privileges'));
    } else console.log('# NOT ASSERTED from the daemon: the browser container ended before it could be inspected (the journey report below covers it)');
  });

  await t.test('the container reaches its database by name', () => {
    const journey = report();
    assert.equal(journey.databaseHost, seen.names.database);
    assert.equal(journey.databaseAnswer, 42);
  });

  await t.test('the container cannot reach the internet or the host', () => {
    const journey = report();
    assert.equal(journey.internet.reached, false, JSON.stringify(journey.internet));
    assert.notEqual(journey.internetName, 'RESOLVED');
    assert.equal(journey.defaultRoute, false);
    if (positive.internet) console.log('# positive control reached the internet, so the internet assertion is meaningful');
    else console.log('# NOT PROVEN: the control could not reach the internet either');
    if (hostEndpoint) {
      assert.equal(journey.hostEndpoint.reached, false, JSON.stringify(journey.hostEndpoint));
      assert.equal(hostConnections, positive.host ? 1 : 0, 'the host listener saw a connection from the isolated container');
      if (!positive.host) console.log('# NOT PROVEN: the control could not reach the host listener either');
    } else console.log('# NOT ASSERTED: no host IPv4 address to listen on');
  });

  await t.test('the root file system is read-only, the sandbox is dropped to nothing', () => {
    const journey = report();
    assert.equal(journey.rootWrite, 'EROFS');
    assert.equal(journey.etcWrite, 'EROFS');
    assert.equal(journey.candidateWrite, 'EROFS');
    assert.equal(journey.tmpWrite, 'WRITTEN');
    assert.equal(journey.capEff, '0000000000000000');
    assert.equal(journey.noNewPrivs, '1');
    assert.equal(journey.candidateRead, true);
  });

  await t.test('the bind mounts work and the PNG witness is accepted', () => {
    const final = readJson(path.join(attempt, 'result.json'));
    assert.deepEqual(Object.keys(final.witnesses).map((file) => path.basename(file)), ['consent.png']);
    assert.match(Object.values(final.witnesses)[0], /^[a-f0-9]{64}$/);
    assert.equal(fs.readFileSync(path.join(attempt, 'witness', 'consent.png')).subarray(1, 4).toString(), 'PNG');
  });

  await t.test('every resource is removed and no secret was recorded', async () => {
    assert.equal(fs.existsSync(path.join(attempt, 'resources.json')), false);
    assert.equal(fs.existsSync(path.join(attempt, 'in-flight.json')), false);
    const { names } = seen;
    assert.equal(lines((await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${names.database}`, '--filter', `name=${names.browser}`])).stdout).length, 0);
    assert.equal(lines((await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${names.network}`])).stdout).length, 0);
    const volumesAfter = lines((await docker(['volume', 'ls', '-q'])).stdout);
    assert.deepEqual(volumesAfter.filter((name) => !volumesBefore.includes(name)), []);
    const password = seen.database.Config.Env.find((entry) => entry.startsWith('POSTGRES_PASSWORD='))?.slice('POSTGRES_PASSWORD='.length);
    assert.ok(password && password.length >= 32);
    const everything = fs.readdirSync(attempt, { recursive: true }).filter((file) => /\.(?:json|txt)$/.test(file))
      .map((file) => fs.readFileSync(path.join(attempt, file), 'utf8')).join('\n');
    assert.equal(everything.includes(password), false);
    assert.equal(everything.includes(`:${password}@`), false);
  });

  // Resume and failure, on the same daemon.
  const track = (stateDir, runId, attemptName) => {
    let on = true;
    const done = (async () => {
      while (on) {
        const file = path.join(runDir(stateDir, runId), 'receipts', attemptName, 'resources.json');
        const names = fs.existsSync(file) ? readJson(file, null)?.names : null;
        for (const name of Object.values(names ?? {})) created.names.add(name);
        await sleep(100);
      }
    })();
    return async () => { on = false; await done; };
  };
  const gone = async (names) => {
    assert.equal(lines((await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${names.database}`, '--filter', `name=${names.browser}`])).stdout).length, 0);
    assert.equal(lines((await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${names.network}`])).stdout).length, 0);
  };

  await t.test('resuming reuses the archived copy and runs the real journey again', async () => {
    const stop = track(state, run.id, '000002');
    const again = await execute({ state, run: loadRun(state, run.id), workflow: verify, lanes: lane, profile });
    await stop();
    assert.equal(again.state, 'done', again.error);
    assert.equal(again.output.reusedSource, true);
    assert.equal(verifyEvidence(stateRun), null);
    assert.notEqual(latestAttempt(path.join(stateRun, 'receipts')), attempt);
  });

  await t.test('a failing journey fails the run, keeps its receipts and still removes every resource', async () => {
    const file = path.join(repo, 'journey.test.ts');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("const report: Record<string, unknown> = {};", "const report: Record<string, unknown> = {};\n  assert.equal('planted', 'failure');"));
    await git('commit', '-qam', 'plant a failing assertion');
    const failing = createRun(state, { workflow: 'verify', spec: { profileFile, inputs: { repo, candidate: await git('rev-parse', 'HEAD'), journey: 'sandbox' } } });
    const stop = track(state, failing.id, '000001');
    const outcome = await execute({ state, run: loadRun(state, failing.id), workflow: verify, lanes: lane, profile });
    await stop();
    assert.equal(outcome.state, 'failed');
    assert.match(outcome.error, /Browser journey failed/);
    const directory = latestAttempt(path.join(runDir(state, failing.id), 'receipts'));
    assert.equal(readJson(path.join(directory, 'result.json')).result, 'failed');
    assert.equal(fs.existsSync(path.join(directory, 'resources.json')), false);
    assert.equal(fs.existsSync(path.join(directory, 'in-flight.json')), false);
    assert.match(fs.readFileSync(path.join(directory, fs.readdirSync(directory).find((name) => /docker-run\.stdout\.txt$/.test(name) && /planted/.test(fs.readFileSync(path.join(directory, name), 'utf8')) ) ?? ''), 'utf8'), /planted/);
    assert.match(verifyEvidence(runDir(state, failing.id)), /Browser journey failed/);
    const names = { network: `crossexam-${failing.id.toLowerCase()}-000001-net`, database: `crossexam-${failing.id.toLowerCase()}-000001-db`, browser: `crossexam-${failing.id.toLowerCase()}-000001-browser` };
    await gone(names);
    const volumesAfter = lines((await docker(['volume', 'ls', '-q'])).stdout);
    assert.deepEqual(volumesAfter.filter((name) => !volumesBefore.includes(name)), []);
  });

  await t.test('preserve compares frozen tests at /app on isolated, read-only containers, catches a regression and a killed test process, and cleans up', async () => {
    const file = path.join(repo, 'lib.ts');
    fs.appendFileSync(file, '\nexport const value = 42;\n');
    fs.writeFileSync(path.join(repo, 'seed.mjs'), `
      import pg from 'pg';
      const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
      await client.connect();
      try {
        await client.query('create table saved (answer integer)');
        await client.query('insert into saved values (42)');
      } finally { await client.end(); }
    `);
    fs.writeFileSync(path.join(repo, 'probe.test.ts'), `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import os from 'node:os';
      import test from 'node:test';
      import pg from 'pg';
      import { attempt, value } from './lib.ts';
      test('isolation', async () => {
        assert.equal(process.cwd(), '/app');
        assert.throws(() => fs.writeFileSync('/etc/probe', 'x'), { code: 'EROFS' });
        assert.throws(() => fs.appendFileSync('/app/lib.ts', 'x'), { code: 'EROFS' });
        fs.writeFileSync('.local/probe', 'x');
        fs.writeFileSync(os.homedir() + '/.probe', 'x'); // Programs keep sockets and settings in the home folder.
        const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
        await client.connect();
        try {
          assert.deepEqual((await client.query('select answer from saved')).rows, [{ answer: 42 }]);
        } finally { await client.end(); }
        assert.equal((await attempt('1.1.1.1', 443)).reached, false);
        assert.doesNotMatch(fs.readFileSync('/proc/net/route', 'utf8'), /^\\S+\\s+00000000\\s/m);
      });
      test('value', () => assert.equal(value, 42));
    `);
    writeJson(path.join(repo, 'pack.json'), {
      appDir: '.', root: '/app', paths: ['lib.ts', 'seed.mjs', 'probe.test.ts'], frozen: ['probe.test.ts'], same: [],
      seed: ['node', 'seed.mjs'],
      imports: ['tsx'], tests: ['probe.test.ts'], concurrency: 1, timeoutSeconds: 120,
      writable: ['.local', '/root'], environment: {}, databaseArgs: [],
    });
    await git('add', '.');
    await git('commit', '-qm', 'frozen tests');
    const baseline = await git('rev-parse', 'HEAD');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('value = 42', 'value = 43'));
    await git('commit', '-qam', 'plant a regression');
    const settings = { preserve: { stateRoot: state, image: imageTag, databaseImage, protected: profile.verify.protected } };
    const settingsFile = path.join(root, 'preserve.json');
    writeJson(settingsFile, settings);
    for (const candidate of [baseline, await git('rev-parse', 'HEAD')]) {
      const same = candidate === baseline;
      const run = createRun(state, { workflow: 'preserve', spec: { profileFile: settingsFile, inputs: { repo, baseline, candidate, pack: 'pack.json' } } });
      const stop = track(state, run.id, '000001');
      const result = await execute({ state, run, workflow: preserve, lanes: lane, profile: settings });
      await stop();
      const dir = runDir(state, run.id);
      assert.equal(result.state, same ? 'done' : 'awaiting_approval', result.error);
      assert.equal(verifyEvidence(dir), null);
      const report = readJson(path.join(dir, 'preservation.json'));
      assert.equal(report.verdict, same ? 'preserved' : 'review');
      assert.deepEqual(report.tests.map((row) => [row.name, row.class]), [['isolation', 'preserved'], ['value', same ? 'preserved' : 'regressed']]);
      if (!same) assert.equal(result.pause.gate, 'behavior');
      const prefix = 'crossexam-' + run.id.toLowerCase() + '-';
      for (const args of [['ps', '-a', '--format', '{{.Names}}'], ['network', 'ls', '--format', '{{.Name}}']]) {
        const list = await docker([...args, '--filter', 'name=' + prefix]);
        assert.equal(list.code, 0, list.stderr);
        assert.deepEqual(lines(list.stdout), []);
      }
      const volumes = await docker(['volume', 'ls', '-q']);
      assert.equal(volumes.code, 0, volumes.stderr);
      assert.deepEqual(lines(volumes.stdout).filter((name) => !volumesBefore.includes(name)), []);
    }
    // A test process that is killed after every test passed is not a pass.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('value = 43', 'value = 42') + "\nprocess.on('exit', () => process.kill(process.pid, 'SIGKILL'));\n");
    await git('commit', '-qam', 'die after passing');
    const run = createRun(state, { workflow: 'preserve', spec: { profileFile: settingsFile, inputs: { repo, baseline, candidate: await git('rev-parse', 'HEAD'), pack: 'pack.json' } } });
    const stop = track(state, run.id, '000001');
    const result = await execute({ state, run, workflow: preserve, lanes: lane, profile: settings });
    await stop();
    assert.equal(result.state, 'awaiting_approval', result.error);
    const report = readJson(path.join(runDir(state, run.id), 'preservation.json'));
    assert.equal(report.verdict, 'review');
    assert.ok(report.failures.some((row) => row.side === 'candidate') || report.unexplainedExits.length > 0);
    console.log(`# killed after passing: ${JSON.stringify(report.counts)}, unexplained exits ${JSON.stringify(report.unexplainedExits)}, first failure ${JSON.stringify(report.failures[0]?.error ?? null)}`);
  });
});
