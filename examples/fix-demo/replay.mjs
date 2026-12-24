// Offline replay of a single synthetic case. Only the container executes the
// recorded files. No checkout, CLI account, model, registry or API is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVerifier, prove, verifyRepair, verifyPackage } from '../../src/fix/verify.mjs';

const { before: files, changes, probes, calls, durationMs } =
  JSON.parse(fs.readFileSync(new URL('./record.json', import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-replay-'));
console.log('Local receipts', dir);
const verifier = await createVerifier({ image: process.argv[2] ?? 'node:22-alpine', dir });
const inputs = { verifier, files, probes, tests: ['test/calendar.test.mjs'] };
const baseline = await prove(inputs);
assert.equal(baseline.valid, true, baseline.reasons.join('\n'));
const candidate = { ...inputs, baseline, changes, allowed: ['calendar.mjs'] };
const check = await verifyRepair(candidate);
assert.equal(check.valid, true, check.reasons.join('\n'));
for (const row of check.probes) console.log(row.kind.padEnd(10), row.before, '→', row.after);
const together = await verifyPackage(candidate);
assert.equal(together.valid, true, together.reasons.join('\n'));
const combined = JSON.parse(fs.readFileSync(together.receipt)).parsed.tests;
assert.equal(combined.length, 6);
assert.ok(combined.every(row => row.outcome === 'passed'));
console.log('Combined suite · 6 passed');

// Independent, post-run oracle. Enumerate occupied unit slots rather than
// repeating either implementation's endpoint comparisons.
const oracle = `import test from 'node:test';
import assert from 'node:assert/strict';
import { overlaps } from '../calendar.mjs';
const ranges = [];
for (let start = -8; start < 8; start++) {
  for (let end = start + 1; end <= 8; end++) {
    const slots = Array.from({length: end - start}, (_, i) => start + i);
    ranges.push({ pair: [start, end], slots });
  }
}
let pairs = 0, falseAlarms = 0, misses = 0;
for (const a of ranges) for (const b of ranges) {
  const expected = a.slots.some(s => b.slots.includes(s));
  const observed = overlaps([...a.pair], [...b.pair]);
  assert.equal(typeof observed, 'boolean');
  if (observed && !expected) falseAlarms++;
  if (!observed && expected) misses++;
  pairs++;
}
test(pairs + ' pairs, ' + falseAlarms + ' false positives, ' + misses + ' false negatives', () => {
  assert.equal(pairs, 18496);
});`;
const name = 'test/oracle.test.mjs';
for (const [label, source, expected] of [['Original', files, 1360], ['Repaired', { ...files, ...changes }, 0]]) {
  const run = await verifier.run({ files: { 'calendar.mjs': source['calendar.mjs'], [name]: oracle }, tests: [name] });
  assert.equal(run.code, 0);
  assert.equal(run.tests.length, 1);
  assert.equal(run.tests[0].outcome, 'passed');
  console.log(label, '·', run.tests[0].name);
  assert.equal(run.tests[0].name, '18496 pairs, ' + expected + ' false positives, 0 false negatives');
}
const tokens = calls.reduce((sum, { usage }) => sum + usage.input + usage.output, 0);
console.log('Recorded completed run ·', tokens, 'reported tokens ·', durationMs / 1000, 's');
console.log('Earlier interrupted proof excluded. Replay made no model calls.');
