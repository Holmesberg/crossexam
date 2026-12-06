import path from 'node:path';
import { runDir } from './store.mjs';
import { writeText } from './util.mjs';

const minutes = (ms) => (ms ? `${(ms / 60000).toFixed(1)} min` : '');
const count = (value) => (value ?? 0).toLocaleString('en-US');
const tokens = (usage) => {
  if (!usage) return '';
  if (usage.input === undefined && usage.total !== undefined) return `${count(usage.total)} in all, as the host reported`;
  return `${count(usage.input)} (${count(usage.cachedInput)} cached) / ${count(usage.output)}`;
};

const NEXT = {
  awaiting_approval: (run) => `Read the gate's files, then approve in your own words: \`crossexam approve ${run.id} --note "<your words>"\`, and \`crossexam resume ${run.id}\`.`,
  waiting_host: (run) => `Fulfil the waiting steps (\`crossexam pending ${run.id}\`), submit each, then \`crossexam resume ${run.id}\`.`,
  paused_budget: (run) => `Raise the budget in the profile or spec, then \`crossexam resume ${run.id}\`.`,
  failed: (run) => `Read the error and the failed step's stderr.txt, fix the cause, then \`crossexam resume ${run.id}\`.`,
  done: () => 'Nothing. The run is finished.',
};

export function renderReport(run) {
  const rows = Object.entries(run.steps).map(
    ([id, step]) =>
      `| ${id} | ${step.lane}${step.wanted && step.wanted !== step.lane ? ` (for ${step.wanted})` : ''} | ${step.role} | ${step.status} | ${minutes(step.durationMs)} | ${tokens(step.usage)} |`,
  );
  const totals = Object.values(run.steps).reduce(
    (sum, step) => ({
      input: sum.input + (step.usage?.input ?? 0),
      cachedInput: sum.cachedInput + (step.usage?.cachedInput ?? 0),
      output: sum.output + (step.usage?.output ?? 0),
      host: sum.host + (step.usage?.input === undefined ? (step.usage?.total ?? 0) : 0),
    }),
    { input: 0, cachedInput: 0, output: 0, host: 0 },
  );
  const gates = Object.entries(run.gates).map(
    ([name, gate]) => `- **${name}**: ${gate.status}${gate.note ? `, with the note "${gate.note}"` : ''}${gate.files ? `. Files: ${gate.files.join(', ')}` : ''}`,
  );
  return [
    `# crossexam run ${run.id}`,
    '',
    `Workflow \`${run.workflow}\`. State **${run.state}**. Elapsed ${minutes(run.elapsedMs) || '0 min'}. Agents started: ${run.usage.agentsStarted}. Tokens reported: ${count(totals.input)} in, ${count(totals.cachedInput)} of them cached, and ${count(totals.output)} out.${totals.host ? ` Host steps reported ${count(totals.host)} more in all.` : ''}`,
    '',
    `**Next:** ${(NEXT[run.state] ?? (() => `\`crossexam resume ${run.id}\``))(run)}`,
    '',
    '## Steps',
    '',
    '| Step | Lane | Role | Status | Time | Tokens in (cached) / out |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    ...(gates.length ? ['## Gates', '', ...gates, ''] : []),
    ...(run.error ? ['## Error', '', '```', run.error.split('\n').slice(0, 8).join('\n'), '```', ''] : []),
  ].join('\n');
}

export function writeReport(state, run) {
  return writeText(path.join(runDir(state, run.id), 'report.md'), renderReport(run));
}
