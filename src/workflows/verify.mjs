import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReconciled, createSandbox, okay } from '../sandbox.mjs';
import { beginAttempt, latestAttempt, recordCommand, redact, sameFiles, validCommands } from '../verify-receipts.mjs';
import { inside, relativeFile, resolvedPath, runPolicy } from '../verify-policy.mjs';
import { cleanGit, exportCandidate, hashCopy, resolveCandidate } from '../verify-source.mjs';
import { fileHash, iso, readJson, sha256, stable, writeJson } from '../util.mjs';

const workflowFiles = [
  import.meta.url, '../sandbox.mjs', '../verify-policy.mjs', '../verify-source.mjs', '../verify-receipts.mjs', '../lanes/fixed.mjs',
  '../engine.mjs', '../store.mjs', '../util.mjs', '../../bin/crossexam.mjs',
].map((file) => fileURLToPath(new URL(file, import.meta.url)));

function configuration(profile, name) {
  const config = profile.verify;
  if (!name || !config || !Object.hasOwn(config.journeys ?? {}, name)) throw new Error('Choose a registered verification journey with --journey.');
  const journey = config.journeys[name];
  const imageRef = /^[a-z\d][a-z\d._/:@-]*$/i;
  if (![config.image, config.databaseImage].every((image) => typeof image === 'string' && imageRef.test(image))) throw new Error('Verification needs two local Docker image references.');
  if (!Number.isInteger(journey.port) || journey.port < 1024 || journey.port > 65535) throw new Error('The browser journey needs an explicit unprivileged container port.');
  if (!Number.isInteger(journey.timeoutSeconds) || journey.timeoutSeconds < 1 || journey.timeoutSeconds > 1800) throw new Error('Set a verification timeout from 1 to 1800 seconds.');
  relativeFile(journey.entry, 'browser entry');
  if (journey.adapter) relativeFile(journey.adapter, 'profile adapter');
  if (journey.closest) relativeFile(journey.closest.entry, 'closest test entry');
  if (journey.appDir !== '.') relativeFile(journey.appDir, 'application path');
  if (!Array.isArray(journey.witnesses) || !journey.witnesses.length || new Set(journey.witnesses).size !== journey.witnesses.length ||
      journey.witnesses.some((name) => !/^[a-z\d_-]+\.png$/i.test(name))) throw new Error('Specify the required browser witness PNG filenames.');
  for (const file of journey.fixtures ?? []) relativeFile(file, 'fixture path');
  for (const [key, value] of Object.entries(journey.environment ?? {})) {
    if (!/^(?:TEST_|[A-Z][A-Z0-9]*_TEST_)[A-Z0-9_]+$/.test(key) || ['TEST_DATABASE_URL', 'TEST_BROWSER_PORT', 'TEST_WITNESS_DIR'].includes(key) ||
        /(?:PASSWORD|TOKEN|SECRET|API_KEY|AUTH|PROXY|DATABASE|PORT|HOME|PATH|NODE_OPTIONS)/.test(key) || typeof value !== 'string') {
      throw new Error(`Unsupported browser test environment variable ${key}.`);
    }
  }
  return { config, journey };
}

function screenshot(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size < 45 || info.size > 32 * 1024 * 1024) return null;
  const content = fs.readFileSync(file);
  if (content.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || content.subarray(12, 16).toString() !== 'IHDR' ||
      !content.readUInt32BE(16) || !content.readUInt32BE(20) || content.subarray(-8, -4).toString() !== 'IEND') return null;
  return sha256(content);
}

