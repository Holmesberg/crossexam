// Offline study compiler. It never starts a model, reads credentials or opens a target.
import { check, index, key } from './score.mjs';
import { sha256, stable } from '../util.mjs';

export const arms = {
  A: { strategy: 'single', lead: 'codex' },
  B: { strategy: 'single', lead: 'claude' },
  C: { strategy: 'repeat', lead: 'codex' },
  D: { strategy: 'repeat', lead: 'claude' },
  E: { strategy: 'independent' },
  F: { strategy: 'critique' },
  G: { strategy: 'reinvestigate', rounds: 1 },
  H: { strategy: 'collaborate', rounds: 3 },
  I: { strategy: 'scripted' },
  P: { strategy: 'private-followup', rounds: 1 },
};
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
const lanes = ['codex', 'claude'];

export function plan({ seed, cases, repetitions, models, objective, armIds = Object.keys(arms) }) {
  key(seed);
  check(digest(objective), 'Supply the objective digest.');
  check(positive(repetitions) && repetitions <= 1000 && index(cases, 'case').size > 0, 'Invalid trial count or cases.');
  check(Array.isArray(armIds) && armIds.length && armIds.every(a => Object.hasOwn(arms, a)) &&
    new Set(armIds).size === armIds.length, 'Invalid or repeated arm.');
  const pins = {};
  for (const lane of lanes) {
    const model = models?.[lane];
    check(model && key(model.id) && key(model.effort) && key(model.cli), 'Missing model pin.');
    pins[lane] = { id: model.id, effort: model.effort, cli: model.cli };
  }
  const order = (items, salt) => items.map(item => [sha256(stable([seed, salt, item])),item])
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([,item]) => item);
  const trials = [];
  const trees = new Set();
  for (const { id, snapshot } of cases) {
    check(digest(snapshot) && !trees.has(snapshot), 'Each case requires a unique frozen snapshot.');
    trees.add(snapshot);
    for (let trial = 1; trial <= repetitions; trial++) trials.push({ id, snapshot, trial });
  }
  const rows = order(trials, 'blocks').flatMap(block => order(armIds, block).map(arm => {
    const inputs = { ...arms[arm] };
    if (arm === 'H') inputs.lead = lanes[(parseInt(sha256(seed + '/' + block.id)[0], 16) + block.trial) % 2];
    return { ...block, arm, inputs };
  }));
  const schedule = { version: 1, seed, objective, models: pins, rows };
  return { ...schedule, digest: sha256(stable(schedule)) };
}

// Check independently collected evidence before issuing a single trial spec.
// A signed-in CLI alone cannot attest to a particular model or disable overage.
export function prepare(schedule, position, attestation) {
  const { digest: signature, ...payload } = schedule;
  check(signature === sha256(stable(payload)), 'Study manifest changed.');
  const row = schedule.rows[position];
  check(Number.isSafeInteger(position) && row, 'Unknown trial.');
  check(attestation?.snapshot === row.snapshot && attestation.objective === schedule.objective &&
    attestation.isolated === true && attestation.immutable === true && digest(attestation.environment) &&
    digest(attestation.tools), 'Missing verified isolation, environment, tools or target.');
  const configs = {};
  for (const lane of lanes) {
    const observed = attestation[lane];
    const pin = schedule.models[lane];
    check(observed?.subscription === true && observed.overage === false && observed.tools === attestation.tools &&
      observed.id === pin.id && observed.cli === pin.cli && Array.isArray(observed.efforts) &&
      observed.efforts.includes(pin.effort) && digest(observed.receipt), 'Missing or mismatched lane evidence for ' + lane);
    configs[lane] = { model: pin.id, effort: pin.effort };
  }
  const { agentMinutes, totalMinutes, maxAgents } = attestation.budget ?? {};
  check([agentMinutes, totalMinutes, maxAgents].every(positive), 'Supply positive resource caps.');
  return { study: signature, position, evidence: sha256(stable(attestation)), snapshot: true,
    workflow: 'hunt', inputs: { ...row.inputs }, profile: { lanes: configs,
      budget: { maxAgents, agentMinutes, totalMinutes, maxParallel: 2, poolActive: 1 } } };
}

export function auditTrial(schedule, position, run, receipts, attestation) {
  const spec = prepare(schedule, position, attestation);
  const row = schedule.rows[position];
  const errors = new Set();
  if (!row || run.snapshot !== row.snapshot || run.snapshotMismatch || run.workflow !== 'hunt' ||
      !Object.entries(row.inputs).every(([k,v]) => run.spec?.inputs?.[k] === v)) errors.add('target or strategy');
  if (!Object.entries(spec.profile.budget).every(([k,v]) => run.budget?.[k] === v) ||
      run.spec?.inputs?.controlFile || run.spec?.inputs?.slicesFile || Object.keys(run.spec?.laneOverrides ?? {}).length) errors.add('settings');
  if (run.state !== 'done') errors.add('incomplete');
  const steps = Object.entries(run.steps);
  if (steps.length > spec.profile.budget.maxAgents) errors.add('over budget');
  const hunters = steps.filter(([,step]) => step.role === 'hunter');
  const wanted = hunters.map(([,step]) => step.wanted);
  const lead = row.inputs.lead;
  const sessions = new Set();
  if (run.spec?.snapshot !== true || run.spec?.inputs?.rounds !== row.inputs.rounds) errors.add('input settings');
  if (run.spec?.inputs?.strategy !== 'scripted' && steps.some(([,step]) =>
    step.role !== 'hunter' && !(row.arm === 'F' && step.role === 'skeptic'))) errors.add('unexpected role');
  const count = lane => wanted.filter(w => w === lane).length;
  if (!hunters.length || (row.arm === 'I' ? false : ['A','B','C','D'].includes(row.arm)
      ? count(lead) !== (row.inputs.strategy === 'repeat' ? 2 : 1) || wanted.some(l => l !== lead)
      : count('claude') !== count('codex') || count('codex') < (row.inputs.rounds ? 2 : 1) ||
        count('codex') > 1 + (row.inputs.rounds ?? 0))) errors.add('missing or unexpected passes');
  for (const [id, step] of steps) {
    const pin = schedule.models[step.wanted];
    const receipt = receipts?.[id];
    if (!pin || step.status !== 'done' || step.lane !== step.wanted || step.sandbox !== 'read-only' ||
        step.model !== pin.id || step.effort !== pin.effort || receipt?.actualModel !== pin.id ||
        receipt?.cli !== pin.cli || receipt?.effort !== pin.effort || !digest(receipt?.prompt) || receipt.prompt !== step.promptHash ||
        receipt?.environment !== attestation.environment || receipt?.tools !== attestation.tools || receipt?.isolated !== true) errors.add('unverified ' + id);
    if (!step.session || sessions.has(step.session)) errors.add('missing or reused context ' + id);
    sessions.add(step.session);
    if (step.attempts?.length) errors.add('retried ' + id);
    if (![step.usage?.input,step.usage?.cachedInput,step.usage?.output,step.durationMs].every(n => Number.isSafeInteger(n) && n >= 0)
      || step.usage.cachedInput > step.usage.input) errors.add('missing usage ' + id);
  }
  return { eligible: !errors.size, state: run.state, errors: [...errors] };
}
