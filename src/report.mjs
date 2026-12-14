import path from 'node:path';
import { changedGateFiles } from './gates.mjs';
import { lockedRun, runDir } from './store.mjs';
import { writeText } from './util.mjs';
import { verifyEvidence } from './verify-receipts.mjs';

const minutes = (ms) => (ms ? `${(ms / 60000).toFixed(1)} min` : '');
const count = (value) => (value ?? 0).toLocaleString('en-US');
const tokens = (usage) => {
  if (!usage) return '';
  if (usage.input === undefined && usage.total !== undefined) return `${count(usage.total)} in all, as the host reported`;
  return `${count(usage.input)} (${count(usage.cachedInput)} cached) / ${count(usage.output)}`;
};

export function blindnessText(blindness) {
  if (!blindness) return 'not checked';
  const parts = blindness.named?.length ? [`its prompt itself names ${blindness.named.join(', ')}, which can show who wrote what`] : [];
  if (!blindness.checked) parts.push(`its reads weren't checked: ${blindness.reason}`);
  else if (blindness.opened.length) parts.push("its log shows it opening the run's files, so it may have known who wrote what");
  else {
    const skipped = blindness.unchecked ? `, apart from names its prompt already contains, which weren't searched for: ${blindness.unchecked.join(', ')}` : '';
    parts.push(`its log shows no look at the run's files${skipped}`);
  }
  return parts.join('; ');
}

const attemptsOf = (step) => [...(step.attempts ?? []), step];

const NEXT = {
  awaiting_approval: (run) => `Read the gate's files, then approve in your own words: \`crossexam approve ${run.id} --note "<your words>"\`, and \`crossexam resume ${run.id}\`.`,
  waiting_host: (run) => `Fulfil the waiting steps (\`crossexam pending ${run.id}\`), submit each, then \`crossexam resume ${run.id}\`.`,
  paused_budget: (run) => `Raise the budget in the profile or spec, then \`crossexam resume ${run.id}\`.`,
  paused_limit: (run) => `A subscription reported its usage limit. Wait for it to reset, then \`crossexam resume ${run.id}\`; finished steps are reused.`,
  interrupted: (run) => `The process running it stopped before it could record why. \`crossexam resume ${run.id}\` continues; finished steps are reused.`,
  failed: (run) => `Read the error and the failed step's stderr.txt, fix the cause, then \`crossexam resume ${run.id}\`.`,
  done: () => 'Nothing. The run is finished.',
};

// Runs from before 0.1's receipt hash can't show whether their result file was edited.
const unbound = (run) => (run.output?.resultHash ? null : "This run did not record its receipt's hash. Resume to refresh the evidence.");

