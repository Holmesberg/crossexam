import fs from 'node:fs';
import path from 'node:path';
import { changedGateFiles } from './gates.mjs';
import { addUsage, isUsageLimit, poolBlock, poolName, poolState } from './pools.mjs';
import { DEFAULT_BUDGET, validateBudget } from './profile.mjs';
import { redact } from './redact.mjs';
import { acquire, appendEvent, runDir, saveRun } from './store.mjs';
import { writeReport } from './report.mjs';
import { iso, parseJsonLoose, schemaErrors, sha256, stable, stopLeftAgents, writeJson, writeText } from './util.mjs';

export class Pause extends Error {
  constructor(state, detail = {}) {
    super(`Run paused: ${state}`);
    this.name = 'Pause';
    this.state = state;
    this.detail = detail;
  }
}

export { DEFAULT_BUDGET };
const STEP_ID = /^[a-z0-9][a-z0-9-]*$/;

// `release` comes from a caller that already holds the run's lock, so that it could load the run safely.
export async function execute({ state, run, workflow, lanes, profile = {}, release = acquire(state, run.id) }) {
  try {
    return await executeLocked({ state, run, workflow, lanes, profile });
  } finally {
    release();
  }
}

async function executeLocked({ state, run, workflow, lanes, profile }) {
  const startedAt = Date.now();
  const budget = { ...DEFAULT_BUDGET, ...(profile.budget ?? {}), ...(run.spec.budget ?? {}) };
  run.budget = budget;
  run.state = 'running';
  delete run.pause;
  delete run.error;
  for (const pool of Object.values(run.pools ?? {})) delete pool.limit; // resuming means the owner expects the limit to be over
  saveRun(state, run);
  appendEvent(state, run.id, { type: 'execute', budget });
  for (const left of stopLeftAgents(path.join(runDir(state, run.id), 'steps'))) appendEvent(state, run.id, { type: 'left-agent-stopped', ...left });
  let fingerprint;
  try {
    if (profile.budget !== undefined) validateBudget(profile.budget);
    if (run.spec.budget !== undefined) validateBudget(run.spec.budget);
    const context = createContext({ state, run, lanes, profile, budget, startedAt });
    if (run.spec.snapshot) {
      if (run.snapshotMismatch) throw new Error('The benchmark inputs changed. Start a fresh run.');
      const { snapshot } = await import('./eval/snapshot.mjs');
      fingerprint = () => snapshot(run.spec.inputs, profile, run.spec.cwd);
      const hash = fingerprint();
      if (run.snapshot && hash !== run.snapshot) throw new Error('The benchmark inputs changed. Start a fresh run.');
      run.snapshot = hash;
      saveRun(state, run);
    }
    run.output = await workflow.run(context, run.spec.inputs ?? {});
    run.state = 'done';
  } catch (error) {
    if (error instanceof Pause) {
      run.state = error.state;
      run.pause = error.detail;
    } else {
      run.state = 'failed';
      run.error = String(error?.stack ?? error);
    }
  } finally {
    if (fingerprint && run.snapshot) {
      try {
        if (fingerprint() !== run.snapshot) throw new Error('The benchmark inputs changed during execution. Start a fresh run.');
      } catch (error) {
        run.snapshotMismatch = true;
        run.state = 'failed';
        run.error = error.message;
      }
    }
    run.elapsedMs += Date.now() - startedAt;
    saveRun(state, run);
    appendEvent(state, run.id, { type: 'stop', state: run.state, pause: run.pause, error: run.error?.split('\n')[0] });
    writeReport(state, run);
  }
  return run;
}

