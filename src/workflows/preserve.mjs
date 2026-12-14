import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeclared } from '../capabilities.mjs';
import { changedGateFiles } from '../gates.mjs';
import { imageBlob, mountPath, prepare } from '../preserve-pack.mjs';
import { compareResults, exitExplained, identity, needsRerun, parseResults, summarize } from '../results.mjs';
import { bind, createSandbox } from '../sandbox.mjs';
import { fileHash, readJson, sha256, stable, writeJson } from '../util.mjs';
import { resolvedPath, runPolicy, validateImages } from '../verify-policy.mjs';
import { redact, sameFiles, startAttempt, validCommands } from '../verify-receipts.mjs';
import { hashCopy } from '../verify-source.mjs';

const workflowFiles = [
  import.meta.url, '../capabilities.mjs', '../gates.mjs', '../preserve-pack.mjs', '../results.mjs', '../reporters/node-test.mjs',
  '../redact.mjs', '../sandbox.mjs', '../verify-policy.mjs', '../verify-source.mjs', '../verify-receipts.mjs', '../lanes/fixed.mjs',
  '../engine.mjs', '../store.mjs', '../util.mjs', '../../bin/crossexam.mjs',
].map((file) => fileURLToPath(new URL(file, import.meta.url)));
const reports = ['preservation.json', 'preservation.md'];
const fullName = (test) => [...test.ancestry, test.name].join(' ');

function markdown(report, seeded) {
  const { verdict, counts, tests, failures, changedFrozen, uncovered, unmapped, buildFailure, flakyFiles, unexplainedExits, unanswered } = report;
  const lines = [
    verdict === 'preserved' ? 'The candidate preserved the tested behavior.' : 'The owner needs to review the changes before accepting the candidate.',
    '', Object.entries(counts).map(([name, count]) => `${count} ${name}`).join(', '), '',
  ];
  if (seeded) lines.push('Each side started on data written by the baseline.', '');
  if (buildFailure) lines.push(buildFailure, '');
  if (unexplainedExits.length) lines.push('A test process ended in a way its results do not explain, so they may be incomplete:', '',
    ...unexplainedExits.map(({ side, run, code }) => `- ${side}, run ${run + 1}: exit ${code}`), '');
  if (unanswered) lines.push(`Attempt ${unanswered.attempt} compared the same commits and found differences that nobody has reviewed. This attempt did not show them, which can mean they come and go:`, '',
    ...unanswered.findings.map((line) => '- ' + line), '');
  for (const row of tests) {
    if (row.class !== 'preserved') lines.push(`- ${row.file} · ${fullName(row)} · **${row.class}** · ${row.message}`);
  }
  for (const row of failures.filter((f) => !f.run)) lines.push(`- ${row.file} · ${row.side} ${row.name ?? 'file'} · ${row.error.message}`);
  if (flakyFiles.length) lines.push('', 'Flaky files', ...flakyFiles.map((file) => '- ' + file));
  if (changedFrozen.length) lines.push('', 'Changed frozen files (candidate copies ignored)', ...changedFrozen.map((file) => '- ' + file));
  if (uncovered.length) lines.push('', 'Capabilities not covered', ...uncovered.map(({ id, name }) => `- ${id} · ${name}`));
  if (unmapped?.length) lines.push('', 'Changed files that no capability names', ...unmapped.map((file) => '- ' + file));
  return lines.map((line) => line.replace(/[\x00-\x1f\x7f]/g, ' ')).join('\n') + '\n';
}

function outputFolder(dir, name) {
  const folder = path.join(dir, 'outputs', name);
  fs.mkdirSync(folder, { recursive: true });
  fs.chmodSync(folder, 0o777);
  return folder;
}

