#!/usr/bin/env node
import { exchanges } from '../src/workflows/exchange.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { coverageReport, loadManifest, renderCoverage } from '../src/capabilities.mjs';
import { execute } from '../src/engine.mjs';
import { changedGateFiles, gateHashes } from '../src/gates.mjs';
import { createLanes } from '../src/lanes/index.mjs';
import { budgetIncrease, loadProfile } from '../src/profile.mjs';
import { renderReport, writeReport } from '../src/report.mjs';
import { acquire, appendEvent, createRun, listRuns, loadRun, runDir, saveRun } from '../src/store.mjs';
import { iso, parseJsonLoose, readJson, schemaErrors, writeText } from '../src/util.mjs';
import { inside, resolvedPath } from '../src/verify-policy.mjs';
import { workflows } from '../src/workflows/index.mjs';
import { TASK_STRATEGIES } from '../src/workflows/task.mjs';
import { evaluate, packet } from '../src/eval/files.mjs';

const HELP = `crossexam: run independent agents, compare reviews and verify results.

Usage:
  crossexam fix <request.json>          Preview a single repair. See docs/fix.md for approval and billing
  crossexam run <workflow> [options]    Start a run. Workflows: ${Object.keys(workflows).join(', ')}
  crossexam resume [id]                 Continue a paused or failed run (default: the latest). At a gate,
                                        rerun only the steps whose inputs changed, then stop there again
  crossexam status [id]                 Show one run's report, or list all runs
  crossexam pending [id]                List the steps waiting for a host
  crossexam submit <id> <step> <file>   Fulfil a waiting host step with the contents of <file>,
                                        optionally with --minutes and --tokens it took
  crossexam approve <id> --note <text>  Approve the waiting gate, in the approver's own words
  crossexam coverage <manifest>         Read-only: print each capability's coverage, status and checks from a
                                        capability manifest; exits non-zero when the manifest is invalid,
                                        or when --cwd <dir> lacks a check's file
  crossexam lanes                       Check which agent command lines are signed in
  crossexam packet <suite> <sample>     Print a grading packet for a saved result (no agents)
  crossexam eval <suite>                Score saved runs and compare matched trials (no agents)

Exit codes of run and resume: 0 done, 1 failed, 3 waiting for approval, 4 waiting for a host, 5 paused by a budget or a
usage limit. lanes exits 1 when a command line is unavailable.

Options:
  --image <image>     Fix: trusted local Linux Node image (no automatic pull)
  --approve <digest>  Fix: approve the preview and start the bounded subscription run
  --disclose <id>     Fix: preview one extra attempt after three hidden failures
  --state <dir>       Where runs are kept (default: ./.crossexam)
  --profile <file>    Profile JSON (default: ./crossexam.json when present)
  --cwd <dir>         Where agents work (default: the current directory)
  --add-dir <dir>     Another folder agents may read (repeatable)
  --brief <file>      The brief for task or plan
  --strategy <name>   Task or hunt: ${TASK_STRATEGIES.join(', ')}.
                      Task defaults to single. Hunt defaults to scripted (the original workflow).
  --rounds <n>        Hunt exchanges (1–12): reinvestigate, collaborate or private-followup
  --lead <lane>       Primary agent for task or hunt (claude or codex, default claude)
  --recheck-revision  Plan: independently check a revision once more before approval
  --snapshot          Fingerprint benchmark inputs before and after a task, plan or hunt
  --source <file>     A file agents read first (repeatable)
  --repo <dir>        Application Git repository for verify or preserve
  --baseline <id>     Commit supplying preserve's pack and frozen tests
  --candidate <id>    Candidate commit for verify or preserve
  --pack <path>       Preserve pack in the baseline commit
  --without <id>      Revert this commit in verify's disposable copy (repeatable)
  --target <path>     What hunt searches: a folder or file (repeatable; default: the working folder)
  --slices <file>     Hunt: your own slices, JSON [{name, paths}]
  --control <file>    Hunt: planted defects and false findings that the hunt must catch and refuse
  --journey <name>    Verification journey registered in the profile
  --lane <from=to>    Route one lane to another, such as claude=host (repeatable)
  --synthesizer <l>   The lane that synthesizes: claude (default) or codex
  --gate <name>       The gate to approve (default: the waiting one)
  --note <text>       The approver's words, recorded with the approval
  --minutes <n>       With submit: how long the host step took
  --tokens <n>        With submit: the tokens the host agent reported in total
`;

