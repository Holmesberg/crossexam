import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './util.mjs';

// Lane settings that choose what runs on this machine, what it may touch, or who pays for it.
const OWNER_ONLY = ['bin', 'binArgs', 'allowedTools', 'passEnv', 'anySignIn', 'pool'];

export const DEFAULT_BUDGET = { maxAgents: 12, maxParallel: 2, agentMinutes: 30, totalMinutes: 180, poolActive: 1, pools: {} };

// Validate before merging. A string, NaN, zero timeout or fractional concurrency
// can disable a comparison or leave the first dispatch waiting forever.
export function validateBudget(budget) {
  function check(caps, prefix, pool) {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) throw new Error(`${prefix} must be an object.`);
    for (const [key, value] of Object.entries(caps)) {
      const name = `${prefix}.${key}`;
      if (!pool && key === 'pools') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('budget.pools must be an object.');
        for (const [id, cap] of Object.entries(value)) check(cap, `${name}.${id}`, true);
        continue;
      }
      if (pool ? !['maxActive', 'maxAgents', 'maxMinutes', 'maxTokens'].includes(key) : !Object.hasOwn(DEFAULT_BUDGET, key)) {
        throw new Error(`Unknown budget setting ${name}.`);
      }
      if (key.endsWith('Minutes')) {
        // Node timers longer than 2^31-1 ms fire almost immediately.
        const max = key === 'agentMinutes' ? 2 ** 31 - 1 : Number.MAX_SAFE_INTEGER;
        if (!Number.isFinite(value) || value * 60000 < 1 || value * 60000 > max) throw new Error(`${name} must be a positive, representable duration.`);
      } else if (!Number.isSafeInteger(value) || value < (['maxAgents', 'maxTokens'].includes(key) ? 0 : 1)) {
        throw new Error(`${name} must be a whole number within range.`);
      }
    }
  }
  check(budget, 'budget', false);
}

// A resume also checks the last run's caps. Omitting a previously tighter
// limit is an increase, even if the new file stays below the defaults.
export function budgetIncrease(budget, previous = DEFAULT_BUDGET) {
  const next = { ...DEFAULT_BUDGET, ...budget };
  for (const key of Object.keys(DEFAULT_BUDGET)) {
    if (key !== 'pools' && next[key] > previous[key]) return `budget.${key}`;
  }
  for (const id of new Set([...Object.keys(next.pools), ...Object.keys(previous.pools ?? {})])) {
    const before = previous.pools?.[id] ?? {};
    const after = next.pools[id] ?? {};
    if ((after.maxActive ?? next.poolActive) > (before.maxActive ?? previous.poolActive)) return `budget.pools.${id}.maxActive`;
    for (const key of ['maxAgents', 'maxMinutes', 'maxTokens']) {
      if ((after[key] ?? Infinity) > before[key]) return `budget.pools.${id}.${key}`;
    }
  }
}

// A crossexam.json found in the working folder may belong to a repository nobody has reviewed.
// Only a profile named with --profile on this very command may set the owner-only keys.
export function loadProfile(named, folder = process.cwd(), name = 'crossexam.json') {
  const found = path.join(folder, name);
  const file = named ? path.resolve(folder, named) : fs.existsSync(found) ? found : null;
  if (!file) {
    return { file: null, profile: {} };
  }
  const profile = readJson(file);
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error(`${file} must contain a profile object.`);
  if (profile.budget !== undefined) validateBudget(profile.budget);
  for (const config of Object.values(profile.lanes ?? {})) {
    const pool = config?.pool;
    if (pool !== undefined && (typeof pool !== 'string' || !pool.trim() || Object.hasOwn(Object.prototype, pool))) throw new Error('Invalid allowance pool name.');
  }
  if (!named) {
    const raised = budgetIncrease(profile.budget);
    if (raised) throw new Error(`${raised} exceeds the default. Name a trusted file with --profile to raise limits.`);
    const set = Object.entries(profile?.lanes ?? {}).flatMap(([lane, config]) => OWNER_ONLY.filter((key) => config?.[key] !== undefined).map((key) => `lanes.${lane}.${key}`));
    for (const key of ['verify', 'preserve']) if (profile[key] !== undefined) set.push(key);
    if (set.length) throw new Error(`${file} sets ${set.join(', ')}, which can run programs or spend money on this machine. If you trust it, name it yourself: --profile ${JSON.stringify(file)}`);
  }
  return { file, profile };
}