export default {
  name: 'verify',
  summary: 'Run a registered browser journey in a disposable, isolated container and record its evidence.',
  async run(ctx, { repo, candidate, without = [], journey: name }) {
    assertReconciled(latestAttempt(ctx.file('receipts')));
    const dir = beginAttempt(ctx.file('receipts'));
    const startedAt = iso();
    const deadline = Date.now() + Math.max(1, ctx.budget.totalMinutes * 60000 - ctx.run.elapsedMs);
    const resultFile = path.join(dir, 'result.json');
    const secrets = [randomBytes(24).toString('hex')];
    const commands = [];
    const files = {};
    let inputs = {};
    let ordinal = 0;

    async function invoke(tool, args, { cwd = dir, env = {}, timeoutMs = 120000, uncertain = false, cleaning = false } = {}) {
      const available = deadline - Date.now();
      if (available <= 0 && !cleaning) throw new Error('Verification time budget exhausted.');
      const command = ctx.fixed.command(tool, args);
      const operation = tool === 'docker' ? args[2] : tool === 'git' ? args[4] : args[0];
      const label = operation.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 28);
      const name = `${String(++ordinal).padStart(3, '0')}-${tool}-${label}`;
      const result = await recordCommand({ dir, name, lane: ctx.fixed, command, cwd, env, inputs,
        timeoutMs: cleaning ? timeoutMs : Math.min(timeoutMs, available), secrets, uncertain });
      commands.push({ name, inputs, exitCode: result.code, receiptHash: fileHash(path.join(dir, `${name}.json`)) });
      return { ...result, name };
    }
    async function checked(tool, args, options) {
      const result = await invoke(tool, args, options);
      if (!okay(result)) throw new Error(`${tool} ${args[0]} failed (exit ${result.code}). See ${result.name}.stderr.txt.`);
      return result.stdout;
    }
    const git = async (args, env, cwd, allowFailure) => {
      const options = { cwd, env: { ...cleanGit, ...env } };
      const command = ['-c', `safe.directory=${repo}`, '-c', 'core.fsmonitor=false', ...args];
      return allowFailure ? invoke('git', command, options) : checked('git', command, options);
    };

    try {
      const { config, journey } = configuration(ctx.profile, name);
      if (!Number.isFinite(ctx.budget.totalMinutes) || ctx.budget.totalMinutes <= 0) throw new Error('Set a positive total verification budget.');
      if (!repo || !candidate) throw new Error('Verification needs --repo and --candidate.');
      repo = resolvedPath(repo);
      const stem = `crossexam-${ctx.run.id.toLowerCase()}-${path.basename(dir)}`;
      const names = { network: `${stem}-net`, database: `${stem}-db`, browser: `${stem}-browser` };
      const witnessDir = path.join(dir, 'witness');
      const adapterDir = path.join(dir, 'adapter');
      const cache = ctx.file('source-cache.json');
      const cached = readJson(cache, null);
      const newSource = path.join(dir, 'source');
      const policy = (source) => runPolicy({ protection: config.protected, stateRoot: config.stateRoot,
        runDir: ctx.dir, repo, names, port: journey.port, mounts: [source, witnessDir, ...(journey.adapter ? [adapterDir] : [])] });
      policy(newSource);
      fs.mkdirSync(witnessDir);
      const binaries = ['git', 'tar', 'docker'].map((tool) => ctx.fixed.command(tool, []).bin);
      for (const file of [...workflowFiles, ...binaries, process.execPath, ...(ctx.run.spec.profileFile ? [ctx.run.spec.profileFile] : [])]) {
        files[resolvedPath(file)] = fileHash(file);
      }
      if (ctx.run.spec.profileFile && stable(readJson(ctx.run.spec.profileFile)) !== stable(ctx.profile)) throw new Error('The profile changed before verification.');
      const workflow = sha256(stable(workflowFiles.map(fileHash)));
      const resolved = await resolveCandidate({ repo, candidate, without, git });
      const preparedInputs = { ...resolved, workflow, git: files[resolvedPath(binaries[0])], tar: files[resolvedPath(binaries[1])],
        resolutions: config.revertResolutions?.[resolved.commit] ?? {} };
      const key = sha256(stable(preparedInputs));
      inputs = preparedInputs;
      let source;
      if (cached?.key === key && /^\d{6}$/.test(cached.attempt)) {
        const cachedSource = ctx.file(`receipts/${cached.attempt}/source`);
        policy(cachedSource);
        if (fs.existsSync(cachedSource) && validCommands(path.dirname(cachedSource), cached.commands) && hashCopy(cachedSource) === cached.hash) source = cachedSource;
      }
      if (!source) {
        await exportCandidate({ source: newSource, dir, repo, candidate: resolved, git, resolutions: preparedInputs.resolutions,
          tar: (args) => checked('tar', args) });
        source = newSource;
        writeJson(cache, { key, hash: hashCopy(source), attempt: path.basename(dir), commands: [...commands] });
      }
      const { hash: sourceHash, commands: sourceCommands } = readJson(cache);
      policy(source);
      const app = path.join(source, journey.appDir);
      if (!fs.statSync(app, { throwIfNoEntry: false })?.isDirectory() || !inside(source, resolvedPath(app))) throw new Error('The archived application directory is missing.');
      const archivedEntry = fs.lstatSync(path.join(app, journey.entry), { throwIfNoEntry: false })?.isFile();
      let adapter;
      if (!archivedEntry && journey.adapter && ctx.run.spec.profileFile) {
        const folder = resolvedPath(path.dirname(ctx.run.spec.profileFile));
        const file = path.join(folder, journey.adapter);
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (info) {
          if (!info.isFile() || info.nlink !== 1 || !inside(folder, resolvedPath(file))) throw new Error('The profile adapter must be a regular file within the profile folder.');
          adapter = file;
          fs.mkdirSync(adapterDir);
          const staged = path.join(adapterDir, 'journey.test.ts');
          fs.copyFileSync(file, staged, fs.constants.COPYFILE_EXCL);
          files[file] = fileHash(file);
          files[staged] = fileHash(staged);
          if (files[file] !== files[staged]) throw new Error('The profile adapter changed while staging.');
        }
      }
      const browserAvailable = Boolean(archivedEntry || adapter);
      const entry = browserAvailable ? journey : journey.closest;
      if (!entry || (!adapter && !fs.lstatSync(path.join(app, entry.entry), { throwIfNoEntry: false })?.isFile())) {
        throw new Error(`Missing browser witness: the candidate has no browser entry at ${journey.entry}.`);
      }
      const fixtureHashes = Object.fromEntries([entry.entry, ...(journey.fixtures ?? [])].map((file) => {
        const location = adapter && file === entry.entry ? adapter : path.join(app, file);
        const hash = fileHash(location);
        files[location] = hash;
        return [file, hash];
      }));
      const sandbox = createSandbox({ dir, invoke });
      const image = await sandbox.imageId(config.image);
      const databaseImage = await sandbox.imageId(config.databaseImage);
      inputs = { ...preparedInputs, source: sourceHash, image, databaseImage, fixtures: fixtureHashes, files, profile: sha256(stable(config)) };
      await sandbox.run({
        names, password: secrets[0], image, databaseImage, source, witnessDir, adapterDir: adapter && adapterDir,
        appDir: journey.appDir, port: journey.port, environment: journey.environment, buildWeb: browserAvailable && journey.buildWeb,
        entry: entry.entry, testName: entry.testName, timeoutMs: journey.timeoutSeconds * 1000,
        label: browserAvailable ? 'Browser journey failed' : 'Closest available test failed',
      }, (test) => {
        if (!browserAvailable) throw new Error(`Missing browser witness: ${journey.entry} is absent. ${journey.closest.missing ?? ''}`.trim());
        if (!/^ℹ pass [1-9]\d*\s*$/m.test(test.stdout) || !['fail', 'cancelled', 'skipped', 'todo'].every((key) => new RegExp(`^ℹ ${key} 0\\s*$`, 'm').test(test.stdout))) {
          throw new Error('Browser test runner reported no complete passing tests.');
        }
      });
      const witnesses = {};
      for (const name of journey.witnesses) {
        const location = path.join(witnessDir, name);
        const hash = screenshot(location);
        if (!hash) throw new Error(`Missing or invalid browser witness ${name}.`);
        witnesses[location] = hash;
      }
      if (!sameFiles(files) || hashCopy(source) !== sourceHash || !validCommands(dir, commands) || !validCommands(path.dirname(source), sourceCommands)) {
        throw new Error('Verification inputs or receipts changed during the attempt.');
      }
      const sourceAttempt = path.basename(path.dirname(source));
      writeJson(resultFile, { result: 'passed', startedAt, finishedAt: iso(), inputs, files, witnesses, sourceAttempt, sourceCommands, commands });
      return { evidence: dir, witnesses: Object.keys(witnesses), reusedSource: source !== newSource };
    } catch (error) {
      const message = redact(error.message, secrets);
      writeJson(resultFile, { result: 'failed', startedAt, finishedAt: iso(), inputs, commands, error: message });
      throw new Error(message);
    }
  },
};
