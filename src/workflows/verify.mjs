import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSandbox } from '../sandbox.mjs';
import { startAttempt, sameFiles, validCommands } from '../verify-receipts.mjs';
import { inside, relativeFile, resolvedPath, runPolicy, validateEnvironment, validateImages } from '../verify-policy.mjs';
import { exportCandidate, hashCopy, resolveCandidate } from '../verify-source.mjs';
import { fileHash, readJson, sha256, stable, writeJson } from '../util.mjs';

const workflowFiles = [
  import.meta.url, '../sandbox.mjs', '../verify-policy.mjs', '../verify-source.mjs', '../verify-receipts.mjs', '../lanes/fixed.mjs',
  '../redact.mjs', '../engine.mjs', '../store.mjs', '../util.mjs', '../../bin/crossexam.mjs',
].map((file) => fileURLToPath(new URL(file, import.meta.url)));

function configuration(profile, name) {
  const config = profile.verify;
  if (!name || !config || !Object.hasOwn(config.journeys ?? {}, name)) throw new Error('Choose a registered verification journey with --journey.');
  const journey = config.journeys[name];
  validateImages(config);
  if (!Number.isInteger(journey.port) || journey.port < 1024 || journey.port > 65535) throw new Error('The browser journey needs an explicit unprivileged container port.');
  if (!Number.isInteger(journey.timeoutSeconds) || journey.timeoutSeconds < 1 || journey.timeoutSeconds > 1800) throw new Error('Set a verification timeout from 1 to 1800 seconds.');
  relativeFile(journey.entry, 'browser entry');
  if (journey.adapter) relativeFile(journey.adapter, 'profile adapter');
  if (journey.closest) relativeFile(journey.closest.entry, 'closest test entry');
  if (journey.appDir !== '.') relativeFile(journey.appDir, 'application path');
  if (!Array.isArray(journey.witnesses) || !journey.witnesses.length || new Set(journey.witnesses).size !== journey.witnesses.length ||
      journey.witnesses.some((name) => !/^[a-z\d_-]+\.png$/i.test(name))) throw new Error('Specify the required browser witness PNG filenames.');
  for (const file of journey.fixtures ?? []) relativeFile(file, 'fixture path');
  validateEnvironment(journey.environment);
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
    const attempt = startAttempt(ctx);
    const { dir, files, commands, git, invoke, checked } = attempt;
    try {
      const { config, journey } = configuration(ctx.profile, name);
      if (!Number.isFinite(ctx.budget.totalMinutes) || ctx.budget.totalMinutes <= 0) throw new Error('Set a positive total verification budget.');
      if (!repo || !candidate) throw new Error('Verification needs --repo and --candidate.');
      attempt.repo = repo = resolvedPath(repo);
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
      const binaries = attempt.track(workflowFiles);
      const workflow = sha256(stable(workflowFiles.map(fileHash)));
      const resolved = await resolveCandidate({ repo, candidate, without, git });
      const preparedInputs = { ...resolved, workflow, git: files[resolvedPath(binaries[0])], tar: files[resolvedPath(binaries[1])],
        resolutions: config.revertResolutions?.[resolved.commit] ?? {} };
      const key = sha256(stable(preparedInputs));
      attempt.inputs = preparedInputs;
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
      attempt.inputs = { ...preparedInputs, source: sourceHash, image, databaseImage, fixtures: fixtureHashes, files, profile: sha256(stable(config)) };
      await sandbox.run({
        names, password: attempt.password, image, databaseImage, source, witnessDir, adapterDir: adapter && adapterDir,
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
      // The test wrote these images itself, so they don't show that a browser ran.
      attempt.finish({ result: 'passed', browser: 'unproven', files, witnesses, sourceAttempt, sourceCommands, commands });
      return { evidence: dir, resultHash: fileHash(path.join(dir, 'result.json')), browser: 'unproven', witnesses: Object.keys(witnesses), reusedSource: source !== newSource };
    } catch (error) {
      attempt.fail(error);
    }
  },
};
