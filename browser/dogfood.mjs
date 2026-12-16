// A trusted journey supplies a fresh Playwright page, the permitted gestures
// and the behavioral check. No browser dependency in the core test suite.
import fs from 'node:fs';
import path from 'node:path';

const MAX_STEPS = 1000;

// Each full round includes every gesture once. Keep the actual order as
// evidence, since changing the action list changes a seed's meaning.
export function gestures(names, seed, steps) {
  if (!Array.isArray(names) || !names.length || names.length > MAX_STEPS || new Set(names).size !== names.length ||
      Array.from(names).some(name => typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(name))) {
    throw new Error('Invalid dogfood action names.');
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Seed must be a uint32.');
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS) throw new Error('Use 1 to 1000 steps.');
  const bag = [];
  let state = seed;
  // Mulberry32 spreads even adjacent seeds across the first gesture.
  function random() {
    state = (state + 0x6d2b79f5) >>> 0;
    let n = Math.imul(state ^ (state >>> 15), state | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return ((n ^ (n >>> 14)) >>> 0) / 2 ** 32;
  }
  return Array.from({ length: steps }, () => {
    if (!bag.length) bag.push(...names);
    const index = Math.floor(random() * bag.length);
    const chosen = bag[index];
    bag[index] = bag[bag.length - 1];
    bag.pop();
    return chosen;
  });
}

export async function dogfood({ page, actions, check, witnessDir, seed = 1, steps = 30, replay }) {
  const allowed = new Map(Object.entries(actions));
  if (typeof check !== 'function' || [...allowed.values()].some(action => typeof action !== 'function')) {
    throw new Error('Provide actions and a check function.');
  }
  const generated = gestures([...allowed.keys()], seed, steps);
  if (replay !== undefined && (!Array.isArray(replay) || !replay.length || replay.length > MAX_STEPS ||
      Array.from(replay).some(name => !allowed.has(name)))) throw new Error('Replay must contain only known actions.');
  const sequence = replay === undefined ? generated : [...replay];
  const image = path.join(witnessDir, 'dogfood.png');
  const evidence = path.join(witnessDir, 'dogfood.json');
  if (!fs.statSync(witnessDir).isDirectory() || [image, evidence].some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) {
    throw new Error('Provide a fresh dogfood witness directory.');
  }
  const report = { seed, replay: replay !== undefined, actions: [], checks: 0, passed: false };
  const origin = new URL(page.url()).origin;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Expected a disposable loopback app.');
  let fault;
  const crash = () => { fault = 'Browser page crashed'; };
  const error = () => { fault ??= 'Uncaught page error'; };
  const popup = () => { fault ??= 'Unexpected popup'; };
  function guard() {
    if (fault) throw new Error(fault);
    if (new URL(page.url()).origin !== origin) {
      throw new Error('Expected the original disposable loopback app.');
    }
  }
  async function verify() {
    report.stage = 'check';
    guard();
    if (await check(page) !== true) throw new Error('The independent check did not return true.');
    guard();
    report.checks++;
  }
  page.on('crash', crash);
  page.on('pageerror', error);
  page.on('popup', popup);
  try {
    await verify();
    for (const name of sequence) {
      report.stage = 'gesture';
      report.actions.push(name);
      await allowed.get(name)(page);
      await verify();
    }
    report.stage = 'screenshot';
    fs.writeFileSync(image, await page.screenshot({ timeout: 5000 }), { flag: 'wx' });
    guard();
    delete report.stage;
    report.passed = true;
    return report;
  } finally {
    page.off('crash', crash);
    page.off('pageerror', error);
    page.off('popup', popup);
    fs.writeFileSync(evidence, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    // A crash may leave no page. Keep the failing prefix and original exception.
    if (!report.passed && report.stage !== 'screenshot' && page.url().startsWith(origin + '/')) {
      try {
        fs.writeFileSync(image, await page.screenshot({ timeout: 5000 }), { flag: 'wx' });
      } catch {}
    }
  }
}
