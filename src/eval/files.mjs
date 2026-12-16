import fs from 'node:fs';
import path from 'node:path';
import { parseJsonLoose, readJson, sha256, stable } from '../util.mjs';
import { check, key, index, makePacket, calibrate, score, referenceItems } from './score.mjs';
import { summarize } from './history.mjs';

function bound(dir, filename, hash) {
  const bytes = fs.readFileSync(path.join(dir, filename));
  check(hash && sha256(bytes) === hash, 'Missing or changed run evidence for ' + filename);
  return bytes.toString('utf8');
}

function huntResult(dir, run) {
  const data = JSON.parse(bound(dir, 'findings.json', run.output?.findingsHash));
  const raw = index(data.raw, 'finding');
  const classifications = index(data.classifications, 'classification');
  const ids = new Map();
  const claims = [];
  const timeline = new Map((data.communication?.events ?? []).map(event => [event.step, event.round]));
  const passes = new Map(Object.entries(run.steps).filter(([, step]) => step.role === 'hunter')
    .map(([step, record]) => [step, { step, lane: record.lane, ids: [], round: timeline.get(step) ?? 0,
      elapsedMs: Date.parse(record.finishedAt) - Date.parse(run.createdAt) }]));
  for (const { id, title, claim, file, lines, mechanism, severity, witness } of raw.values()) {
    const label = 'f' + (claims.length + 1);
    ids.set(id, label);
    const author = passes.get('hunt-' + id.replace(/-\d+$/, ''));
    check(author, 'Missing discovery step for ' + id);
    author.ids.push(label);
    claims.push({ id: label, title, claim, file, lines, mechanism, severity, witness });
    check(classifications.has(id), 'Missing assessment for ' + id);
  }
  const retained = data.surviving.filter(item => !item.planted).map(item => ids.get(item.id));
  const reviewed = ['scripted','critique'].includes(data.strategy);
  const supported = reviewed ? data.classifications.filter(r => r.assessment === 'supported').map(r => ids.get(r.id)) : null;
  return { strategy: data.strategy, content: { claims }, selection: { retained, supported,
    pendingRequests: data.communication?.verification.length, stop: data.communication?.state, passes: [...passes.values()] } };
}

function textResult(dir, run) {
  const step = id => bound(dir, 'steps/' + id + '/output.md', run.steps[id]?.outputHash);
  if (run.workflow === 'plan') {
    const loss = parseJsonLoose(step('loss-check'));
    const final = step(!loss.complete && loss.losses.length ? 'revision' : 'synthesis');
    check(bound(dir, 'synthesis.md', run.published?.['synthesis.md']).startsWith(final.trimEnd() + '\n'), 'Synthesis mismatch.');
    return { strategy: 'scripted', content: { answers: [step('draft-claude'), step('draft-codex')], reviews: [], final } };
  }
  const data = JSON.parse(bound(dir, 'task.json', run.published?.['task.json']));
  return { strategy: data.strategy, content: { answers: data.answers.map(a => a.text), reviews: data.reviews.map(r => r.text) } };
}

function usage(run) {
  const steps = Object.values(run.steps);
  const attempts = steps.flatMap(step => [...(step.attempts ?? []), step]);
  let tokens = 0;
  let missing = 0;
  for (const { usage } of attempts) {
    const n = usage?.total ?? (usage?.input + usage?.output);
    if (Number.isSafeInteger(n) && n >= 0) tokens += n;
    else missing++;
  }
  check(Number.isSafeInteger(tokens), 'Token total out of range.');
  const breakdown = attempts.every(({ usage: u }) => u && [u.input,u.output,u.cachedInput].every(n => Number.isSafeInteger(n) && n >= 0) &&
    u.input >= u.cachedInput) ? attempts.reduce((sum, { usage: u }) => ({
      cached: sum.cached + u.cachedInput, uncached: sum.uncached + u.input - u.cachedInput, output: sum.output + u.output,
    }), { cached: 0, uncached: 0, output: 0 }) : null;
  const agents = [...new Set(steps.map(s => [s.lane, s.model || 'unspecified', s.effort || 'default', s.sandbox || 'unverified'].join('/')))].sort();
  const wallMs = Date.parse(run.updatedAt) - Date.parse(run.createdAt);
  check(Number.isFinite(wallMs) && wallMs >= 0 && Number.isFinite(run.elapsedMs) && run.elapsedMs >= 0, 'Invalid timing.');
  return { agents, breakdown, budget: run.budget, attempts: attempts.length,
    tokens: missing ? null : tokens, knownTokens: tokens, missing, wallMs, activeMs: run.elapsedMs };
}