function createContext({ state, run, lanes, profile, budget, startedAt }) {
  const dir = runDir(state, run.id);
  const availability = new Map();
  const waiting = [];
  const slots = new Map();
  const slot = (key, size) => slots.get(key) ?? slots.set(key, { size, active: 0, waiting: [] }).get(key);
  const take = (key, size) => {
    const entry = slot(key, size);
    return entry.active < entry.size ? (entry.active += 1, Promise.resolve()) : new Promise((resolve) => entry.waiting.push(resolve));
  };
  const free = (key) => {
    const entry = slots.get(key);
    const next = entry.waiting.shift();
    if (next) next();
    else entry.active -= 1;
  };
  const reserved = new Map();
  const poolCap = (name) => budget.pools?.[name] ?? {};
  const save = () => saveRun(state, run);
  const log = (event) => appendEvent(state, run.id, event);
  const stepDir = (id) => path.join(dir, 'steps', id);
  const slash = (text) => text.toLowerCase().replace(/\\+/g, '/');
  const root = slash(path.resolve(state));
  const drive = root.match(/^([a-z]):(\/.*)$/);
  const markers = [root, ...(drive ? [`/${drive[1]}${drive[2]}`] : []), `${root.split('/').at(-1)}/runs/`, slash(run.id)];
  const reveals = (blind) => [...new Set([...markers, ...(Array.isArray(blind) ? blind.map(slash) : [])])];

  function blindness(folder, lane, prompt, blind) {
    const shown = slash(prompt);
    const named = (Array.isArray(blind) ? blind.map(slash) : []).filter((marker) => shown.includes(marker));
    const hint = named.length ? { named } : {};
    if (lane === 'host') return { checked: false, reason: 'answered outside crossexam', ...hint };
    if (!lanes[lane]?.logsCommands) return { checked: false, reason: `the ${lane} lane doesn't log the agent's commands`, ...hint };
    const file = path.join(folder, 'stdout.txt');
    if (!fs.existsSync(file)) return { checked: false, reason: 'no command log was kept', ...hint };
    const text = slash(fs.readFileSync(file, 'utf8'));
    const all = reveals(blind);
    const unchecked = all.filter((marker) => shown.includes(marker) && !named.includes(marker));
    const hits = [];
    for (const marker of all.filter((item) => !shown.includes(item))) {
      for (let at = text.indexOf(marker), found = 0; at >= 0 && found < 50; at = text.indexOf(marker, at + 1), found += 1) hits.push([at, at + marker.length]);
    }
    const places = [];
    for (const [start, end] of hits.sort((a, b) => a[0] - b[0])) {
      const last = places.at(-1);
      if (last && start <= last[1] + 200) last[1] = Math.max(last[1], end);
      else places.push([start, end]);
    }
    const opened = places.slice(0, 3).map(([start, end]) => text.slice(Math.max(0, start - 80), Math.min(end + 80, start + 400)));
    return { checked: true, opened, ...(places.length > 3 && { places: places.length }), ...hint, ...(unchecked.length && { unchecked }) };
  }

  function setAside(id, record, blind) {
    if (!record || record.status === 'waiting_host') return record?.attempts ?? [];
    const { attempts = [], ...previous } = record;
    const folder = stepDir(id);
    const target = path.join(folder, 'attempts', String(attempts.length + 1));
    if (fs.existsSync(folder)) {
      fs.mkdirSync(target, { recursive: true });
      for (const name of fs.readdirSync(folder)) if (name !== 'attempts') fs.renameSync(path.join(folder, name), path.join(target, name));
    }
    const promptFile = path.join(target, 'prompt.md');
    if (blind && !previous.blindness && fs.existsSync(promptFile)) previous.blindness = blindness(target, previous.lane, fs.readFileSync(promptFile, 'utf8'), blind);
    log({ type: 'attempt-kept', id, attempt: attempts.length + 1, status: previous.status });
    return [...attempts, previous];
  }

  // The command line whose sign-in, settings and allowance a step uses. A host stands in for the lane it was asked as.
  function answering(wanted) {
    const routed = run.spec.laneOverrides?.[wanted];
    return routed && routed !== 'host' ? routed : wanted;
  }

  async function resolveLane(wanted) {
    if (run.spec.laneOverrides?.[wanted] === 'host') return 'host';
    wanted = answering(wanted);
    if (wanted === 'host') return 'host';
    if (!lanes[wanted]) throw new Error(`Unknown lane ${wanted}.`);
    if (!availability.has(wanted)) availability.set(wanted, await lanes[wanted].available(profile.lanes?.[wanted] ?? {}));
    const status = availability.get(wanted);
    if (status.ok) return wanted;
    if (profile.lanes?.[wanted]?.fallback === 'host') {
      log({ type: 'lane-fallback', wanted, to: 'host', reason: status.detail });
      return 'host';
    }
    throw new Error(`Lane ${wanted} is unavailable: ${status.detail}`);
  }

  function finishFromFiles(id, schema) {
    const text = fs.readFileSync(path.join(stepDir(id), 'output.md'), 'utf8');
    const recorded = run.steps[id]?.outputHash;
    if (recorded && recorded !== sha256(text)) throw new Error('The saved answer changed.');
    if (!schema) {
      if (!text.trim()) throw new Error(`Step ${id}: the answer is empty.`);
      return { text, json: undefined };
    }
    const json = parseJsonLoose(text);
    const errors = json === undefined ? ['the answer is not JSON'] : schemaErrors(schema, json);
    if (errors.length) throw new Error(`Step ${id}: ${errors.slice(0, 3).join('; ')}.`);
    writeJson(path.join(stepDir(id), 'output.json'), json);
    return { text: JSON.stringify(json, null, 2), json };
  }

  function hostStep({ id, hash, wanted, role, prompt, schema, blind }) {
    const record = run.steps[id];
    if (record?.hash === hash && record.status === 'submitted') {
      const result = finishFromFiles(id, schema);
      addUsage(poolState(run, poolName(profile, answering(wanted))), record.usage, record.durationMs);
      run.steps[id] = { ...record, status: 'done', outputHash: sha256(fs.readFileSync(path.join(stepDir(id), 'output.md'))), finishedAt: iso(), ...(blind && { blindness: blindness(stepDir(id), 'host', prompt) }) };
      save();
      log({ type: 'step-done', id, lane: 'host' });
      return { ...result, lane: 'host', blindness: run.steps[id].blindness };
    }
    const again = record?.status === 'waiting_host' && record.hash === hash;
    if (!again) {
      const limit = overBudget() ?? blockedByPool(wanted, budget.agentMinutes * 60000)?.reason;
      if (limit) throw new Pause('paused_budget', { reason: limit, step: id });
      run.usage.agentsStarted += 1;
      poolState(run, poolName(profile, answering(wanted))).agentsStarted += 1;
    }
    const attempts = setAside(id, record, blind);
    const schemaNote = schema
      ? `\n\n# Output format\n\nReturn only one JSON object that matches this schema, with no other text:\n\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\`\n`
      : '';
    writeText(path.join(stepDir(id), 'prompt.md'), `${prompt}${schemaNote}`);
    if (schema) writeJson(path.join(stepDir(id), 'schema.json'), schema);
    writeJson(path.join(stepDir(id), 'request.json'), {
      id,
      wanted,
      role,
      schema: Boolean(schema),
      instructions: `Run prompt.md as a fresh ${wanted} agent with no other context, save its final answer to a file, then: crossexam submit ${run.id} ${id} <file>`,
    });
    run.steps[id] = { status: 'waiting_host', hash, wanted, lane: 'host', role, ...(attempts.length && { attempts }), requestedAt: iso() };
    save();
    log({ type: 'step-waiting-host', id, wanted });
    throw new Pause('waiting_host', { steps: [id] });
  }

  function blockedByPool(wanted, wantMs) {
    const name = poolName(profile, answering(wanted));
    const block = poolBlock({ state: poolState(run, name), cap: poolCap(name), name, reservedMs: reserved.get(name) ?? 0, wantMs });
    return block && { ...block, pool: name };
  }

  function overBudget() {
    if (run.usage.agentsStarted >= budget.maxAgents) return `agent limit ${budget.maxAgents} reached`;
    const minutes = (run.elapsedMs + Date.now() - startedAt) / 60000;
    if (minutes >= budget.totalMinutes) return `time limit ${budget.totalMinutes} minutes reached`;
    return null;
  }

  return {
    run,
    dir,
    profile,
    budget,
    fixed: lanes.fixed,
    log,
    file: (name) => path.join(dir, name),
    write: (name, text) => writeText(path.join(dir, name), text),
    publish(name, text) {
      const hash = sha256(text);
      if (run.published?.[name] === hash) return;
      writeText(path.join(dir, name), text);
      run.published = { ...run.published, [name]: hash };
      save();
    },
    read: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),

    async agent({ id, lane: wanted, role, prompt, schema, sandbox = 'read-only', cwd, addDirs = [], blind = false }) {
      if (!STEP_ID.test(id)) throw new Error(`Step id "${id}" must be lowercase letters, digits and hyphens.`);
      const payer = answering(wanted);
      const config = profile.lanes?.[payer] ?? {};
      const workdir = cwd ?? run.spec.cwd ?? process.cwd();
      const dirs = [...(run.spec.addDirs ?? []), ...addDirs];
      const hash = sha256(
        stable({ wanted, role, prompt, schema: schema ?? null, sandbox, cwd: workdir, addDirs: dirs, model: config.model ?? null, effort: config.effort ?? null, lane: payer === wanted ? undefined : payer }),
      );
      const record = run.steps[id];
      if (record?.hash === hash && record.status === 'done') {
        // A kept answer that is missing or no longer fits is run again, not trusted and not allowed to stop every resume.
        let kept;
        try {
          kept = finishFromFiles(id, schema);
        } catch (error) {
          log({ type: 'kept-answer-unusable', id, error: error.message });
        }
        if (kept) {
          if (blind) {
            record.blindness = blindness(stepDir(id), record.lane, prompt, blind);
            save();
          }
          return { ...kept, lane: record.lane, cached: true, blindness: record.blindness };
        }
      }
      if (record?.hash === hash && record.status === 'submitted') return hostStep({ id, hash, wanted, role, prompt, schema, blind });
      const lane = await resolveLane(wanted);
      if (lane === 'host') return hostStep({ id, hash, wanted, role, prompt, schema, blind });
      const pool = poolName(profile, answering(wanted));
      const wantMs = budget.agentMinutes * 60000;
      await take(`pool:${pool}`, poolCap(pool).maxActive ?? budget.poolActive);
      await take('all', budget.maxParallel);
      const began = Date.now();
      let reservedHere = false;
      try {
        const limit = overBudget();
        if (limit) throw new Pause('paused_budget', { reason: limit, step: id });
        const blocked = blockedByPool(wanted, wantMs);
        if (blocked) throw new Pause(blocked.limited ? 'paused_limit' : 'paused_budget', { reason: blocked.reason, pool, step: id });
        reserved.set(pool, (reserved.get(pool) ?? 0) + wantMs);
        reservedHere = true;
        run.usage.agentsStarted += 1;
        poolState(run, pool).agentsStarted += 1;
        const attempts = setAside(id, run.steps[id], blind);
        run.steps[id] = { status: 'running', hash, wanted, lane, role, sandbox, promptHash: sha256(prompt), model: config.model, effort: config.effort, attempt: attempts.length + 1, ...(attempts.length && { attempts }), startedAt: iso() };
        save();
        writeText(path.join(stepDir(id), 'prompt.md'), prompt);
        log({ type: 'step-start', id, lane, role });
        // A lane that throws, on a setting it refuses for example, fails its step like any other error.
        const remaining = budget.totalMinutes * 60000 - run.elapsedMs - (Date.now() - startedAt);
        const timeoutMs = Math.floor(Math.min(wantMs, remaining));
        const result = timeoutMs < 1 ? { ok: false, error: 'run time budget spent' } : await Promise.resolve().then(() => lanes[lane].run({
          id,
          role,
          prompt,
          schema,
          sandbox,
          cwd: workdir,
          addDirs: dirs,
          config,
          stepDir: stepDir(id),
          timeoutMs,
        })).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
        const exhausted = remaining <= wantMs && result.meta?.timedOut ||
          run.elapsedMs + Date.now() - startedAt >= budget.totalMinutes * 60000;
        if (exhausted) Object.assign(result, { ok: false, error: 'run time budget spent' });
        if (result.error) result.error = redact(result.error);
        if (result.ok && schema) {
          const errors = result.json === undefined ? ['no structured answer'] : schemaErrors(schema, result.json);
          if (errors.length) Object.assign(result, { ok: false, error: `the answer doesn't fit its format: ${errors.slice(0, 3).join('; ')}` });
          else result.text = JSON.stringify(result.json, null, 2);
        } else if (result.ok && !String(result.text ?? '').trim()) Object.assign(result, { ok: false, error: 'the answer is empty' });
        if (result.ok) writeText(path.join(stepDir(id), 'output.md'), result.text ?? '');
        if (result.ok && result.json !== undefined) writeJson(path.join(stepDir(id), 'output.json'), result.json);
        reserved.set(pool, reserved.get(pool) - wantMs);
        reservedHere = false;
        addUsage(poolState(run, pool), result.usage, result.meta?.durationMs ?? Date.now() - began);
        const limited = !result.ok && !exhausted && (result.limited ?? isUsageLimit(result.error));
        if (limited) poolState(run, pool).limit = { message: String(result.error).split('\n')[0].slice(0, 300), step: id, at: iso() };
        writeJson(path.join(stepDir(id), 'meta.json'), { usage: result.usage ?? null, session: result.session ?? null, ...(result.meta ?? {}) });
        run.steps[id] = {
          ...run.steps[id],
          status: result.ok ? 'done' : 'failed',
          ...(result.ok && { outputHash: sha256(result.text) }),
          finishedAt: iso(),
          durationMs: result.meta?.durationMs,
          usage: result.usage,
          session: result.session,
          ...(result.ok && result.meta?.reconnects && { recovered: result.meta.reconnects }),
          error: result.ok ? undefined : result.error,
          ...(limited && { limited: true }),
          ...(blind && result.ok && { blindness: blindness(stepDir(id), lane, prompt, blind) }),
        };
        save();
        log({ type: result.ok ? 'step-done' : 'step-failed', id, lane, error: result.error });
        if (limited) throw new Pause('paused_limit', { reason: poolState(run, pool).limit.message, pool, step: id });
        if (exhausted) throw new Pause('paused_budget', { reason: result.error, step: id });
        if (!result.ok) throw new Error(`Step ${id} failed on ${lane}: ${result.error}`);
        return { text: result.text, json: result.json, lane, blindness: run.steps[id].blindness };
      } finally {
        if (reservedHere) {
          reserved.set(pool, reserved.get(pool) - wantMs);
          addUsage(poolState(run, pool), undefined, Date.now() - began);
        }
        free('all');
        free(`pool:${pool}`);
      }
    },

    async parallel(tasks) {
      const settled = await Promise.allSettled(tasks.map((task) => task()));
      const failure = settled.find((item) => item.status === 'rejected' && !(item.reason instanceof Pause));
      if (failure) throw failure.reason;
      const pauses = settled.filter((item) => item.status === 'rejected').map((item) => item.reason);
      if (pauses.length) {
        const steps = pauses.flatMap((pause) => pause.detail.steps ?? []);
        throw new Pause(pauses[0].state, steps.length ? { ...pauses[0].detail, steps } : pauses[0].detail);
      }
      return settled.map((item) => item.value);
    },

    async gate(name, detail = {}) {
      const existing = run.gates[name];
      const changedFiles = existing?.status === 'approved' ? changedGateFiles(dir, existing, detail.files) : existing?.changedFiles ?? [];
      if (existing?.status === 'approved' && !changedFiles.length) return existing;
      run.gates[name] = { status: 'awaiting', requestedAt: existing?.requestedAt ?? iso(), ...detail, changedFiles };
      save();
      log({ type: 'gate-waiting', gate: name, changedFiles });
      throw new Pause('awaiting_approval', { gate: name, ...detail });
    },
  };
}
