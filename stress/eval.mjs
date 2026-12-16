// Generated cases use an independent set-based oracle. Repeat exactly with
// node stress/eval.mjs <seed> <rounds>. No subscriptions, files or network.
import assert from 'node:assert/strict';
import { makePacket, score, calibrate } from '../src/eval/score.mjs';

const seed = Number(process.argv[2] ?? 7361);
const rounds = Number(process.argv[3] ?? 10000);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1);
let state = seed;
const pick = n => {
  state = (Math.imul(1664525, state) + 1013904223) >>> 0;
  return Math.floor(state / 2 ** 32 * n);
};
const array = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
let reports = 0;
let invalid = 0;
function mustFail(fn) {
  assert.throws(fn);
  invalid++;
}

for (let round = 0; round < rounds; round++) {
  const defects = array(pick(12), i => ({ id: 'd' + i, rubric: 'Known rule ' + i }));
  const truth = [...defects.map(d => d.id), 'false', 'unknown'];
  const claims = array(pick(32), i => ({ id: 'f' + i, claim: 'Same file, different mechanism ' + i }));
  const packet = makePacket({ id: 'example', target: 'v1', defects }, { claims });
  const { grade } = packet;
  reports += claims.length;
  const retained = [];
  const supported = [];
  for (const label of grade.labels) {
    label.verdict = truth[pick(truth.length)];
    label.evidence = 'External observation';
    label.witness = 'missing';
    if (pick(2)) retained.push(label.id);
    if (pick(2)) supported.push(label.id);
  }
  const selection = { retained, supported };
  const result = score(packet, grade, selection);
  for (const [subset, observed] of [[claims.map(c => c.id),result.raw],[retained,result],[supported,result.supportedOnly]]) {
    const labels = grade.labels.filter(r => subset.includes(r.id));
    const missed = defects.filter(d => !labels.some(l => l.verdict === d.id)).map(d => d.id);
    const hits = defects.length - missed.length;
    const other = labels.filter(r => ['unknown','false'].includes(r.verdict)).length;
    assert.deepEqual(observed.missed, missed);
    assert.equal(observed.recall, defects.length ? hits / defects.length : null);
    assert.equal(observed.precision, hits + other ? hits / (hits + other) : null);
    if (observed.lost) assert.deepEqual(observed.lost, missed.filter(id => grade.labels.some(r => r.verdict === id)));
  }
  // Presentation order and reviewer agreement cannot change the raw score.
  grade.labels.reverse();
  assert.deepEqual(score(packet, grade, { retained: supported, supported: retained }).raw, result.raw);
  mustFail(() => score(packet, { ...grade, digest: 'stale' }, selection));
  mustFail(() => score(packet, grade, { retained: [...retained,'extra'] }));
  if (claims.length) {
    const row = grade.labels[0];
    mustFail(() => score(packet, { ...grade, labels: grade.labels.slice(1) }, selection));
    mustFail(() => score(packet, { ...grade, labels: [...grade.labels,row] }, selection));
    const bad = ['met', '', null, [], {}, 'constructor', '__proto__', false, 1][pick(9)];
    mustFail(() => score(packet, { ...grade, labels: [{ ...row, verdict: bad }, ...grade.labels.slice(1)] }, selection));
  }
}
for (const yes of [true,false,null]) for (const no of [true,false,null]) {
  const judge = calibrate({ id: 'j', minimum: 1, examples: [
    { id: 'yes', expected: true, actual: yes }, { id: 'no', expected: false, actual: no },
  ] });
  assert.equal(judge.passed, yes === true && no === false);
}
console.log({ seed, rounds, reports, invalidRejected: invalid, calibrationPairs: 9 });
