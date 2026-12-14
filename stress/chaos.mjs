// Chaos: seeded random runs of plan and hunt with fake command lines that fail, hit usage limits, throw and answer badly.
// After every stop it checks the run's invariants, then answers gates and host steps and resumes until the run is done.
// Run: node stress/chaos.mjs [firstSeed=1] [count=300]   |   node stress/chaos.mjs big [slices=100,200,400]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { execute } from '../src/engine.mjs';
import { changedGateFiles, gateHashes } from '../src/gates.mjs';
import { createRun, loadRun, runDir, saveRun } from '../src/store.mjs';
import hunt from '../src/workflows/hunt.mjs'; import plan from '../src/workflows/plan.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'bin/crossexam.mjs');
const FAULTS = ['fail', 'limit', 'throw', 'missing', 'nested', 'empty'];
const prng = (seed) => { let s = (Math.imul(seed ^ 0x9e3779b9, 2654435761) >>> 0) || 1; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32; };

function answer(required, rnd) {
  if (required.includes('complete')) { const r = rnd(); return r < 0.5 ? { complete: true, losses: [] } : r < 0.85 ? { complete: false, losses: [{ kind: 'dropped', item: 'x', source: 'Draft A', why: 'y' }] } : { complete: false, losses: [] }; }
  if (required.includes('reason')) return { verdict: ['confirmed', 'rejected', 'unverifiable'][Math.floor(rnd() * 3)], reason: 'r', evidence: 'e' };
  if (required.includes('verdict')) return { verdict: 'sound-with-fixes', findings: [] };
  return { findings: Array.from({ length: Math.floor(rnd() * 4) }, (_, i) => ({ title: `t${i}`, claim: 'c', file: 'a.js', lines: '1', mechanism: 'm', severity: 'minor',
    witness: { kind: 'failing-test', content: rnd() < 0.25 ? '' : 'x'.repeat(30) } })) };
}

