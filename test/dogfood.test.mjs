import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dogfood, gestures } from '../browser/dogfood.mjs';

function fixture(t) {
  const witnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dogfood-test-'));
  t.after(() => fs.rmSync(witnessDir, { recursive: true, force: true }));
  const page = Object.assign(new EventEmitter(), {
    url: () => 'http://127.0.0.1:8900/',
    screenshot: async () => Buffer.from('test image'),
  });
  return { page, witnessDir, steps: 5, actions: { tap() {}, back() {} }, check: () => true };
}

const report = ({ witnessDir }) => JSON.parse(fs.readFileSync(path.join(witnessDir, 'dogfood.json'), 'utf8'));

test('dogfood repeats each order exactly and covers every action in each round across 2000 seeds', () => {
  const names = ['tap', 'back', 'refresh', 'small', 'large'];
  const orders = new Set();
  for (let seed = 0; seed < 2000; seed++) {
    const run = gestures(names, seed, 50);
    assert.deepEqual(gestures(names, seed, 50), run);
    orders.add(run.slice(0, 5).join());
    for (let start = 0; start < 50; start += 5) {
      assert.deepEqual(run.slice(start, start + 5).sort(), [...names].sort());
    }
  }
  assert.equal(orders.size, 120);
});

test('dogfood checks the initial state, every action and the final capture', async t => {
  const config = fixture(t);
  const observed = [];
  config.check = () => { observed.push('check'); return true; };
  config.actions.tap = () => observed.push('tap');
  config.actions.back = () => observed.push('back');
  const result = await dogfood(config);
  assert.deepEqual(result, report(config));
  assert.deepEqual(observed, ['check', ...result.actions.flatMap(name => [name, 'check'])]);
  assert.equal(result.passed, true);
  assert.equal(result.checks, 6);
  assert.deepEqual(config.page.eventNames(), []);
  assert.ok(fs.existsSync(path.join(config.witnessDir, 'dogfood.png')));
});

test('dogfood records the first failing prefix and replays it against a fresh page', async t => {
  async function exercise(replay) {
    const config = fixture(t);
    let taps = 0;
    config.actions.tap = () => { taps++; };
    config.check = () => taps < 2;
    await assert.rejects(dogfood({ ...config, replay }), /did not return true/);
    const result = report(config);
    assert.equal(result.passed, false);
    assert.equal(result.actions.at(-1), 'tap');
    assert.equal(result.checks, result.actions.length);
    assert.equal(result.stage, 'check');
    return result.actions;
  }
  const failing = await exercise();
  assert.deepEqual(await exercise(failing), failing);
});

test('dogfood refuses unsafe origins, arbitrary replay instructions and unbounded plans before acting', async t => {
  for (const seed of [-1, NaN, 2 ** 32, 0.5, '1']) assert.throws(() => gestures(['a'], seed, 1), /Seed/);
  for (const count of [-1, 0, Infinity, 1001, 0.5]) assert.throws(() => gestures(['a'], 1, count), /steps/);
  for (const names of [[], ['a', 'a'], ['a', 'toString'], ['../file'], Array(1)]) {
    assert.throws(() => gestures(names, 1, 1), /names/);
  }
  const config = fixture(t);
  let touched = false;
  config.actions.tap = () => { touched = true; };
  for (const replay of [[], ['tap', 'constructor'], ['tap', 'unknown'], Array(2), 'tap', Array(1001).fill('tap')]) {
    await assert.rejects(dogfood({ ...config, replay }), /Replay/);
  }
  config.page.url = () => 'https://example.invalid/';
  await assert.rejects(dogfood(config), /loopback/);
  assert.equal(touched, false);
  assert.deepEqual(fs.readdirSync(config.witnessDir), []);
});

test('dogfood catches page faults and origin changes, including a crash that prevents capture', async t => {
  for (const event of ['crash', 'pageerror', 'popup', 'navigate']) {
    const config = fixture(t);
    config.actions = { tap(page) {
      if (event === 'navigate') page.url = () => 'http://127.0.0.1:8000/other';
      else page.emit(event);
    } };
    config.page.screenshot = () => { throw new Error('page closed'); };
    await assert.rejects(dogfood(config), /crashed|page error|popup|loopback/);
    assert.deepEqual(report(config).actions, ['tap']);
    assert.equal(report(config).passed, false);
    assert.deepEqual(config.page.eventNames(), []);
  }
});

test('dogfood cannot pass on a missing check, failed gesture or missing evidence', async t => {
  for (const stage of ['check', 'gesture', 'screenshot']) {
    const config = fixture(t);
    if (stage === 'check') config.check = () => {};
    if (stage === 'gesture') config.actions = { tap: async () => { throw new Error('gesture failed'); } };
    if (stage === 'screenshot') config.page.screenshot = async () => { throw new Error('no evidence'); };
    await assert.rejects(dogfood(config), /did not return true|gesture failed|no evidence/);
    assert.equal(report(config).passed, false);
    assert.equal(report(config).stage, stage);
  }
});

test('dogfood refuses stale evidence before taking any actions', async t => {
  for (const filename of ['dogfood.json', 'dogfood.png']) {
    const config = fixture(t);
    const existing = path.join(config.witnessDir, filename);
    fs.writeFileSync(existing, 'kept');
    let acted = false;
    config.actions = { tap() { acted = true; } };
    await assert.rejects(dogfood(config), /fresh dogfood/);
    assert.equal(acted, false);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'kept');
  }
});
