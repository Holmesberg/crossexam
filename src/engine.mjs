import fs from 'node:fs';
import path from 'node:path';
import { acquire, appendEvent, runDir, saveRun } from './store.mjs';
import { writeReport } from './report.mjs';
import { iso, missingRequired, parseJsonLoose, sha256, stable, writeJson, writeText } from './util.mjs';

export class Pause extends Error {
  constructor(state, detail = {}) {
    super(`Run paused: ${state}`);
    this.name = 'Pause';
    this.state = state;
    this.detail = detail;
  }
}

export const DEFAULT_BUDGET = { maxAgents: 12, maxParallel: 2, agentMinutes: 30, totalMinutes: 180 };
const STEP_ID = /^[a-z0-9][a-z0-9-]*$/;

export async function execute({ state, run, workflow, lanes, profile = {} }) {
  const release = acquire(state, run.id);
  const startedAt = Date.now();
  const budget = { ...DEFAULT_BUDGET, ...(profile.budget ?? {}), ...(run.spec.budget ?? {}) };
  run.state = 'running';
  delete run.pause;
  delete run.error;
  saveRun(state, run);
  appendEvent(state, run.id, { type: 'execute', budget });
  const context = createContext({ state, run, lanes, profile, budget, startedAt });
  try {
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
    run.elapsedMs += Date.now() - startedAt;
    saveRun(state, run);
    appendEvent(state, run.id, { type: 'stop', state: run.state, pause: run.pause, error: run.error?.split('\n')[0] });
    writeReport(state, run);
    release();
  }
  return run;
}

function createContext({ state, run, lanes, profile, budget, startedAt }) {
  const dir = runDir(state, run.id);
  const availability = new Map();
  const waiting = [];
  let active = 0;
  const acquireSlot = () =>
    active < budget.maxParallel ? (active += 1, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve));
  const releaseSlot = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  const save = () => saveRun(state, run);
  const log = (event) => appendEvent(state, run.id, event);
  const stepDir = (id) => path.join(dir, 'steps', id);

  async function resolveLane(wanted) {
    const routed = run.spec.laneOverrides?.[wanted];
    if (routed) return routed;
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
    if (!schema) return { text, json: undefined };
    const json = parseJsonLoose(text);
    const missing = missingRequired(schema, json);
    if (json === undefined || missing.length) throw new Error(`Step ${id}: the output is not JSON with ${missing.join(', ') || 'the schema'}.`);
    writeJson(path.join(stepDir(id), 'output.json'), json);
    return { text: JSON.stringify(json, null, 2), json };
  }

  function hostStep({ id, hash, wanted, role, prompt, schema }) {
    const record = run.steps[id];
    if (record?.hash === hash && record.status === 'submitted') {
      const result = finishFromFiles(id, schema);
      run.steps[id] = { ...record, status: 'done', finishedAt: iso() };
      save();
      log({ type: 'step-done', id, lane: 'host' });
      return { ...result, lane: 'host' };
    }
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
    run.steps[id] = { status: 'waiting_host', hash, wanted, lane: 'host', role, requestedAt: iso() };
    save();
    log({ type: 'step-waiting-host', id, wanted });
    throw new Pause('waiting_host', { steps: [id] });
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
    log,
    file: (name) => path.join(dir, name),
    write: (name, text) => writeText(path.join(dir, name), text),
    read: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),

    async agent({ id, lane: wanted, role, prompt, schema, sandbox = 'read-only', cwd, addDirs = [] }) {
      if (!STEP_ID.test(id)) throw new Error(`Step id "${id}" must be lowercase letters, digits and hyphens.`);
      const config = profile.lanes?.[wanted] ?? {};
      const workdir = cwd ?? run.spec.cwd ?? process.cwd();
      const dirs = [...(run.spec.addDirs ?? []), ...addDirs];
      const hash = sha256(
        stable({ wanted, role, prompt, schema: schema ?? null, sandbox, cwd: workdir, addDirs: dirs, model: config.model ?? null, effort: config.effort ?? null }),
      );
      const record = run.steps[id];
      if (record?.hash === hash && record.status === 'done') {
        return { ...finishFromFiles(id, schema), lane: record.lane, cached: true };
      }
      if (record?.hash === hash && record.status === 'submitted') return hostStep({ id, hash, wanted, role, prompt, schema });
      const lane = await resolveLane(wanted);
      if (lane === 'host') return hostStep({ id, hash, wanted, role, prompt, schema });
      await acquireSlot();
      try {
        const limit = overBudget();
        if (limit) throw new Pause('paused_budget', { reason: limit, step: id });
        run.usage.agentsStarted += 1;
        run.steps[id] = { status: 'running', hash, wanted, lane, role, attempt: (record?.attempt ?? 0) + 1, startedAt: iso() };
        save();
        writeText(path.join(stepDir(id), 'prompt.md'), prompt);
        log({ type: 'step-start', id, lane, role });
        const result = await lanes[lane].run({
          id,
          role,
          prompt,
          schema,
          sandbox,
          cwd: workdir,
          addDirs: dirs,
          config,
          stepDir: stepDir(id),
          timeoutMs: budget.agentMinutes * 60000,
        });
        if (result.ok && schema) {
          const missing = missingRequired(schema, result.json);
          if (missing.length) Object.assign(result, { ok: false, error: `structured output lacks ${missing.join(', ')}` });
          else result.text = JSON.stringify(result.json, null, 2);
        }
        if (result.ok) writeText(path.join(stepDir(id), 'output.md'), result.text ?? '');
        if (result.ok && result.json !== undefined) writeJson(path.join(stepDir(id), 'output.json'), result.json);
        writeJson(path.join(stepDir(id), 'meta.json'), { usage: result.usage ?? null, session: result.session ?? null, ...(result.meta ?? {}) });
        run.steps[id] = {
          ...run.steps[id],
          status: result.ok ? 'done' : 'failed',
          finishedAt: iso(),
          durationMs: result.meta?.durationMs,
          usage: result.usage,
          session: result.session,
          error: result.ok ? undefined : result.error,
        };
        save();
        log({ type: result.ok ? 'step-done' : 'step-failed', id, lane, error: result.error });
        if (!result.ok) throw new Error(`Step ${id} failed on ${lane}: ${result.error}`);
        return { text: result.text, json: result.json, lane };
      } finally {
        releaseSlot();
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
      if (existing?.status === 'approved') return existing;
      run.gates[name] = { status: 'awaiting', requestedAt: existing?.requestedAt ?? iso(), ...detail };
      save();
      log({ type: 'gate-waiting', gate: name });
      throw new Pause('awaiting_approval', { gate: name, ...detail });
    },
  };
}