// One plain line for a bad command, not a stack trace. CROSSEXAM_DEBUG=1 shows where it came from.
process.on('uncaughtException', (error) => {
  console.error(process.env.CROSSEXAM_DEBUG ? error : String(error?.message ?? error).split('\n')[0]);
  process.exit(1);
});

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: 'string' },
    approve: { type: 'string' },
    disclose: { type: 'string' },
    baseline: { type: 'string' },
    pack: { type: 'string' },
    state: { type: 'string' },
    profile: { type: 'string' },
    cwd: { type: 'string' },
    'add-dir': { type: 'string', multiple: true },
    brief: { type: 'string' },
    strategy: { type: 'string' },
    rounds: { type: 'string' },
    lead: { type: 'string' },
    'recheck-revision': { type: 'boolean' },
    snapshot: { type: 'boolean' },
    source: { type: 'string', multiple: true },
    repo: { type: 'string' },
    candidate: { type: 'string' },
    without: { type: 'string', multiple: true },
    journey: { type: 'string' },
    target: { type: 'string', multiple: true },
    slices: { type: 'string' },
    control: { type: 'string' },
    lane: { type: 'string', multiple: true },
    synthesizer: { type: 'string' },
    gate: { type: 'string' },
    note: { type: 'string' },
    minutes: { type: 'string' },
    tokens: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [command, ...rest] = positionals;
const state = path.resolve(options.state ?? '.crossexam');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function approverName() {
  try {
    return os.userInfo().username;
  } catch (error) {
    const name = process.env.USERNAME || process.env.USER;
    if (!name) throw error;
    return name;
  }
}

function profileFor(named) {
  try {
    return loadProfile(named);
  } catch (error) {
    return fail(error.message);
  }
}

function savedProfile(file) {
  if (!fs.existsSync(file)) fail(`The profile this run used is missing: ${file}. Name one with --profile.`);
  try {
    return loadProfile(undefined, path.dirname(file), path.basename(file));
  } catch (error) {
    return fail(error.message);
  }
}

function routes(pairs = []) {
  return Object.fromEntries(
    pairs.map((pair) => {
      const [from, to] = pair.split('=');
      if (!from || !['claude', 'codex', 'host'].includes(to)) fail(`--lane expects from=to with to being claude, codex or host, not "${pair}".`);
      return [from, to];
    }),
  );
}

function summarize(run) {
  console.log(`Run ${run.id}: ${run.state}.`);
  console.log(`Report: ${path.join(runDir(state, run.id), 'report.md')}`);
  if (run.state === 'awaiting_approval') {
    for (const file of run.pause?.files ?? []) console.log(`Read: ${path.join(runDir(state, run.id), file)}`);
  }
  if (run.state === 'waiting_host') console.log(`Waiting for a host: crossexam pending ${run.id}`);
  if (run.state === 'failed') console.log(run.error?.split('\n')[0]);
  if (run.output?.findings && run.state === 'done') console.log(`Findings: ${run.output.findings} (${run.output.surviving} surviving, ${run.output.rejected} rejected, control ${run.output.control})${run.output.sameFamily ? `. ${run.output.sameFamily} were hunted and judged by the same model family, so they had no cross-check` : ''}`);
  if (run.output?.evidence && run.state === 'done') console.log(`Evidence: ${run.output.evidence}`);
  if (run.output?.findings && run.state === 'done') {
    if (run.output.strategy !== 'scripted') console.log('All discoveries were kept, including disputed or unreviewed claims.');
    if (run.output.control === 'passed') console.log('Control matched diagnosis text. Witnesses are unverified.');
  }
  if (run.output?.browser === 'unproven' && run.state === 'done') console.log('crossexam did not check that a browser made the screenshots. Open them before relying on this pass.');
  if (run.workflow === 'preserve' && ['done', 'awaiting_approval'].includes(run.state)) {
    console.log(fs.readFileSync(path.join(runDir(state, run.id), 'preservation.md'), 'utf8'));
  }
}

// Scripts can tell a finished run from one that waits for somebody.
const EXIT = { done: 0, failed: 1, awaiting_approval: 3, waiting_host: 4, paused_budget: 5, paused_limit: 5 };

