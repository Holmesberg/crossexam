// Keep model text inert, including Markdown links, HTML and fenced blocks.
const quote = text => String(text).replaceAll('\r', '').split('\n').map(line => '    ' + line).join('\n');
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(2) : 'unknown';
const tokens = n => Number.isSafeInteger(n) && n >= 0 ? n : 'unknown';

export function reviewSummary(r) {
  const lines = ['# CrossExam / ' + r.status, '', 'Item ' + r.item + ' · `' + r.id + '` · ' +
    seconds(Date.parse(r.ended) - Date.parse(r.started)) + ' seconds', '', 'Base `' + r.base + '`', ''];
  if (r.branch) lines.push('**Review the change and tests before deciding whether to ship.**',
    '', 'Local branch `' + r.branch.name + '` · commit `' + r.branch.commit + '`', '');
  else lines.push('No review branch recorded.', '');
  if (r.message) lines.push(quote(r.message), '');
  lines.push('## Approved behavior', '', quote(r.promises.join('\n')), '');
  if (r.disclose) lines.push('Additional attempt after disclosure on `' + r.disclose + '`.', '');
  if (r.baseline) {
    lines.push('## Original revision', '', r.baseline.old.tests.length + ' existing tests · ' +
      r.baseline.old.tests.filter(t => t.outcome === 'failed').length + ' failures', '');
    for (const p of r.baseline.probes) lines.push('- ' + p.kind + ' · ' + p.outcome + ' across ' + p.receipts.length + ' runs');
    lines.push('');
  }
  for (const [n, a] of r.attempts.entries()) {
    lines.push('## Candidate ' + (n + 1), '');
    if (a.repair.note) lines.push('Repairer', '', quote(a.repair.note), '');
    if (a.check) {
      lines.push('| Check | Original | Candidate |', '|---|---|---|');
      for (const p of a.check.probes) lines.push('| ' + p.kind + ' | ' + p.before + ' | ' + p.after + ' |');
      for (const { pair, action } of a.attacks) lines.push('| Challenge · ' + action + ' | ' + pair.before + ' | ' + pair.after + ' |');
      lines.push('');
      if (a.check.probes.some(p => p.after === 'unreliable') || a.attacks.some(x => x.action === 'unreliable'))
        lines.push('An unreliable check ran on some version and stopped or disappeared here. It blocks the branch without demonstrating a defect.', '');
      if (a.check.reasons.length) lines.push(quote(a.check.reasons.join('\n')), '');
    }
    if (a.review) lines.push('Fresh review', '', quote(a.review), '');
    if (a.package) lines.push('Combined suite · ' + (a.package.valid ? 'preserved' : 'failed'), '');
  }
  lines.push('## Evidence and consumption', '', r.objections.length + ' recorded objections, separate issues or inconclusive tests. Read the review notes as well.', '');
  if (r.calls.length) {
    lines.push('| Step | Participant | Input | Output | Seconds |', '|---|---|---:|---:|---:|');
    for (const c of r.calls) lines.push('| ' + c.role + ' | ' + (c.model ?? c.lane) + ' | ' +
      tokens(c.usage?.input) + ' | ' + tokens(c.usage?.output) + ' | ' + seconds(c.durationMs) + ' |');
    lines.push('', 'Reported token counts include cache traffic in input and reasoning in output where reported. Missing usage remains unknown.', '');
  }
  lines.push('Keep this folder private. [Inspect the full record](report.json) for test identities, examples, objections and receipt paths.', '');
  return lines.join('\n');
}
