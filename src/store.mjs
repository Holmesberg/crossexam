import fs from 'node:fs';
import path from 'node:path';
import { iso, newId, readJson, writeJson } from './util.mjs';

export const runsDir = (state) => path.join(state, 'runs');
export const runDir = (state, id) => path.join(runsDir(state), id);

export function createRun(state, { workflow, spec }) {
  const run = {
    id: newId(workflow),
    workflow,
    spec,
    state: 'created',
    createdAt: iso(),
    elapsedMs: 0,
    steps: {},
    gates: {},
    usage: { agentsStarted: 0 },
  };
  saveRun(state, run);
  appendEvent(state, run.id, { type: 'create', workflow });
  return run;
}

export function saveRun(state, run) {
  run.updatedAt = iso();
  writeJson(path.join(runDir(state, run.id), 'run.json'), run);
}

export function listRuns(state) {
  const directory = runsDir(state);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => fs.existsSync(path.join(directory, name, 'run.json')))
    .sort()
    .map((name) => readJson(path.join(directory, name, 'run.json')));
}

export function resolveId(state, id) {
  if (id && id !== 'last') return id;
  const runs = listRuns(state);
  if (!runs.length) throw new Error(`No runs in ${state}.`);
  return runs.at(-1).id;
}

export function loadRun(state, id) {
  const file = path.join(runDir(state, resolveId(state, id)), 'run.json');
  if (!fs.existsSync(file)) throw new Error(`No run ${id} in ${state}.`);
  return readJson(file);
}

export function appendEvent(state, id, event) {
  fs.mkdirSync(runDir(state, id), { recursive: true });
  fs.appendFileSync(path.join(runDir(state, id), 'events.ndjson'), `${JSON.stringify({ at: iso(), ...event })}\n`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function acquire(state, id) {
  const file = path.join(runDir(state, id), 'active.json');
  const existing = readJson(file, null);
  if (existing && existing.pid !== process.pid && alive(existing.pid)) {
    throw new Error(`Run ${id} is already active in process ${existing.pid}.`);
  }
  if (existing) appendEvent(state, id, { type: 'recovered-interrupted-attempt', previous: existing });
  writeJson(file, { pid: process.pid, since: iso() });
  return () => fs.rmSync(file, { force: true });
}