// Locks a run before loading it. The lock goes when this process ends.
function open(id, waitMs) {
  try {
    const known = loadRun(state, id).id;
    const release = acquire(state, known, { waitMs });
    return { run: loadRun(state, known), release };
  } catch (error) {
    return fail(error.message);
  }
}

async function go(run, profile, release) {
  const workflow = workflows[run.workflow];
  if (!workflow) fail(`Unknown workflow ${run.workflow}.`);
  const result = await execute({ state, run, workflow, lanes: createLanes(), profile, release });
  summarize(result);
  process.exitCode = EXIT[result.state] ?? 1;
}

if (options.help || !command) {
  console.log(HELP);
  process.exit(0);
}

switch (command) {
  case 'fix': {
    const valid = ['repo', 'state', 'image', 'approve', 'disclose'];
    if (rest.length !== 1 || Object.keys(options).some(k => !valid.includes(k)))
      fail('Usage: crossexam fix request.json --repo <dir> --state <private-dir> --image <image> [--disclose <id>] [--approve <digest>]');
    const { fix } = await import('../src/fix/run.mjs');
    const result = await fix({ ...options, request: readJson(path.resolve(rest[0])) });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'preview') console.error('Preview only. Check the promises and all listed files before sending to both providers. Repeat with --approve <approval> to use subscriptions.');
    process.exitCode = { review: 0, preview: 0, question: 3, 'set-aside': 3, stopped: 1 }[result.status] ?? 1;
    break;
  }
  case 'packet':
  case 'eval': {
    if (rest.length !== (command === 'packet' ? 2 : 1)) fail(`Usage: crossexam ${command} <suite.json>${command === 'packet' ? ' <sample>' : ''}`);
    const report = command === 'packet' ? packet(...rest) : evaluate(rest[0]);
    console.log(JSON.stringify(report, null, 2));
    if (report.gate === 'failed') process.exitCode = 1;
    break;
  }
  case 'run': {
    const name = rest[0];
    if (!workflows[name]) fail(`Unknown workflow "${name}". Workflows: ${Object.keys(workflows).join(', ')}.`);
    if (options.strategy !== undefined || options.lead !== undefined) {
      if (!['task', 'hunt'].includes(name)) fail('--strategy and --lead apply to task and hunt.');
      if (options.strategy !== undefined && !(TASK_STRATEGIES.includes(options.strategy) || (name === 'hunt' && ['scripted', ...exchanges].includes(options.strategy)))) fail('Unknown strategy for ' + name + '. See --help.');
      if (options.lead !== undefined && !['claude', 'codex'].includes(options.lead)) fail('--lead is claude or codex.');
    }
    if (name === 'task' && !options.brief) fail('Task needs --brief <file>.');
    if (options['recheck-revision'] && name !== 'plan') fail('--recheck-revision applies to plan.');
    if (options.rounds !== undefined && (name !== 'hunt' || !exchanges.includes(options.strategy) ||
        !/^(?:[1-9]|1[0-2])$/.test(options.rounds))) fail('--rounds requires an exchange strategy and an integer from 1 to 12.');
    if (options.snapshot && !['task','plan','hunt'].includes(name)) fail('--snapshot applies to task, plan and hunt.');
    if (name === 'hunt' && options.slices && options.target) fail('Use either --slices or --target for hunt.');
    const { file, profile } = profileFor(options.profile);
    if (options.synthesizer && !['claude', 'codex'].includes(options.synthesizer)) fail('--synthesizer is claude or codex.');
    if (name === 'verify' || name === 'preserve') {
      if (!options.profile) fail(`${name} takes its Docker images and protected resources from the profile, so name it yourself: --profile <file>.`);
      if (name === 'verify' && (!options.repo || !options.candidate || !options.journey)) fail('Verify needs --repo, --candidate and --journey.');
      if (name === 'preserve' && (!options.repo || !options.baseline || !options.candidate || !options.pack || !file || !options.state)) {
        fail('Preserve needs --repo, --baseline, --candidate, --pack, --profile and --state.');
      }
      const repo = resolvedPath(options.repo);
      const directory = resolvedPath(state);
      if (inside(repo, directory) || inside(directory, repo)) fail('Verification state must be outside the application repository.');
    }
    const spec = {
      snapshot: options.snapshot,
      cwd: path.resolve(options.cwd ?? '.'),
      addDirs: (options['add-dir'] ?? []).map((directory) => path.resolve(directory)),
      inputs: {
        strategy: options.strategy, lead: options.lead,
        recheckRevision: options['recheck-revision'],
        brief: options.brief ? path.resolve(options.brief) : undefined,
        sources: (options.source ?? []).map((source) => path.resolve(source)),
        ...(name === 'preserve' && {
          repo: path.resolve(options.repo), baseline: options.baseline, candidate: options.candidate, pack: options.pack,
        }),
        ...(name === 'hunt' && {
          ...(options.rounds && { rounds: Number(options.rounds) }),
          targets: (options.target ?? []).map((target) => path.resolve(options.cwd ?? '.', target)),
          slicesFile: options.slices && path.resolve(options.slices),
          controlFile: options.control && path.resolve(options.control),
        }),
        ...(name === 'verify' && {
          repo: path.resolve(options.repo), candidate: options.candidate, without: options.without, journey: options.journey,
        }),
      },
      laneOverrides: routes(options.lane),
      synthesizer: options.synthesizer,
      profileFile: file,
    };
    // Claude reads only the working folder and added folders, so anything else it is told to read must be refused here, not skipped in silence.
    const reach = [spec.cwd, ...spec.addDirs].map(resolvedPath);
    if (options.snapshot && (spec.addDirs.length || inside(reach[0], resolvedPath(state)) && !inside(path.join(reach[0], '.crossexam'), resolvedPath(state)))) {
      fail('For --snapshot omit --add-dir and keep state outside the fixture or under its .crossexam folder.');
    }
    for (const file of [...spec.inputs.sources, ...(spec.inputs.targets ?? [])]) {
      if (!reach.some((folder) => inside(folder, resolvedPath(file)))) fail(`${file} is outside the working folder, where agents can't be relied on to read it. Add its folder with --add-dir, or set --cwd.`);
    }
    const run = createRun(state, { workflow: name, spec });
    console.log(`Started run ${run.id}.`);
    await go(run, profile);
    break;
  }
  case 'resume': {
    const { run, release } = open(rest[0], 0);
    const fresh = ['verify', 'preserve'].includes(run.workflow);
    if (fresh && !options.profile) fail('Name the Docker profile again with --profile <file>.');
    if (run.state === 'done' && !fresh && !Object.values(run.gates).some((gate) => changedGateFiles(runDir(state, run.id), gate).length)) {
      fail(`Run ${run.id} is already done.`);
    }
    if (run.state === 'awaiting_approval' && !fresh) {
      console.log(`Run ${run.id} waits for approval of gate ${run.pause?.gate}. Rechecking the steps before it: only those whose inputs changed run again.`);
    }
    if (options.lane) run.spec.laneOverrides = { ...run.spec.laneOverrides, ...routes(options.lane) };
    // A saved run can come with a repository too, so the profile it names is trusted only when named again here.
    const { file, profile } = options.profile || !run.spec.profileFile ? profileFor(options.profile) : savedProfile(run.spec.profileFile);
    const raised = !options.profile && budgetIncrease(profile.budget, run.budget);
    if (raised) fail(`Resume would raise ${raised}. Name a trusted file with --profile to change limits.`);
    if (fresh) run.spec.profileFile = file;
    await go(run, profile, release);
    break;
  }
  case 'status': {
    if (rest[0]) {
      const run = loadRun(state, rest[0]);
      console.log(renderReport(run, runDir(state, run.id)));
      break;
    }
    for (const run of listRuns(state)) console.log(`${run.id}  ${run.state}`);
    break;
  }
  case 'pending': {
    const run = loadRun(state, rest[0]);
    const waiting = Object.entries(run.steps).filter(([, step]) => step.status === 'waiting_host');
    if (!waiting.length) console.log('No steps are waiting for a host.');
    for (const [id, step] of waiting) {
      console.log(`${id}  (${step.role}, for ${step.wanted})  prompt: ${path.join(runDir(state, run.id), 'steps', id, 'prompt.md')}`);
    }
    break;
  }
  case 'submit': {
    const [id, stepId, file] = rest;
    if (!id || !stepId || !file) fail('Usage: crossexam submit <id> <step> <file>');
    const answer = fs.readFileSync(path.resolve(file), 'utf8');
    const { run } = open(id, 5000);
    const step = run.steps[stepId];
    // An answer can be replaced until the run has used it.
    if (!['waiting_host', 'submitted'].includes(step?.status)) fail(`Step ${stepId} is not waiting for a host.`);
    const folder = path.join(runDir(state, run.id), 'steps', stepId);
    const schema = readJson(path.join(folder, 'schema.json'), null);
    if (!answer.trim()) fail(`${file} is empty.`);
    if (schema) {
      const json = parseJsonLoose(answer);
      const errors = json === undefined ? ['the answer is not JSON'] : schemaErrors(schema, json);
      if (errors.length) fail(`Not submitted. Step ${stepId} needs an answer in the format its prompt gives:\n${errors.slice(0, 10).map((line) => `  ${line}`).join('\n')}`);
    }
    const measured = {};
    for (const [name, value] of [['minutes', options.minutes], ['tokens', options.tokens]]) {
      if (value === undefined) continue;
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) fail(`--${name} expects a number, not "${value}".`);
      measured[name] = number;
    }
    writeText(path.join(folder, 'output.md'), answer);
    run.steps[stepId] = {
      ...step,
      status: 'submitted',
      submittedAt: iso(),
      ...(measured.minutes !== undefined && { durationMs: Math.round(measured.minutes * 60000) }),
      ...(measured.tokens !== undefined && { usage: { total: measured.tokens } }),
    };
    saveRun(state, run);
    appendEvent(state, run.id, { type: 'step-submitted', id: stepId });
    writeReport(state, run);
    const left = Object.values(run.steps).filter((item) => item.status === 'waiting_host').length;
    console.log(left ? `Submitted. ${left} step(s) still wait for a host.` : `Submitted. Continue with: crossexam resume ${run.id}`);
    break;
  }
  case 'approve': {
    const { run } = open(rest[0], 5000);
    if (run.snapshotMismatch || (run.spec.snapshot && run.state === 'failed')) fail('The benchmark failed. Start a fresh run before approving.');
    const dir = runDir(state, run.id);
    const waiting = (gate) => gate && (gate.status === 'awaiting' || changedGateFiles(dir, gate).length);
    const gate = options.gate ?? Object.keys(run.gates).find((name) => waiting(run.gates[name]));
    if (run.state === 'running') fail(`Run ${run.id} was interrupted. Resume it first, so that you approve what it ends with.`);
    if (!gate || !waiting(run.gates[gate])) fail('No gate is waiting.');
    if (!options.note?.trim()) fail('Approve needs --note with the approver\'s own words.');
    const fileHashes = gateHashes(dir, run.gates[gate].files);
    const missing = Object.keys(fileHashes).filter((file) => fileHashes[file] === null);
    if (missing.length) fail(`Cannot approve missing gate files: ${missing.join(', ')}.`);
    run.gates[gate] = { ...run.gates[gate], status: 'approved', note: options.note, approvedAt: iso(), approver: approverName(), fileHashes, changedFiles: [] };
    run.state = 'approved';
    saveRun(state, run);
    appendEvent(state, run.id, { type: 'gate-approved', gate, note: options.note, fileHashes });
    writeReport(state, run);
    console.log(`Approved gate ${gate}. Continue with: crossexam resume ${run.id}`);
    break;
  }
  case 'coverage': {
    if (!rest[0]) fail('Usage: crossexam coverage <manifest>');
    let manifest;
    try {
      manifest = loadManifest(path.resolve(rest[0]));
    } catch (error) {
      fail(error.code === 'ENOENT' ? `No manifest at ${rest[0]}.` : error.message);
    }
    const root = options.cwd && path.resolve(options.cwd);
    const report = coverageReport(manifest, root);
    console.log(renderCoverage(report));
    if (report.missing?.length) process.exitCode = 1;
    break;
  }
  case 'lanes': {
    const { profile } = profileFor(options.profile);
    const lanes = createLanes();
    for (const name of ['claude', 'codex']) {
      const status = await lanes[name].available(profile.lanes?.[name] ?? {});
      console.log(`${name}: ${status.ok ? 'ready' : 'unavailable'}, ${status.detail}`);
      if (!status.ok) process.exitCode = 1;
    }
    break;
  }
  default:
    fail(`Unknown command "${command}".\n\n${HELP}`);
}
