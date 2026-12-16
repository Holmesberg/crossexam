import fs from 'node:fs';
import path from 'node:path';
import { sha256, stable } from '../util.mjs';
import { inside, secretPath } from '../verify-policy.mjs';

// Compare the visible source inputs of small evaluation fixtures, including untracked files.
// This deliberately excludes state, common secrets, dependencies, build outputs and media.
// It neither confines the agent's reads nor detects changes reverted between snapshots.
const ignored = new Set([
  '.git', '.hg', '.svn', '.crossexam', '.claude', '.codex', '.cache', '.next', '.venv', '__pycache__',
  'node_modules', 'dist', 'build', 'coverage', '.aws', '.ssh', '.docker', '.npmrc', '.netrc', '.pypirc',
  '.envrc', 'id_rsa', 'id_ed25519', 'credentials.json', 'secrets.json',
]);
const binary = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|ttf|mp[34]|map|dll|exe|so|bin|key|p12|pfx|pem)$/i;
const skip = name => ignored.has(name.toLowerCase()) || secretPath(name) || binary.test(name);
const MiB = 1024 * 1024;
const maxEntries = 20_000;
const maxBytes = 128 * MiB;

function requireInput(ok, message) {
  if (!ok) throw new Error('Snapshot: ' + message);
}

function strings(values, label) {
  requireInput(Array.isArray(values) && values.length <= maxEntries &&
    values.every(item => typeof item === 'string' && item.trim()), `invalid ${label}.`);
  return values;
}

export function snapshot(inputs, profile = {}, cwd = process.cwd()) {
  const root = path.resolve(cwd);
  const files = new Map();
  const covered = new Set();
  let entries = 0;
  let bytes = 0;
  const relative = file => path.relative(root, file).split(path.sep).join('/') || '.';

  function read(file) {
    const stat = fs.lstatSync(file);
    requireInput(stat.isFile() && stat.nlink === 1, 'expected a regular file without extra links at ' + file);
    bytes += stat.size;
    requireInput(stat.size <= 8 * MiB && bytes <= maxBytes, 'exceeded 8 MiB per file or 128 MiB total at ' + file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const actual = fs.fstatSync(fd);
      requireInput(actual.isFile() && stat.ino === actual.ino && stat.dev === actual.dev, 'file changed at ' + file);
      // Limit the read even if the file grows after the size check.
      const buf = Buffer.allocUnsafe(stat.size + 1);
      let used = 0;
      while (used < buf.length) {
        const n = fs.readSync(fd, buf, used, buf.length - used, null);
        if (!n) break;
        used += n;
      }
      requireInput(used === stat.size && fs.fstatSync(fd).mtimeMs === stat.mtimeMs, 'file changed at ' + file);
      return buf.subarray(0, used);
    } finally {
      fs.closeSync(fd);
    }
  }

  function visit(folder, depth) {
    requireInput(depth <= 64, 'directory depth exceeds 64.');
    const start = files.size;
    const dir = fs.opendirSync(folder);
    try {
      let entry;
      while ((entry = dir.readSync())) {
        requireInput(++entries <= maxEntries, 'more than 20000 directory entries.');
        if (skip(entry.name)) continue;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) visit(file, depth + 1);
        else {
          requireInput(entry.isFile(), 'unsupported link or special file at ' + file);
          files.set(relative(file), sha256(read(file)));
          covered.add(relative(file));
        }
      }
    } finally {
      dir.closeSync();
    }
    if (files.size !== start) covered.add(relative(folder));
  }

  requireInput(fs.lstatSync(root).isDirectory() && !skip(path.basename(root)), 'expected a source directory.');
  visit(root, 0);
  function source(name) {
    const absolute = path.resolve(root, name);
    const key = relative(absolute);
    requireInput(inside(root, absolute) && covered.has(key), 'explicit path outside the covered source tree or empty: ' + name);
    return key;
  }

  // The user can supply a separate brief, control or slices file from outside cwd.
  function auxiliary(name, slices = false) {
    if (name === undefined) return null;
    const file = path.resolve(root, name);
    if (inside(root, file)) source(name);
    else {
      const resolved = fs.realpathSync.native(file);
      const parts = path.relative(root, resolved).split(path.sep);
      requireInput(!parts.some(skip) && !secretPath(resolved), 'excluded input ' + name);
    }
    const bytes = read(file);
    if (slices) {
      requireInput(bytes.length <= MiB, 'slices file exceeds 1 MiB.');
      const rows = JSON.parse(bytes.toString('utf8'));
      requireInput(Array.isArray(rows) && rows.length, 'invalid slices.');
      for (const row of rows) {
        requireInput(row?.paths?.length, 'empty slice.');
        strings(row.paths, 'slice paths').forEach(source);
      }
    }
    return sha256(bytes);
  }

  const targets = strings(inputs.targets ?? [], 'targets').map(source);
  requireInput(!targets.length || !inputs.slicesFile, 'choose targets or slices.');
  if (inputs.targets && !targets.length && !inputs.slicesFile) targets.push(source('.'));
  requireInput(profile.owner === undefined || typeof profile.owner === 'string', 'invalid owner.');
  return sha256(stable({
    version: 1, tree: [...files.keys()].sort().map(name => [name, files.get(name)]),
    brief: auxiliary(inputs.brief), slices: auxiliary(inputs.slicesFile, true), control: auxiliary(inputs.controlFile),
    targets,
    sources: strings(inputs.sources ?? [], 'sources').map(source),
    context: strings(profile.context ?? [], 'context').map(source),
    constraints: strings(profile.constraints ?? [], 'constraints'),
    owner: profile.owner ?? null,
  }));
}
