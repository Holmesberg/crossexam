import fs from 'node:fs';
import path from 'node:path';
import { resolvedPath } from './verify-policy.mjs';
import { writeJson } from './util.mjs';

const complete = (result) => Number.isInteger(result.code) && !result.error && !result.signal && !result.timedOut && !result.truncated;
export const okay = (result) => result.code === 0 && complete(result);
export const bind = (source, destination, readonly = false) => ['--mount', `type=bind,source=${source},target=${destination}${readonly ? ',readonly' : ''}`];

const launchTest = `
mkdir -p /tmp/crossexam-app
cp -R "/candidate/$1/." /tmp/crossexam-app/
cd /tmp/crossexam-app
test ! -e node_modules
ln -s /app/node_modules node_modules
if [ -f /adapter/journey.test.ts ]; then
  mkdir -p "$(dirname "$3")"
  cp /adapter/journey.test.ts "$3"
fi
if [ "$2" = build ]; then
  /app/node_modules/.bin/vite build
fi
shift 3
`;
// Keep the original command in verify receipts when no imports are specified.
const defaultLaunch = launchTest + 'exec node --import tsx --test --test-reporter=spec "$@"\n';
const customLaunch = launchTest + 'exec node "$@"\n';

// A killed run can leave containers behind. Never remove them unasked; name them, and say how.
export function assertReconciled(previous) {
  const left = ['in-flight.json', 'resources.json'].filter((marker) => previous && fs.existsSync(path.join(previous, marker)));
  if (!left.length) return;
  let names = {};
  try {
    names = JSON.parse(fs.readFileSync(path.join(previous, 'resources.json'), 'utf8')).names ?? {};
  } catch {}
  const { network, ...containers } = names;
  const commands = [
    ...(Object.keys(containers).length ? ['docker rm --force ' + Object.values(containers).join(' ')] : []),
    ...(network ? ['docker network rm ' + network] : []),
  ];
  throw new Error(`Reconciliation required before resume. Inspect ${path.join(previous, left[0])}.`
    + (commands.length ? ` An attempt that was cut short may have left these running; remove them with \`${commands.join('` and `')}\`,` : ' Once nothing of it is running,')
    + ` then delete ${left.join(' and ')} in that folder. Or start a new run.`);
}

export function validateImports(imports) {
  const specifier = /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*(?:\/[a-z\d][a-z\d._-]*)*$/i;
  if (imports !== undefined && (!Array.isArray(imports) || imports.some((value) => typeof value !== 'string' || !specifier.test(value)))) {
    throw new Error('Loader imports must be bare package specifiers.');
  }
}