async function compare(ctx, attempt, inputs) {
  const { dir, password } = attempt;
  const config = ctx.profile.preserve;
  validateImages(config);
  if (!Number.isFinite(ctx.budget.totalMinutes) || ctx.budget.totalMinutes <= 0) throw new Error('Set a positive total verification budget.');
  attempt.repo = resolvedPath(inputs.repo);
  const stem = `crossexam-${ctx.run.id.toLowerCase()}-${path.basename(dir)}`;
  const policy = (names, mounts = []) => runPolicy({ protection: config.protected, stateRoot: config.stateRoot,
    runDir: ctx.dir, repo: attempt.repo, names, mounts });
  policy({ database: stem + '-baseline-0-db' });
  attempt.track(workflowFiles);
  const { pack, source, before, after, commits, changedFrozen, capabilities, unmapped, same } = await prepare(attempt, inputs);
  const reporter = path.join(source, 'reporter');
  fs.mkdirSync(path.join(reporter, 'reporters'), { recursive: true });
  for (const file of ['redact.mjs', 'reporters/node-test.mjs']) fs.copyFileSync(new URL('../' + file, import.meta.url), path.join(reporter, file));
  const sandbox = createSandbox(attempt);
  const image = await sandbox.imageId(config.image);
  const databaseImage = await sandbox.imageId(config.databaseImage);
  const timeoutMs = pack.timeoutSeconds * 1000;
  attempt.inputs = { ...commits, image, databaseImage, pack: sha256(stable(pack)), profile: sha256(stable(config)), source: hashCopy(source) };
  for (const [i, { file, id, message }] of same.entries()) {
    const name = stem + '-same-' + i;
    policy({ name });
    const check = await sandbox.offline(name, ['--entrypoint', 'node', image, '-e', imageBlob, pack.root + '/' + file,
      id.length === 40 ? 'sha1' : 'sha256'], timeoutMs);
    if (check.code || check.stdout.trim() !== id) throw new Error(message);
  }

  const flaky = new Set();
  const unexplainedExits = [];
  const built = {};
  const buildHashes = {};
  let buildFailure;
  let seed;
  async function run(side, requested, round = 0) {
    const id = `${stem}-${side}-${round}`;
    const names = { network: id + '-net', database: id + '-db', tests: id + '-tests' };
    const sources = pack.paths.map((file) => path.join(side === 'baseline' || pack.frozen.includes(file) ? before : after, file));
    const args = [
      '--workdir', pack.root,
      ...pack.paths.flatMap((file, i) => bind(resolvedPath(sources[i]), pack.root + '/' + file, true)),
      ...pack.writable.flatMap((file) => ['--tmpfs', mountPath(pack.root, file) + ':rw,exec,mode=1777']),
      ...Object.entries(pack.environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    ];
    if (pack.build) {
      const target = pack.root + '/' + pack.build.output;
      if (!round) {
        const name = stem + '-' + side + '-build';
        const [command, ...argv] = pack.build.command;
        built[side] = outputFolder(dir, side + '-build');
        policy({ name }, [...sources, built[side]]);
        const build = await sandbox.offline(name, [...args, ...bind(built[side], target), '--entrypoint', command, image, ...argv], timeoutMs);
        if (build.code) {
          buildFailure = `${side} build failed (exit ${build.code}). See ${build.name}.stderr.txt.`;
          if (side === 'baseline') throw new Error(buildFailure);
          return { files: [], tests: [], suites: [], failures: [] };
        }
        buildHashes[side] = hashCopy(built[side]);
      }
      args.push(...bind(built[side], target, true));
    }
    const output = outputFolder(dir, side + '-' + round);
    const buildMounts = built[side] ? [built[side]] : [];
    if (pack.seed && side === 'baseline') {
      const [command, ...argv] = pack.seed;
      seed = { mounts: [...sources, ...buildMounts], args: [...args, '--entrypoint', command, image, ...argv] };
    }
    if (seed) names.seed = id + '-seed';
    policy(names, [...sources, reporter, output, ...buildMounts, ...(side === 'candidate' && seed ? seed.mounts : [])]);
    const { code } = await sandbox.tests({ names, databaseImage, password, databaseArgs: pack.databaseArgs, timeoutMs, side, seed: seed?.args }, [
      ...args, ...bind(reporter, '/crossexam/reporter', true), ...bind(output, '/crossexam/results'),
      '--entrypoint', 'node', image, ...pack.imports.flatMap((name) => ['--import', name]),
      '--test', `--test-concurrency=${pack.concurrency}`, '--test-reporter=file:///crossexam/reporter/reporters/node-test.mjs',
      '--test-reporter-destination=/crossexam/results/tests.jsonl', ...requested.map((file) => './' + file),
    ]);
    const file = path.join(output, 'tests.jsonl');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing ${side} results.`);
    const bytes = fs.readFileSync(file);
    attempt.files[file] = sha256(bytes);
    const result = parseResults(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    for (const name of requested) {
      if (result.files.includes(name)) continue;
      if (!round) throw new Error(`Missing ${side} results for ${name}.`);
      flaky.add(name);
    }
    if (result.files.some((name) => !requested.includes(name))) throw new Error(`Unexpected file in ${side} results.`);
    if (!exitExplained(code, result)) unexplainedExits.push({ side, run: round, code });
    return result;
  }

  const baseline = await run('baseline', pack.tests);
  // A file that ends before its first test is recorded as empty, so equal silence on both sides would look preserved.
  const silent = pack.tests.find((file) => ![...baseline.tests, ...baseline.failures].some((row) => row.file === file));
  if (silent) throw new Error(`The baseline ran no tests in ${silent}.`);
  if (!baseline.tests.some((row) => row.outcome === 'passed')) throw new Error('No passing baseline test.');
  const candidate = await run('candidate', pack.tests);
  const reruns = { baseline: [], candidate: [] };
  let comparison = compareResults({ baseline, candidate });
  const requested = needsRerun(comparison);
  if (!buildFailure && requested.length) {
    for (let round = 1; round <= 2; round++) {
      for (const side of ['baseline', 'candidate']) reruns[side].push(await run(side, requested, round));
    }
    comparison = compareResults({ baseline, candidate, reruns });
  }
  for (const [side, hash] of Object.entries(buildHashes)) {
    if (hashCopy(built[side]) !== hash) throw new Error(`The ${side} build output changed during the attempt.`);
  }
  const { tests, failures } = comparison;
  const errors = new Map([...baseline.tests, ...candidate.tests].filter((test) => test.error).map((test) => [identity(test), test.error.message]));
  for (const row of tests) {
    if (flaky.has(row.file)) row.class = 'flaky';
    if (row.class !== 'preserved') row.message = buildFailure || errors.get(identity(row)) || failures.find((f) => f.file === row.file)?.error.message
      || `${row.baseline ?? 'absent'} to ${row.candidate ?? 'absent'}`;
  }
  for (const row of tests) if (row.class === 'flaky') flaky.add(row.file);
  // A file or suite hook can fail intermittently even if all its individual tests pass.
  for (const { side, file, name } of failures) {
    if (new Set(failures.filter((f) => f.side === side && f.file === file && f.name === name).map((f) => f.run)).size !== 1 + reruns[side].length) {
      flaky.add(file);
    }
  }
  const { counts, clean } = summarize(comparison);
  const uncovered = capabilities.filter((item) => !isDeclared(item) || !item.checks.every(({ file, pattern }) => {
    const match = pattern && new RegExp(pattern);
    return tests.some((test) => test.class === 'preserved' && test.file === file && (!match || match.test(fullName(test))));
  }));
  const verdict = clean && !buildFailure && !flaky.size && !uncovered.length && !unexplainedExits.length ? 'preserved' : 'review';
  return { verdict, counts, tests, failures, buildFailure, flakyFiles: [...flaky], changedFrozen, uncovered, unmapped, unexplainedExits,
    ...commits, pack: inputs.pack, image, databaseImage, seeded: Boolean(pack.seed && !buildFailure) };
}

// What an earlier attempt at the same commits found, if its gate was never answered.
function unansweredFindings(ctx, report, earlier) {
  if (ctx.run.gates.behavior?.status !== 'awaiting') return undefined;
  let before;
  try {
    before = readJson(ctx.file(reports[0]));
  } catch {
    return { attempt: 'before this one', findings: ['Its report is missing or unreadable.'] };
  }
  if (before.baseline !== report.baseline || before.candidate !== report.candidate) return undefined;
  if (before.unanswered) return before.unanswered;
  const rows = [
    ...(before.buildFailure ? [before.buildFailure] : []),
    ...(before.tests ?? []).filter((row) => row.class !== 'preserved').map((row) => `${row.file} · ${fullName(row)} · ${row.class}${row.message ? ` · ${row.message}` : ''}`),
    ...(before.flakyFiles ?? []).map((file) => `${file} · flaky`),
    ...(before.unexplainedExits ?? []).map(({ side, run, code }) => `${side}, run ${run + 1} · exit ${code}`),
    ...(before.uncovered ?? []).map(({ id }) => `${id} · capability not covered`),
  ];
  return { attempt: path.basename(earlier?.evidence ?? 'before this one'), findings: rows.length ? rows : ['See its receipts.'] };
}

export default {
  name: 'preserve',
  summary: 'Compare two commits with the same frozen tests.',
  async run(ctx, inputs) {
    const earlier = ctx.run.output;
    delete ctx.run.output;
    const attempt = startAttempt(ctx);
    const { dir, files, commands, password } = attempt;
    let report;
    try {
      const { seeded, ...result } = await compare(ctx, attempt, inputs);
      report = JSON.parse(JSON.stringify(result, (_, value) => typeof value === 'string' ? redact(value, [password]) : value));
      if (!sameFiles(files) || hashCopy(path.join(dir, 'source')) !== attempt.inputs.source || !validCommands(dir, commands)) {
        throw new Error('Verification inputs or receipts changed during the attempt.');
      }
      const outputs = hashCopy(path.join(dir, 'outputs'));
      const gate = ctx.run.gates.behavior;
      if (gate?.status === 'approved' && changedGateFiles(ctx.dir, gate).length) gate.status = 'awaiting';
      if (report.verdict === 'preserved') {
        report.unanswered = unansweredFindings(ctx, report, earlier);
        if (report.unanswered) report.verdict = 'review';
      }
      writeJson(ctx.file(reports[0]), report);
      ctx.write(reports[1], markdown(report, seeded));
      for (const file of reports) files[ctx.file(file)] = fileHash(ctx.file(file));
      attempt.finish({ result: 'compared', files, outputs, sourceAttempt: path.basename(dir) });
    } catch (error) {
      attempt.fail(error);
    }
    // The engine also saves this evidence when the gate pauses the run.
    ctx.run.output = { verdict: report.verdict, evidence: dir, resultHash: fileHash(path.join(dir, 'result.json')) };
    if (report.verdict === 'preserved') delete ctx.run.gates.behavior;
    else await ctx.gate('behavior', { files: reports });
    return ctx.run.output;
  },
};
