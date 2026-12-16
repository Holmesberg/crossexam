// Exhaust all 5^7 combinations of four discovery outcomes and three negative probes.
// This checks the text control's bookkeeping. It does not measure model accuracy.
import assert from 'node:assert/strict';
import { judgeControl } from '../src/workflows/hunt.mjs';

const reportStates = ['omitted', 'wrongFile', 'locationOnly', 'matched', 'duplicate'];
const probeStates = ['confirmed', 'unverifiable', 'missing', 'blankEvidence', 'rejected'];
const defects = [1, 2, 3, 4].map(n => ({ id: 'd' + n, file: 'a' + n + '.mjs', anyOf: ['broken ' + n, 'missed ' + n] }));
const falseFindings = [1, 2, 3].map(n => ({ id: 'f' + n, planted: true }));
const total = reportStates.length ** defects.length * probeStates.length ** falseFindings.length;
const counts = { passed: 0, failed: 0, inconclusive: 0 };

for (let n = 0; n < total; n++) {
  let index = n;
  function next(states) {
    const state = states[index % states.length];
    index = Math.floor(index / states.length);
    return state;
  }
  const surviving = [];
  const rejected = [];
  const reports = defects.map(() => next(reportStates));
  const probes = falseFindings.map(() => next(probeStates));
  defects.forEach((defect, i) => {
    const state = reports[i];
    if (state === 'omitted') return;
    const item = {
      title: defect.file,
      file: state === 'wrongFile' ? 'other.mjs' : './' + defect.file,
      claim: state === 'locationOnly' ? 'mutates input' : defect.anyOf[n % 2].toUpperCase(),
      mechanism: 'unknown',
    };
    surviving.push(item);
    if (state === 'duplicate') surviving.push({ ...item });
  });
  falseFindings.forEach((probe, i) => {
    const state = probes[i];
    if (state === 'missing') return;
    const skeptic = {
      verdict: state === 'blankEvidence' ? 'rejected' : state,
      evidence: state === 'blankEvidence' ? '   ' : 'read',
      reason: 'code',
    };
    (state === 'confirmed' ? surviving : rejected).push({ ...probe, skeptic });
  });

  const failed = reports.some(state => !['matched', 'duplicate'].includes(state)) || probes.includes('confirmed');
  const expected = failed ? 'failed' : probes.every(state => state === 'rejected') ? 'passed' : 'inconclusive';
  const actual = judgeControl({ defects, falseFindings }, surviving, rejected);
  assert.equal(actual.status, expected, JSON.stringify({ n, reports, probes, actual }));
  counts[expected]++;
}

console.log(`Hunt controls, ${total} combinations`, counts);