export async function scenario(seed, { big = 0 } = {}) {
  const rnd = prng(seed); const int = (n) => Math.floor(rnd() * n); const pick = (list) => list[int(list.length)];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-chaos-')); const state = path.join(dir, 'state'); const target = path.join(dir, 'target');
  fs.mkdirSync(target); fs.writeFileSync(path.join(dir, 'brief.md'), '# Brief\n\nDo the work.\n');
  const name = big ? 'hunt' : pick(['plan', 'hunt']); const workflow = name === 'plan' ? plan : hunt;
  for (let i = 0; i < (big || 1 + int(10)); i += 1) fs.writeFileSync(path.join(target, `f${String(i).padStart(4, '0')}.js`), `export default ${i};\n`);
  const profile = { lanes: { claude: {}, codex: {} }, hunt: { sliceFiles: big ? 1 : 1 + int(3) },
    budget: big ? { maxAgents: 1e6, maxParallel: 4, poolActive: 2, agentMinutes: 1, totalMinutes: 1e6, pools: {} }
      : { maxAgents: 3 + int(30), maxParallel: 1 + int(4), poolActive: 1 + int(2), agentMinutes: 1, totalMinutes: 1000, pools: {} } };
  const sc = { available: { claude: big || rnd() < 0.8, codex: big || rnd() < 0.8 }, faults: big ? 0 : int(7) };
  if (!big) {
    if (rnd() < 0.2) profile.lanes.claude.pool = profile.lanes.codex.pool = 'shared';
    for (const lane of ['claude', 'codex']) if (rnd() < 0.3) profile.lanes[lane].fallback = 'host';
    if (rnd() < 0.3) profile.budget.pools[pick(['claude', 'codex', 'shared'])] = { maxAgents: 1 + int(6) };
  }
  const overrides = big ? {} : pick([{}, {}, {}, {}, { claude: 'host' }, { codex: 'host' }, { claude: 'codex' }, { codex: 'claude' }, { claude: 'host', codex: 'host' }]);
  const stats = { calls: 0, input: 0, maxAll: 0, maxPool: 0, rounds: 0, faults: {}, known: {} }; const active = { all: 0 }; const bad = [];
  const flag = (text) => { if (bad.length < 6) bad.push(text); };
  const make = (lane) => ({
    ...(lane === 'codex' && { logsCommands: true }),
    async available() { return sc.available[lane] ? { ok: true, detail: 'fake' } : { ok: false, detail: 'fake: not signed in' }; },
    async run({ id, role, schema, stepDir }) {
      const pool = profile.lanes[lane].pool ?? lane;
      stats.calls += 1; active.all += 1; active[pool] = (active[pool] ?? 0) + 1;
      stats.maxAll = Math.max(stats.maxAll, active.all); stats.maxPool = Math.max(stats.maxPool, active[pool]);
      try {
        if (!big) await new Promise((resolve) => setTimeout(resolve, int(3)));
        fs.mkdirSync(stepDir, { recursive: true }); fs.writeFileSync(path.join(stepDir, 'stdout.txt'), `${lane} ran ${id}`);
        let fault; if (sc.faults > 0 && rnd() < 0.25) { sc.faults -= 1; fault = pick(FAULTS); stats.faults[fault] = (stats.faults[fault] ?? 0) + 1; }
        if (fault === 'throw') throw new Error('lane exploded');
        const usage = { input: 10, output: 5 }; stats.input += 10;
        if (fault === 'fail') return { ok: false, error: 'fake failure', usage, meta: { durationMs: 1 } };
        if (fault === 'limit') return { ok: false, error: "You've hit your usage limit, try again at 9 PM", usage };
        if (schema) {
          let json = answer(schema.required, rnd);
          if (fault === 'missing') json = {};
          if (fault === 'nested') json = Object.fromEntries(schema.required.map((key) => [key, 'none']));
          return { ok: true, json, text: JSON.stringify(json), usage };
        }
        return { ok: true, text: fault === 'empty' ? '  ' : `${lane} ${role} for ${id}`, usage };
      } finally { active.all -= 1; active[pool] -= 1; }
    },
  });
  const lanes = { claude: make('claude'), codex: make('codex') };
  const spec = name === 'plan' ? { cwd: dir, inputs: { brief: path.join(dir, 'brief.md'), sources: [] }, laneOverrides: overrides } : { cwd: target, inputs: { targets: [target] }, laneOverrides: overrides };
  const run = createRun(state, { workflow: name, spec }); const folder = runDir(state, run.id);
  const useCli = !big && seed % 5 === 0; let tampered = big || rnd() > 0.2; let expectGate = false; let last = ''; let repeats = 0; let done = false; const started = Date.now();
  const cli = (...args) => spawnSync(process.execPath, [cliPath, ...args, '--state', state], { cwd: dir, encoding: 'utf8' });
  for (; stats.rounds < 80 && !done; stats.rounds += 1) {
    const before = stats.calls; let result;
    try { result = await execute({ state, run: loadRun(state, run.id), workflow, lanes, profile }); } catch (error) { flag(`execute threw: ${error.message}`); break; }
    const steps = Object.entries(result.steps);
    if (!['done', 'failed', 'awaiting_approval', 'waiting_host', 'paused_budget', 'paused_limit'].includes(result.state)) flag(`unknown state ${result.state}`);
    if (steps.some(([, step]) => step.status === 'running')) flag('a step is still shown as running after the run stopped');
    if (fs.existsSync(path.join(folder, 'active.json'))) flag('the lock file was left behind');
    if (stats.maxAll > profile.budget.maxParallel) flag(`ran ${stats.maxAll} agents at once, limit ${profile.budget.maxParallel}`);
    if (stats.maxPool > profile.budget.poolActive) flag(`ran ${stats.maxPool} agents at once in one pool, limit ${profile.budget.poolActive}`);
    if (result.usage.agentsStarted > profile.budget.maxAgents) flag(`started ${result.usage.agentsStarted} agents, limit ${profile.budget.maxAgents}`);
    for (const [pool, cap] of Object.entries(profile.budget.pools)) if ((result.pools?.[pool]?.agentsStarted ?? 0) > cap.maxAgents) flag(`pool ${pool} started more agents than its limit`);
    const pools = Object.values(result.pools ?? {});
    if (pools.reduce((sum, pool) => sum + pool.agentsStarted, 0) !== result.usage.agentsStarted) flag('pool agent counts do not add up to the total');
    if (result.usage.agentsStarted < stats.calls) flag('more agents ran than were counted');
    if (pools.reduce((sum, pool) => sum + pool.tokens.input, 0) !== stats.input) flag('token totals differ from what the lanes reported');
    try { fs.readFileSync(path.join(folder, 'events.ndjson'), 'utf8').trim().split('\n').forEach(JSON.parse); } catch { flag('events.ndjson has an unreadable line'); }
    if (expectGate && result.state !== 'awaiting_approval') flag(`an approved file was edited, yet the run went to ${result.state}`);
    expectGate = false;
    if (result.state === 'done') { done = true; break; }
    if (result.state === 'awaiting_approval') {
      if (useCli) { const r = cli('approve', run.id, '--note', 'ok'); if (r.status !== 0) flag(`approve failed: ${r.stderr.slice(0, 100)}`); }
      else { const fresh = loadRun(state, run.id); const gate = result.pause.gate;
        fresh.gates[gate] = { ...fresh.gates[gate], status: 'approved', note: 'ok', fileHashes: gateHashes(folder, fresh.gates[gate].files), changedFiles: [] }; fresh.state = 'approved'; saveRun(state, fresh); }
      if (!tampered) { tampered = true; expectGate = true; fs.appendFileSync(path.join(folder, loadRun(state, run.id).gates[result.pause.gate].files[0]), '\nedited\n'); }
    } else if (result.state === 'waiting_host') {
      for (const [id, step] of steps.filter(([, item]) => item.status === 'waiting_host')) {
        const schema = fs.existsSync(path.join(folder, 'steps', id, 'schema.json')) && JSON.parse(fs.readFileSync(path.join(folder, 'steps', id, 'schema.json'), 'utf8'));
        const text = schema ? JSON.stringify(answer(schema.required, rnd)) : `host answer for ${id}`;
        if (useCli) {
          const file = path.join(dir, 'answer.txt');
          if (schema && rnd() < 0.3) { fs.writeFileSync(file, '{"findings": "none", "verdict": 3}'); if (cli('submit', run.id, id, file).status === 0) flag('a malformed host answer was accepted'); }
          fs.writeFileSync(file, text); const r = cli('submit', run.id, id, file); if (r.status !== 0) flag(`submit failed: ${r.stderr.slice(0, 100)}`);
        } else { fs.writeFileSync(path.join(folder, 'steps', id, 'output.md'), text); const fresh = loadRun(state, run.id); fresh.steps[id] = { ...step, status: 'submitted' }; saveRun(state, fresh); }
      }
    } else if (result.state === 'paused_budget') {
      profile.budget.maxAgents += 10; for (const cap of Object.values(profile.budget.pools)) cap.maxAgents += 5;
    } else if (result.state === 'failed') {
      const error = result.error.split('\n')[0];
      if (/unavailable/.test(error)) sc.available = { claude: true, codex: true };
      repeats = error === last && stats.calls === before ? repeats + 1 : 0; last = error;
      if (repeats >= 3) { flag(`WEDGED: resume keeps failing without running anything: ${error.slice(0, 140)}`); break; }
    }
  }
  if (!done && !bad.some((line) => /WEDGED|execute threw/.test(line))) flag(`not done after ${stats.rounds} rounds`);
  if (done) {
    const final = loadRun(state, run.id); const calls = stats.calls;
    const again = await execute({ state, run: loadRun(state, run.id), workflow, lanes, profile });
    if (again.state !== 'done' || stats.calls !== calls) flag(`running a finished run again gave ${again.state} and ${stats.calls - calls} new agents`);
    const json = (id) => JSON.parse(fs.readFileSync(path.join(folder, 'steps', id, 'output.json'), 'utf8'));
    if (name === 'plan') {
      if (!fs.existsSync(path.join(folder, 'synthesis.md')) || final.gates.plan?.status !== 'approved' || changedGateFiles(folder, final.gates.plan).length) flag('plan finished without a valid approval');
      const loss = json('loss-check'); if (!loss.complete && !loss.losses.length && /Nothing material was lost/.test(fs.readFileSync(path.join(folder, 'loss-check.md'), 'utf8'))) stats.known['incomplete loss check reads "nothing lost"'] = 1;
      for (const id of ['draft-claude', 'draft-codex', 'synthesis']) if (!fs.readFileSync(path.join(folder, 'steps', id, 'output.md'), 'utf8').trim()) flag(`an empty answer was accepted for ${id}`);
    } else {
      const findings = JSON.parse(fs.readFileSync(path.join(folder, 'findings.json'), 'utf8'));
      const ids = Object.keys(final.steps); const hunters = ids.filter((id) => id.startsWith('hunt-')); const skeptics = ids.filter((id) => id.startsWith('skeptic-'));
      let total = 0, confirmed = 0;
      for (const id of hunters) { const out = json(id).findings; if (!Array.isArray(out)) { flag('a hunter answer whose findings are not a list was accepted'); continue; } total += out.length; }
      for (const id of skeptics) { const verdict = json(id).verdict; if (!['confirmed', 'rejected', 'unverifiable'].includes(verdict)) flag(`a skeptic verdict "${verdict}" was accepted`); if (verdict === 'confirmed') confirmed += 1;
        const hunter = `hunt-${id.slice(8).replace(/-\d+$/, '')}`; if (final.steps[hunter] && final.steps[hunter].wanted === final.steps[id].wanted) flag(`the same model family (${final.steps[id].wanted}) hunted and judged a finding`); }
      if (findings.surviving.length + findings.rejected.length !== total) flag(`findings do not add up: ${findings.surviving.length} + ${findings.rejected.length} != ${total}`);
      if (findings.surviving.length !== confirmed) flag('surviving findings differ from confirmed verdicts');
      const routed = Object.values(overrides).some((to) => to !== 'host'); const marked = [...findings.surviving, ...findings.rejected].filter((f) => f.sameFamily).length;
      if (routed && skeptics.length && marked !== skeptics.length) flag('one family answered both sides but findings.json does not mark every finding'); if (!routed && marked) flag('findings marked sameFamily without lane routing');
    }
  }
  const size = fs.statSync(path.join(folder, 'run.json')).size; const ms = Date.now() - started;
  fs.rmSync(dir, { recursive: true, force: true });
  return { seed, name, bad, stats, done, steps: stats.calls, size, ms };
}

