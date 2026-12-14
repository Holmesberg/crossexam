import fs from 'node:fs';
import path from 'node:path';
import { touched, validateManifest } from './capabilities.mjs';
import { validateImports } from './sandbox.mjs';
import { relativeFile, validateEnvironment } from './verify-policy.mjs';
import { exportCandidate, resolveCandidate } from './verify-source.mjs';

const within = (file, folder) => file === folder || file.startsWith(folder + '/');
// A writable folder may lie outside the application, such as the home folder of the image's user.
export const mountPath = (root, file) => file.startsWith('/') ? file : root + '/' + file;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function fields(value, label, allowed) {
  if (!object(value)) throw new Error(`Expected a ${label} object.`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown ${label} field "${key}".`);
}

function strings(value, label, required = false) {
  if (!Array.isArray(value) || (required && !value.length) || value.some((s) => typeof s !== 'string' || !s || s.includes('\0'))) {
    throw new Error(`Invalid ${label}. Expected ${required ? 'a non-empty' : 'a'} list of strings.`);
  }
}

function command(argv, label) {
  strings(argv, label, true);
  relativeFile(argv[0].replace(/^\.\//, ''), label.replace('.', ' '));
}

export function validatePack(pack) {
  fields(pack, 'pack', ['appDir', 'root', 'paths', 'frozen', 'same', 'imports', 'tests', 'concurrency',
    'timeoutSeconds', 'environment', 'databaseArgs', 'writable', 'build', 'seed', 'capabilities']);
  if (pack.appDir !== '.') relativeFile(pack.appDir, 'appDir');
  if (typeof pack.root !== 'string' || !pack.root.startsWith('/') || /^\/(?:tmp|crossexam)(?:\/|$)/.test(pack.root)) {
    throw new Error('Expected an absolute application root outside /tmp and /crossexam.');
  }
  relativeFile(pack.root.slice(1), 'root');
  for (const key of ['paths', 'frozen', 'tests', 'same', 'writable']) {
    strings(pack[key], key, ['paths', 'frozen', 'tests'].includes(key));
    for (const file of pack[key]) relativeFile(key === 'writable' ? file.replace(/^\//, '') : file, key);
    if (new Set(pack[key]).size !== pack[key].length) throw new Error(`Duplicate path in ${key}.`);
  }
  for (const file of pack.frozen) if (!pack.paths.includes(file)) throw new Error(`Frozen path ${file} must be in paths.`);
  for (const file of pack.tests) if (!pack.frozen.some((folder) => within(file, folder))) throw new Error(`Test ${file} is outside frozen paths.`);
  if (pack.capabilities !== undefined) relativeFile(pack.capabilities, 'capabilities');
  if (pack.seed !== undefined) command(pack.seed, 'seed');
  const mounts = ['node_modules', ...pack.paths, ...pack.writable];
  if (pack.build !== undefined) {
    fields(pack.build, 'build', ['command', 'output']);
    command(pack.build.command, 'build.command');
    mounts.push(relativeFile(pack.build.output, 'build.output'));
  }
  const targets = mounts.map((file) => mountPath(pack.root, file));
  for (const [i, file] of mounts.entries()) {
    if (/[",]/.test(targets[i]) || [...targets.slice(0, i), '/tmp', '/crossexam'].some((p) => within(targets[i], p) || within(p, targets[i]))) {
      throw new Error(`Unsafe or overlapping mount: ${file}`);
    }
  }
  strings(pack.imports, 'imports');
  validateImports(pack.imports);
  strings(pack.databaseArgs, 'databaseArgs');
  if (!object(pack.environment) || Object.values(pack.environment).some((s) => typeof s !== 'string' || s.includes('\0'))) throw new Error('Invalid pack environment.');
  validateEnvironment(pack.environment);
  if (!Number.isSafeInteger(pack.concurrency) || pack.concurrency < 1) throw new Error('Set a positive integer concurrency.');
  if (!Number.isInteger(pack.timeoutSeconds) || pack.timeoutSeconds < 1 || pack.timeoutSeconds > 1800) throw new Error('Set timeoutSeconds from 1 to 1800.');
}

// Compare Git blob IDs so even binary files and line endings must agree.
export const imageBlob = `
  const data = require('fs').readFileSync(process.argv[1]);
  console.log(require('crypto').createHash(process.argv[2]).update('blob ' + data.length + '\\0').update(data).digest('hex'));
`;

export async function prepare(attempt, inputs) {
  const { repo, git, dir, checked } = attempt;
  const resolve = (candidate) => resolveCandidate({ repo, git, candidate, without: [] });
  const baseline = await resolve(inputs.baseline);
  const candidate = await resolve(inputs.candidate);
  async function show(file) {
    try {
      return JSON.parse(await git(['-C', repo, 'show', `${baseline.commit}:${file}`]));
    } catch (error) {
      throw new Error(`Cannot read baseline JSON file ${file}. ${error.message}`);
    }
  }
  const pack = await show(relativeFile(inputs.pack, 'pack path'));
  validatePack(pack);
  const fromApp = (file) => path.posix.join(pack.appDir, file);
  const changed = (await git(['-C', repo, 'diff', '--no-renames', '--name-only', '-z', baseline.commit, candidate.commit, '--'])).split('\0').filter(Boolean);
  const changedFrozen = changed.filter((file) => pack.frozen.some((p) => within(file, fromApp(p))));
  let capabilities = [];
  let unmapped;
  if (pack.capabilities) {
    const manifest = await show(fromApp(pack.capabilities));
    const errors = validateManifest(manifest);
    if (errors.length) throw new Error(`Invalid capability manifest. ${errors.join(' ')}`);
    capabilities = touched(manifest, changed);
    unmapped = changed.filter((file) => !touched(manifest, [file]).length);
  }

  const same = [];
  for (const file of pack.same) {
    const name = fromApp(file);
    const entry = await git(['-C', repo, '--literal-pathspecs', 'ls-tree', '-z', baseline.commit, '--', name]);
    const id = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
    const message = `Expected identical ${file} in both commits and the image. The image must be rebuilt from ${file}.`;
    if (!id || changed.includes(name)) throw new Error(message);
    same.push({ file, id, message });
  }

  const source = path.join(dir, 'source');
  fs.mkdirSync(source);
  const copy = async (side, commit, paths) => {
    const folder = path.join(source, side);
    if (paths.length) await exportCandidate({ source: folder, dir, repo, candidate: commit, git,
      paths: paths.map(fromApp), tar: (args) => checked('tar', args) });
    return path.join(folder, pack.appDir);
  };
  const before = await copy('baseline', baseline, pack.paths);
  for (const file of pack.tests) {
    if (!fs.statSync(path.join(before, file), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing frozen test file ${file}.`);
  }
  // Never extract the candidate's frozen paths. Both sides bind the very same baseline copy.
  const live = pack.paths.filter((p) => !pack.frozen.includes(p));
  // Git drops empty directories. Mask the image directory even if its last module was deleted.
  const present = live.length ? (await git(['-C', repo, '--literal-pathspecs', 'ls-tree', '-z', '--name-only',
    candidate.commit, '--', ...live.map(fromApp)])).split('\0') : [];
  const removed = live.filter((file) => !present.includes(fromApp(file)) && fs.statSync(path.join(before, file)).isDirectory());
  const after = await copy('candidate', candidate, live.filter((file) => !removed.includes(file)));
  for (const file of removed) fs.mkdirSync(path.join(after, file), { recursive: true });
  const commits = { baseline: baseline.commit, candidate: candidate.commit };
  return { pack, source, before, after, commits, changedFrozen, capabilities, unmapped, same };
}
