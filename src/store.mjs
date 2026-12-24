import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { iso, newId, readJson, sleepSync, writeJson } from './util.mjs';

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

const held = new Set();
process.on('exit', () => {
  for (const file of held) fs.rmSync(file, { force: true });
});

// Publish the complete owner record in one exclusive operation. A crash
// before the link can leave an inert temp file but never a partial lock.
function create(file) {
  const note = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(note, JSON.stringify({ pid: process.pid, since: iso() }), { flag: 'wx' });
  try {
    fs.linkSync(note, file);
    held.add(file);
    return true;
  } catch (error) {
    if (['EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) return false; // Windows reports a file being deleted as EPERM
    throw error;
  } finally {
    fs.rmSync(note, { force: true });
  }
}

// Who holds a lock: a live process, nobody (a crash left it), or undefined when the file is gone.
function holder(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      return { live: false, record: {} };
    }
    if (!Number.isSafeInteger(record?.pid) || record.pid < 1) return { live: false, record: {} };
    return { live: record.pid === process.pid ? held.has(file) : alive(record.pid), record };
  } catch (error) {
    if (['ENOENT', 'EPERM', 'EBUSY'].includes(error.code)) return undefined;
    throw error;
  }
}

// True while a live process holds the run's lock.
export const lockedRun = (dir) => holder(path.join(dir, 'active.json'))?.live === true;

function release(file) {
  if (held.delete(file)) fs.rmSync(file, { force: true });
}

// An interrupted recovery can itself leave a stale guard. Apply the same
// exclusive claim and re-check there, never unlink a guard based on an old read.
function clearDead(file, recovered) {
  const guard = `${file}.takeover`;
  if (!create(guard)) {
    if (holder(guard)?.live === false) clearDead(guard);
    return;
  }
  try {
    const still = holder(file);
    if (still?.live === false) {
      recovered?.(still.record);
      fs.rmSync(file, { force: true });
    }
  } finally {
    release(guard);
  }
}

// One process at a time may change a run. Take the lock before loading the run, or the copy may already be old.
export function acquire(state, id, { waitMs = 0 } = {}) {
  const file = path.join(runDir(state, id), 'active.json');
  const until = Date.now() + waitMs;
  for (let tries = 0; ; tries += 1) {
    if (create(file)) return () => release(file);
    const now = holder(file);
    if (now && !now.live) {
      clearDead(file, previous => appendEvent(state, id, { type: 'recovered-interrupted-attempt', previous }));
      if (Date.now() >= until && tries >= 50) throw new Error(`Run ${id} is already being recovered.`);
    } else if (Date.now() >= until && (now?.live || tries >= 50)) {
      throw new Error(`Run ${id} is already active${now?.record.pid ? ` in process ${now.record.pid}` : ''}. Try again when it stops. If no crossexam process is running, delete ${file}.`);
    }
    if (now || tries) sleepSync(20);
  }
}
