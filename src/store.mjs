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

// Creating a file that must not exist yet is one step on disk, so only one process can win.
function create(file) {
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, since: iso() }), { flag: 'wx' });
    return true;
  } catch (error) {
    if (['EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) return false; // Windows reports a file being deleted as EPERM
    throw error;
  }
}

// Who holds a lock: a live process, nobody (a crash left it), or undefined when the file is gone.
function holder(file) {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    const text = fs.readFileSync(file, 'utf8');
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      return { live: age < 10000, record: {} }; // its owner may still be writing it
    }
    return { live: record.pid === process.pid ? held.has(file) : alive(record.pid), record };
  } catch (error) {
    if (['ENOENT', 'EPERM', 'EBUSY'].includes(error.code)) return undefined;
    throw error;
  }
}

// True while a live process holds the run's lock.
export const lockedRun = (dir) => holder(path.join(dir, 'active.json'))?.live === true;

// One process at a time may change a run. Take the lock before loading the run, or the copy may already be old.
export function acquire(state, id, { waitMs = 0 } = {}) {
  const file = path.join(runDir(state, id), 'active.json');
  const takeover = `${file}.takeover`;
  const until = Date.now() + waitMs;
  for (let tries = 0; ; tries += 1) {
    if (create(file)) {
      held.add(file);
      return () => {
        if (held.delete(file)) fs.rmSync(file, { force: true });
      };
    }
    const now = holder(file);
    if (now && !now.live && create(takeover)) {
      // Only one process clears a dead lock, and it looks again first: another may have replaced it meanwhile.
      try {
        const still = holder(file);
        if (still && !still.live) {
          appendEvent(state, id, { type: 'recovered-interrupted-attempt', previous: still.record });
          fs.rmSync(file, { force: true });
        }
      } finally {
        fs.rmSync(takeover, { force: true });
      }
    } else if (now && !now.live && holder(takeover)?.live === false) {
      throw new Error(`Run ${id} was interrupted while it was being recovered. Check that no crossexam process is running, then delete ${takeover}.`);
    } else if (Date.now() >= until && (now?.live || tries >= 50)) {
      throw new Error(`Run ${id} is already active${now?.record.pid ? ` in process ${now.record.pid}` : ''}. Try again when it stops. If no crossexam process is running, delete ${file}.`);
    }
    if (now || tries) sleepSync(20);
  }
}