function open(file) {
  const resolve = name => path.resolve(path.dirname(file), name);
  const suite = readJson(file);
  const cases = index(suite.cases, 'case');
  const samples = index(suite.samples, 'sample');
  check(suite.version === 1 && cases.size && samples.size, 'Expected version 1 with cases and samples.');
  for (const item of cases.values()) referenceItems(item);
  function load(sample) {
    const reference = cases.get(sample.case);
    check(reference && Number.isSafeInteger(sample.trial) && sample.trial > 0, 'Unknown case or invalid trial for ' + sample.id);
    const dir = resolve(sample.run);
    const run = readJson(path.join(dir, 'run.json'));
    check(!run.snapshotMismatch, 'Inputs changed during the run.');
    check(['hunt','task','plan'].includes(run.workflow), 'Expected a hunt, task or plan result.');
    check(run.state === 'done' || (run.workflow !== 'hunt' && ['approved','awaiting_approval'].includes(run.state)), 'Incomplete run ' + run.id);
    const { content, strategy, selection } = run.workflow === 'hunt' ? huntResult(dir, run) : textResult(dir, run);
    const packet = makePacket(reference, run.snapshot ? { ...content, snapshot: run.snapshot } : content);
    return { packet, selection, meta: { id: sample.id, case: reference.id, trial: sample.trial, run: key(run.id),
      workflow: run.workflow, state: run.state, snapshot: run.snapshot ?? null, strategy: key(strategy), arm: key(sample.arm ?? strategy),
      digest: packet.grade.digest, ...usage(run) } };
  }
  return { suite, cases, samples, load, resolve };
}

export function packet(file, sampleId) {
  const { samples, load } = open(file);
  check(samples.has(sampleId), 'Unknown sample ' + sampleId);
  return load(samples.get(sampleId)).packet;
}

export function evaluate(file) {
  const { suite, cases, samples, load, resolve } = open(file);
  const calibration = suite.calibration ? calibrate(suite.calibration) : null;
  if (calibration) {
    for (const item of suite.calibration.examples) check(!cases.has(item.id) && !samples.has(item.id), 'Calibration overlaps the evaluation set.');
  }
  const rows = [];
  for (const sample of samples.values()) {
    try {
      const { packet, selection, meta } = load(sample);
      const grade = readJson(resolve(sample.grade));
      rows.push({ ...meta, grader: grade.by === 'judge' ? 'judge/' + calibration?.id : grade.by,
        ...score(packet, grade, selection, calibration) });
    } catch (error) {
      throw new Error('Sample ' + sample.id + ' — ' + error.message);
    }
  }
  for (const row of rows) {
    if (!row.investigation) continue;
    const { causalRecall, causeAccuracy, verifiedDistinct, firstVerifiedReportMs } = row.investigation;
    Object.assign(row, { causalRecall, causeAccuracy, verifiedDistinct, firstVerifiedReportMs });
  }
  const observed = new Set(rows.map(row => row.case));
  check([...cases.keys()].every(id => observed.has(id)), 'A case has no observations.');
  return { version: 1, calibration, references: sha256(stable(suite.cases)), ...summarize(rows, suite.comparison) };
}