if (process.argv[2] === 'big') {
  for (const files of (process.argv[3] ?? '100,200,400').split(',').map(Number)) {
    const r = await scenario(7, { big: files });
    console.log(`big hunt, ${files} slices: ${r.steps} agents, ${(r.ms / 1000).toFixed(1)} s, ${(r.ms / r.steps).toFixed(1)} ms per agent, run.json ${(r.size / 1024).toFixed(0)} KB, done=${r.done}${r.bad.length ? ' FLAGS ' + r.bad.join('; ') : ''}`);
  }
} else {
  const first = Number(process.argv[2] ?? 1); const count = Number(process.argv[3] ?? 300);
  const kinds = new Map(); const tally = { plan: 0, hunt: 0, done: 0, calls: 0, faults: {}, known: {} };
  for (let seed = first; seed < first + count; seed += 1) {
    const r = await scenario(seed); tally[r.name] += 1; tally.done += r.done ? 1 : 0; tally.calls += r.stats.calls;
    for (const [key, n] of Object.entries(r.stats.faults)) tally.faults[key] = (tally.faults[key] ?? 0) + n;
    for (const key of Object.keys(r.stats.known)) tally.known[key] = (tally.known[key] ?? 0) + 1;
    for (const line of r.bad) { const kind = line.replace(/\d+/g, 'N').slice(0, 150); const entry = kinds.get(kind) ?? { n: 0, seeds: [] }; entry.n += 1; if (entry.seeds.length < 4) entry.seeds.push(seed); kinds.set(kind, entry); }
  }
  console.log(`chaos: ${count} runs from seed ${first} (${tally.plan} plan, ${tally.hunt} hunt), ${tally.done} reached done, ${tally.calls} agents, faults injected ${JSON.stringify(tally.faults)}`);
  for (const [kind, entry] of [...kinds].sort((a, b) => b[1].n - a[1].n)) console.log(`  FLAG x${entry.n} (seeds ${entry.seeds.join(',')}): ${kind}`);
  for (const [kind, n] of Object.entries(tally.known)) console.log(`  known issue x${n}: ${kind}`);
  if (!kinds.size) console.log('  no invariant was broken');
  process.exitCode = kinds.size ? 1 : 0;
}