export function renderReport(run, dir) {
  const rows = Object.entries(run.steps).map(
    ([id, step]) =>
      `| ${id} | ${step.lane}${step.wanted && step.wanted !== step.lane ? ` (for ${step.wanted})` : ''} | ${step.role} | ${step.status}${step.attempts?.length ? `, attempt ${step.attempts.length + 1}` : ''} | ${minutes(step.durationMs)} | ${tokens(step.usage)} |`,
  );
  const earlier = Object.entries(run.steps).flatMap(([id, step]) =>
    (step.attempts ?? []).map(
      (attempt, index) =>
        `- ${id}, attempt ${index + 1}: ${attempt.status}${attempt.durationMs ? `, ${minutes(attempt.durationMs)}` : ''}${attempt.usage ? `, tokens ${tokens(attempt.usage)}` : ''}${attempt.blindness ? `; ${blindnessText(attempt.blindness)}` : ''}${attempt.error ? `. ${attempt.error.split('\n')[0].slice(0, 200)}` : ''}`,
    ),
  );
  const blind = Object.entries(run.steps)
    .filter(([, step]) => step.blindness)
    .map(([id, step]) => `- ${id}: ${blindnessText(step.blindness)}.`);
  const totals = Object.values(run.steps).flatMap(attemptsOf).reduce(
    (sum, step) => ({
      input: sum.input + (step.usage?.input ?? 0),
      cachedInput: sum.cachedInput + (step.usage?.cachedInput ?? 0),
      output: sum.output + (step.usage?.output ?? 0),
      host: sum.host + (step.usage?.input === undefined ? (step.usage?.total ?? 0) : 0),
    }),
    { input: 0, cachedInput: 0, output: 0, host: 0 },
  );
  let expired = false;
  const gates = Object.entries(run.gates).map(([name, gate]) => {
    const changed = gate.status === 'approved' && dir ? changedGateFiles(dir, gate) : gate.changedFiles ?? [];
    const old = gate.status === 'approved' && !gate.fileHashes; // recorded before approvals were tied to file contents
    const status = gate.status === 'approved' && changed.length ? 'approval expired' : gate.status;
    if (status === 'approval expired') expired = true;
    return `- **${name}**: ${status}${gate.note ? `, with the note "${gate.note}"` : ''}${gate.files ? `. Files: ${gate.files.join(', ')}` : ''}${changed.length ? `. ${old ? "It doesn't say what the files contained, so it needs renewing" : `Files changed since approval: ${changed.join(', ')}`}` : ''}`;
  });
  const preserve = run.workflow === 'preserve';
  const verification = (run.workflow === 'verify' || preserve) && dir ? verifyEvidence(dir, run.output?.resultHash) ?? unbound(run) : undefined;
  let state = run.state;
  if (state === 'running' && dir && !lockedRun(dir)) state = 'interrupted'; // its process died without recording why
  if (verification && (state === 'done' || (preserve && ['approved', 'awaiting_approval'].includes(state)))) state = 'stale';
  if (expired && ['approved', 'done'].includes(state)) state = 'awaiting_approval';
  return [
    `# crossexam run ${run.id}`,
    '',
    `Workflow \`${run.workflow}\`. State **${state}**. Elapsed ${minutes(run.elapsedMs) || '0 min'}. Agents started: ${run.usage.agentsStarted}. Tokens reported: ${count(totals.input)} in, ${count(totals.cachedInput)} of them cached, and ${count(totals.output)} out.${totals.host ? ` Host steps reported ${count(totals.host)} more in all.` : ''}`,
    '',
    `**Next:** ${(NEXT[state] ?? (() => `\`crossexam resume ${run.id}\``))(run)}`,
    '',
    ...(Object.keys(run.pools ?? {}).length ? ['## Pools', '', ...Object.entries(run.pools).map(([name, pool]) => `- **${name}**: ${pool.agentsStarted} started, ${minutes(pool.usedMs) || '0 min'}, tokens ${count(pool.tokens.input)} in (${count(pool.tokens.cachedInput)} cached) / ${count(pool.tokens.output)} out${pool.tokens.host ? `, ${count(pool.tokens.host)} from host steps` : ''}${pool.limit ? `. Usage limit: ${pool.limit.message}` : ''}`), ''] : []),
    '## Steps',
    '',
    '| Step | Lane | Role | Status | Time | Tokens in (cached) / out |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    ...(earlier.length ? ['## Earlier attempts', '', 'Their files are under each step\'s `attempts` folder, and their tokens are in the totals above.', '', ...earlier, ''] : []),
    ...(blind.length ? ['## Blind steps', '', "These steps weren't told who wrote what. crossexam searched their command logs for the run's files:", '', ...blind, ''] : []),
    ...(gates.length ? ['## Gates', '', ...gates, ''] : []),
    ...(verification ? ['## Verification', '', verification, ''] : []),
    ...(verification === null && preserve && run.output ? ['## Preservation', '', `Verdict **${run.output.verdict}**. Read \`preservation.md\` and \`preservation.json\` in \`${dir}\`.`, ''] : []),
    ...(verification === null && !preserve && run.output?.evidence ? ['## Verification', '', `The journey's tests passed. Evidence in \`${run.output.evidence}\`. crossexam did not check that a browser made the screenshots. Open them before relying on this pass.`, ''] : []),
    ...(run.error ? ['## Error', '', '```', run.error.split('\n').slice(0, 8).join('\n'), '```', ''] : []),
  ].join('\n');
}

export function writeReport(state, run) {
  const dir = runDir(state, run.id);
  return writeText(path.join(dir, 'report.md'), renderReport(run, dir));
}
