import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inside, relativeFile, resolvedPath } from './verify-policy.mjs';
import { fileHash, sha256, stable } from './util.mjs';

export const cleanGit = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
};

const revision = /^[a-f0-9]{7,64}$/i;
const objectId = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export async function resolveCandidate({ repo, candidate, without, git }) {
  async function resolve(ref) {
    if (typeof ref !== 'string' || !revision.test(ref)) throw new Error(`Expected a hexadecimal commit ID: ${ref}`);
    const hash = (await git(['-C', repo, 'rev-parse', '--verify', `${ref}^{commit}`])).trim();
    if (!objectId.test(hash)) throw new Error(`Git did not resolve commit ${ref}.`);
    return hash;
  }
  const commit = await resolve(candidate);
  const tree = (await git(['-C', repo, 'rev-parse', `${commit}^{tree}`])).trim();
  if (!objectId.test(tree)) throw new Error('Git did not resolve the candidate tree.');
  const reverts = [];
  for (const ref of without) {
    const hash = await resolve(ref);
    if (reverts.some((revert) => revert.commit === hash)) throw new Error(`Duplicate revert ${hash}.`);
    await git(['-C', repo, 'merge-base', '--is-ancestor', hash, commit]);
    const parents = (await git(['-C', repo, 'rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
    if (parents.length !== 2 || !objectId.test(parents[1])) throw new Error(`Revert ${hash} must have one parent.`);
    reverts.push({ commit: hash, parent: parents[1] });
  }
  return { commit, tree, reverts };
}

function treeCommand(repo, args, paths) {
  return paths ? ['-C', repo, '--literal-pathspecs', ...args, '--', ...paths] : ['-C', repo, ...args];
}

async function checkTree(git, repo, ref, paths) {
  const tree = await git(treeCommand(repo, ['ls-tree', '-rz', ref], paths));
  const missing = new Set(paths);
  const blobs = new Map();
  for (const entry of tree.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry);
    if (!match) throw new Error('Candidate contains an unsupported Git tree entry. Links and submodules cannot be mounted.');
    const file = relativeFile(match[2], 'candidate file');
    blobs.set(file, match[1]);
    if (file.split('/').some((name) => /^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|[. ]$/i.test(name) || name.includes('~'))) {
      throw new Error(`Unsupported candidate path: ${file}`);
    }
    for (const name of missing) {
      if (file === name || file.startsWith(`${name}/`)) missing.delete(name);
    }
  }
  if (missing.size) throw new Error(`No files in commit ${ref} match candidate path: ${[...missing].join(', ')}`);
  return blobs;
}

export function hashCopy(dir) {
  const entries = [];
  function visit(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const file = path.join(folder, entry.name);
      const relative = path.relative(dir, file).split(path.sep).join('/');
      relativeFile(relative, 'disposable file');
      if (!inside(dir, resolvedPath(file))) throw new Error(`Disposable file leaves the run: ${relative}`);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) {
        const stat = fs.lstatSync(file);
        if (stat.nlink !== 1) throw new Error(`Disposable file has another link: ${relative}`);
        entries.push([relative, fileHash(file), stat.mode & 0o111]);
      }
      else throw new Error(`Unsupported disposable file: ${relative}`);
    }
  }
  visit(dir);
  return sha256(stable(entries));
}

export async function exportCandidate({ source, dir, repo, candidate, git, tar, paths, resolutions = {} }) {
  if (paths !== undefined) {
    if (!Array.isArray(paths) || !paths.length) throw new Error('Specify at least one candidate path.');
    if (candidate.reverts.length) throw new Error('Cannot combine candidate paths with reverts.');
    paths = Array.from(paths, (file) => relativeFile(file, 'candidate path'));
  }
  const archive = path.join(dir, 'candidate.tar');
  const blobs = await checkTree(git, repo, candidate.commit, paths);
  for (const { parent } of candidate.reverts) await checkTree(git, repo, parent);
  fs.mkdirSync(source);
  await git(treeCommand(repo, ['archive', '--format=tar', `--output=${archive}`, candidate.commit], paths));
  await tar(['-xf', path.basename(archive), '-C', path.relative(dir, source).split(path.sep).join('/')]);
  fs.unlinkSync(archive);
  // Before any revert, the export must hold the commit's exact files, even with export-ignore or export-subst.
  for (const [file, id] of blobs) {
    const location = path.join(source, file);
    const data = fs.lstatSync(location, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(location);
    if (!data || createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${data.length}\0`).update(data).digest('hex') !== id) {
      throw new Error(`Archived file missing or changed: ${file}. Export and line-ending rules in .gitattributes can cause this.`);
    }
  }
  if (!candidate.reverts.length) return;

  const objects = (await git(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trim();
  const metadata = path.join(dir, 'source.git');
  await git(['init', '--bare', `--object-format=${candidate.tree.length === 64 ? 'sha256' : 'sha1'}`, metadata]);
  const local = (args, allowFailure) => git([
    `--git-dir=${metadata}`, `--work-tree=${source}`, '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
    '-c', 'core.hooksPath=disabled-crossexam-hooks', ...args,
  ], { GIT_ALTERNATE_OBJECT_DIRECTORIES: objects, GIT_AUTHOR_NAME: 'crossexam', GIT_COMMITTER_NAME: 'crossexam',
    GIT_AUTHOR_EMAIL: 'verify@example.invalid', GIT_COMMITTER_EMAIL: 'verify@example.invalid' }, source, allowFailure);
  await local(['update-ref', 'HEAD', candidate.commit]);
  await local(['read-tree', candidate.commit]);
  for (const { commit } of candidate.reverts) {
    const reverted = await local(['-c', 'rerere.enabled=false', 'revert', '--no-commit', commit], true);
    if (reverted.code === 0) continue;
    const conflicts = (await local(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
    const choices = resolutions[commit] ?? {};
    if (!conflicts.length || conflicts.some((file) => !['ours', 'theirs'].includes(choices[file]))) {
      throw new Error(`Revert ${commit} did not apply${conflicts.length ? `; conflicts in ${conflicts.join(', ')}` : ''}.`);
    }
    for (const file of conflicts) {
      relativeFile(file, 'revert conflict path');
      const stages = (await local(['checkout-index', '--stage=all', '--temp', '--', file])).trim().split('\t')[0].split(' ');
      if (stages.length !== 3 || stages.some((stage) => !/^\.merge_file_[a-z\d]+$/i.test(stage))) {
        throw new Error(`Revert conflict in ${file} requires three regular file stages.`);
      }
      const stageFiles = stages.map((stage) => path.join(source, stage));
      try {
        const merged = await local(['merge-file', `--${choices[file]}`, '-p', stageFiles[1], stageFiles[0], stageFiles[2]]);
        fs.writeFileSync(path.join(source, file), merged);
      } finally {
        for (const stage of stageFiles) fs.unlinkSync(stage);
      }
      await local(['add', '--', file]);
    }
    await local(['revert', '--quit']);
  }
}
