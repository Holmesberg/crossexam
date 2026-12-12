import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const secretNames = new Set(['.env', '.dev.vars', 'auth.json', 'google-oauth-client.json', '.credentials.json']);
export const secretPath = (file) => file.toLowerCase().split(/[\\/]/).some((part) =>
  secretNames.has(part) || (/^\.(?:env|dev\.vars)\./.test(part) && !part.endsWith('.example')));

export function resolvedPath(file) {
  const absolute = path.resolve(file);
  try {
    return fs.realpathSync.native(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute || fs.lstatSync(absolute, { throwIfNoEntry: false })) throw error;
    return path.join(resolvedPath(parent), path.basename(absolute));
  }
}

export function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function deny(reason) {
  throw new Error(`Protected resource: ${reason}`);
}

function matchesDestination(value, aliases, port) {
  const target = value.trim().toLowerCase();
  if (!target.includes('://')) return aliases.some((host) => target === host || target === `${host}:${port}`);
  const url = new URL(target);
  const defaultPort = { 'http:': '80', 'https:': '443', 'postgresql:': '5432' }[url.protocol];
  return aliases.includes(url.hostname.replace(/\.$/, '')) && (url.port || defaultPort) === port;
}

export function runPolicy({ protection = {}, stateRoot, runDir, repo, names, port, mounts }) {
  const run = resolvedPath(runDir);
  const root = stateRoot && resolvedPath(stateRoot);
  const hasOwnedRun = root && inside(path.join(root, 'runs'), run) &&
    path.dirname(run) === path.join(root, 'runs');
  if (inside(repo, run) || inside(run, repo)) throw new Error('Verification state must be outside the application repository.');
  const paths = [...(protection.paths ?? []), path.join(os.homedir(), '.codex'), path.join(os.homedir(), '.claude')];
  for (const file of [runDir, ...mounts]) {
    const resolved = resolvedPath(file);
    if (secretPath(file) || secretPath(resolved)) deny(`secret path ${file}`);
    if (!inside(run, resolved) || inside(repo, resolved)) deny(`mount outside the disposable run: ${file}`);
    if (/[",\r\n]/.test(resolved)) throw new Error(`Mount path cannot be represented safely: ${file}`);
    for (const entry of paths) {
      const protectedPath = resolvedPath(typeof entry === 'string' ? entry : entry.path);
      if (inside(resolved, protectedPath) || (inside(protectedPath, resolved) && !(entry.allowRun === true && hasOwnedRun))) {
        deny(`path ${resolved} overlaps ${protectedPath}`);
      }
    }
  }

  for (const name of Object.values(names)) {
    if ((protection.prefixes ?? []).some((prefix) => name.toLowerCase().startsWith(prefix.toLowerCase()))) deny(`name ${name}`);
    if (!/^crossexam-[a-z\d-]+$/i.test(name)) throw new Error(`Invalid run resource name ${name}.`);
  }
  const endpoints = port ? [`127.0.0.1:${port}`] : [];
  if (names.database) endpoints.push('127.0.0.1:5432', `${names.database}:5432`);
  for (const endpoint of endpoints) {
    const [host, number] = endpoint.split(':');
    if ((protection.ports ?? []).map(Number).includes(Number(number))) deny(`port ${number}`);
    const aliases = host === '127.0.0.1' ? [host, 'localhost', '[::1]'] : [host];
    if ((protection.destinations ?? []).some((value) => matchesDestination(value, aliases, number))) {
      deny(`destination ${endpoint}`);
    }
  }
}

export function relativeFile(file, label) {
  if (typeof file !== 'string' || !file || file.split('/').some((part) => part === '..' || part === '.' || !part || /[\\:\u0000-\u001f]/.test(part)) || secretPath(file)) {
    throw new Error(`Invalid ${label}: ${file}`);
  }
  return file;
}

export function validateImages(config) {
  const imageRef = /^[a-z\d][a-z\d._/:@-]*$/i;
  if (![config?.image, config?.databaseImage].every((image) => typeof image === 'string' && imageRef.test(image))) throw new Error('Verification needs two local Docker image references.');
}

export function validateEnvironment(environment) {
  for (const [key, value] of Object.entries(environment ?? {})) {
    if (!/^(?:TEST_|[A-Z][A-Z0-9]*_TEST_)[A-Z0-9_]+$/.test(key) || ['TEST_DATABASE_URL', 'TEST_BROWSER_PORT', 'TEST_WITNESS_DIR'].includes(key) ||
        /(?:PASSWORD|TOKEN|SECRET|API_KEY|AUTH|PROXY|DATABASE|PORT|HOME|PATH|NODE_OPTIONS)/.test(key) || typeof value !== 'string') {
      throw new Error(`Unsupported browser test environment variable ${key}.`);
    }
  }
}