export function localDocker({ dir, invoke }) {
  const dockerConfig = path.join(dir, 'docker-config');
  fs.mkdirSync(dockerConfig);
  const localSocket = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  const docker = (args, options = {}) => invoke('docker', ['--host', localSocket, ...args], {
    ...options, env: { DOCKER_CONFIG: dockerConfig },
  });
  async function imageId(ref) {
    const receipt = await docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
    const id = receipt.stdout.trim();
    if (!okay(receipt) || !/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error(`Local image ${ref} is unavailable. See ${receipt.name}.stderr.txt.`);
    return id;
  }

  return { docker, localSocket, imageId };
}

export function createSandbox({ dir, invoke }) {
  const { docker, localSocket, imageId } = localDocker({ dir, invoke });
  const application = (name, network) => [
    'run', '--pull', 'never', '--rm', '--name', name, '--network', network, '--init',
    '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--shm-size', '1g',
    '--tmpfs', '/tmp:rw,exec,mode=1777',
  ];

  async function resourcesFor(names, task) {
    assertReconciled(dir);
    const cleanup = [];
    async function step(args, label, { timeoutMs, mutating = false, cleaning = false } = {}) {
      const receipt = await docker(args, { timeoutMs, uncertain: mutating, cleaning });
      if (!okay(receipt)) throw new Error(`${label} (exit ${receipt.code}). See ${receipt.name}.stderr.txt.`);
      return receipt;
    }
    const resources = path.join(dir, 'resources.json');
    writeJson(resources, { names, localSocket, attempt: path.basename(dir) });
    let failure, value;
    let clean = true;
    try {
      value = await task(step, cleanup);
    } catch (error) {
      failure = error;
    } finally {
      clean = !fs.existsSync(path.join(dir, 'in-flight.json'));
      if (clean) {
        for (const args of cleanup) {
          try {
            await step(args, 'Run-owned resource cleanup failed', { timeoutMs: 15000, mutating: true, cleaning: true });
          } catch (error) {
            clean = false;
            failure ??= error;
            if (fs.existsSync(path.join(dir, 'in-flight.json'))) break;
          }
        }
      }
      if (clean) fs.unlinkSync(resources);
    }
    if (failure) throw failure;
    return value;
  }

  async function withDatabase({ names, password, databaseImage, databaseArgs = [] }, task) {
    return resourcesFor(names, async (step, cleanup) => {
      await step(['network', 'create', '--driver', 'bridge', '--internal', '--ipv6=false', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', names.network], 'Isolated network setup failed', { mutating: true });
      cleanup.unshift(['network', 'rm', names.network]);
      await step(['run', '--pull', 'never', '--detach', '--rm', '--name', names.database, '--network', names.network,
        '--tmpfs', '/var/lib/postgresql/data', '--env', 'POSTGRES_USER=verify', '--env', `POSTGRES_PASSWORD=${password}`,
        '--env', 'POSTGRES_DB=verify', databaseImage, ...databaseArgs], 'Database setup failed', { mutating: true });
      cleanup.unshift(['rm', '--force', names.database]);
      await step(['exec', names.database, '/bin/sh', '-ec', 'for i in $(seq 1 60); do pg_isready -h 127.0.0.1 -p 5432 -U verify -d verify && exit 0; sleep 1; done; exit 1'], 'Database readiness failed', { timeoutMs: 65000 });
      return task(`postgresql://verify:${password}@${names.database}:5432/verify`, step);
    });
  }

  async function run({ names, password, image, databaseImage, source, witnessDir, adapterDir, appDir, port, environment,
    buildWeb, entry, testName, timeoutMs, label, databaseArgs = [], imports }, check) {
    assertReconciled(dir);
    validateImports(imports);
    const nodeArgs = imports ? [...imports.flatMap((value) => ['--import', value]), '--test', '--test-reporter=spec'] : [];
    return withDatabase({ names, password, databaseImage, databaseArgs }, async (databaseUrl, step) => {
      const browserArgs = [
        ...application(names.browser, names.network), '--env', `TEST_DATABASE_URL=${databaseUrl}`,
        '--env', `TEST_BROWSER_PORT=${port}`, '--env', 'TEST_WITNESS_DIR=/witness',
        '--env', 'NO_COLOR=1',
        '--env', 'XDG_CACHE_HOME=/tmp/crossexam-cache', '--env', 'XDG_CONFIG_HOME=/tmp/crossexam-config',
        ...Object.entries(environment ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        ...bind(resolvedPath(source), '/candidate', true), ...bind(resolvedPath(witnessDir), '/witness'),
        ...(adapterDir ? bind(resolvedPath(adapterDir), '/adapter', true) : []),
        '--entrypoint', '/bin/sh', image, '-eu', '-c', imports ? customLaunch : defaultLaunch, 'crossexam', appDir,
        buildWeb ? 'build' : 'no-build', entry, ...nodeArgs,
        ...(testName ? ['--test-name-pattern', testName] : []), `./${entry}`,
      ];
      const test = await step(browserArgs, label, { timeoutMs, mutating: true });
      await check(test);
    });
  }

  // A completed process may report failed tests. Its reporter decides what ran.
  async function processResult(args, timeoutMs) {
    const result = await docker(args, { timeoutMs, uncertain: true });
    if (!complete(result)) throw new Error(`Incomplete Docker command. See ${result.name}.stderr.txt.`);
    return result;
  }

  function offline(name, args, timeoutMs) {
    return resourcesFor({ name }, () => processResult([...application(name, 'none'), ...args], timeoutMs));
  }

  function tests(options, args) {
    const { names, timeoutMs, seed, side } = options;
    return withDatabase(options, async (url, step) => {
      const container = (name, argv) => [...application(name, names.network), '--env', `TEST_DATABASE_URL=${url}`, ...argv];
      if (seed) await step(container(names.seed, seed), `${side} seed failed`, { timeoutMs, mutating: true });
      return processResult(container(names.tests, args), timeoutMs);
    });
  }

  return { imageId, run, offline, tests };
}
