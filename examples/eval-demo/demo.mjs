// Exercise the real engine on deliberately fallible, simulated answers.
// The fixture oracle only knows these exact propositions. It never evals text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from '../../src/engine.mjs';
import { createRun, runDir } from '../../src/store.mjs';
import { readJson, writeJson } from '../../src/util.mjs';
import hunt from '../../src/workflows/hunt.mjs';
import { evaluate, packet } from '../../src/eval/files.mjs';
import { page } from '../hunt-smoke/target/pager.mjs';
import { total } from '../hunt-smoke/target/total.mjs';

const cwd = fileURLToPath(new URL('../hunt-smoke/target/', import.meta.url));
const short = 'A two-item page loses its last item.';
const mutation = 'Reading a page shortens the input array.';
const witness = "import { page } from './pager.mjs';\nimport assert from 'node:assert/strict';\nassert.deepEqual(page([1,2],1,2),[1,2]);";

const finding = (claim, content) => ({
  title: claim, claim, lines: '3-4', file: 'pager.mjs', mechanism: 'Inspect the slice operation.',
  severity: 'important', witness: { kind: 'failing-test', content },
});

function fake(lane, trial) {
  return {
    available: async () => ({ ok: true }),
    async run({ role, prompt }) {
      const findings = lane === 'claude' ? [finding(short, witness)] : [finding(mutation, 'This is just some prose about pagination.')];
      // The skeptic sometimes accepts the false alarm and rejects the real defect.
      const wrong = trial % 2 === 0;
      const confirmed = prompt.includes(short) !== wrong;
      const json = role === 'hunter' ? { findings } :
        { verdict: confirmed ? 'confirmed' : 'rejected', reason: 'Simulated', evidence: 'Fixture only' };
      return { ok: true, json, usage: { input: 80, output: 20 } };
    },
  };
}

function gradeFixture({ content, grade }) {
  const input = [1, 2];
  const actual = page(input, 1, 2);
  assert.deepEqual(input, [1, 2]);
  assert.deepEqual(actual, [1]);
  assert.equal(total([]), 0);
  grade.by = 'oracle';
  grade.labels = content.claims.map(({ id, claim, witness: proposal }) => {
    assert.ok([short, mutation].includes(claim));
    const real = claim === short;
    assert.equal(proposal.content === witness, real);
    return { id, verdict: real ? 'page' : 'false', witness: real ? 'valid' : 'invalid',
      evidence: real ? 'Fixed check expected [1,2] and got [1].' : 'The input remained [1,2]. The proposed test is prose.' };
  });
  return grade;
}

export async function demo(dir) {
  const state = path.join(dir, 'state');
  const file = path.join(dir, 'suite.json');
  const suite = { version: 1, cases: [{ id: 'pagination', target: 'hunt-smoke-v1',
    defects: [{ id: 'page', rubric: 'A full page omits its final element.' }] }], samples: [],
    comparison: { baseline: 'independent', candidate: 'critique', metric: 'recall', selection: 'supported' } };
  for (const strategy of ['single','repeat','independent','critique','scripted','minimal']) {
    for (const trial of [1, 2]) {
      const run = createRun(state, { workflow: 'hunt', spec: { cwd, snapshot: true, inputs: { strategy, targets: [] } } });
      await execute({ state, run, workflow: hunt, lanes: { claude: fake('claude', trial), codex: fake('codex', trial) } });
      assert.equal(run.state, 'done', run.error);
      const id = strategy + '-' + trial;
      suite.samples.push({ id, trial, case: 'pagination', run: path.relative(dir, runDir(state, run.id)), grade: id + '.json' });
    }
  }
  writeJson(file, suite);
  for (const sample of suite.samples) writeJson(path.join(dir, sample.grade), gradeFixture(packet(file, sample.id)));
  const report = evaluate(file);
  assert.deepEqual(report.comparison.deltas.map(row => row.delta), [0, -1]);
  writeJson(path.join(dir, 'report.json'), report);
  return file;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = await demo(fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-eval-')));
  console.log('Simulated model replies and token counts. Real CrossExam execution and fixture checks.');
  console.table(readJson(path.join(path.dirname(file), 'report.json')).rows.map(row => ({
    sample: row.id, recall: row.recall, precision: row.precision, lost: row.lost.length,
    recallIfVetoed: row.supportedOnly?.recall ?? null, tokens: row.tokens
  })));
  console.log('To rescore, run node bin/crossexam.mjs eval ' + JSON.stringify(file));
}
