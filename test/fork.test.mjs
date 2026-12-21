import test from 'node:test';
import assert from 'node:assert/strict';
import { stable, sha256 } from '../src/util.mjs';
import { planFork, registerControls, openingSlots, freezeOpenings, followupSlots, auditFork, scoreFork } from '../src/eval/fork.mjs';

const hash = body => sha256(stable(body));
const model = { cli:'1.0.0', effort:'high' };
const item = (id, kind, heldOut = true) => ({ id, kind, heldOut, verified:true, receipt:sha256(id) });
const catalog = [item('first','explicit'),item('second','implicit'),item('third','implicit'),
  item('later','retrospective'),item('outside','explicit',false)];

function fixture(block = 0, mechanisms = catalog) {
  const design = planFork({ id:'demo', seed:'seed', block, snapshot:sha256('source'), tools:sha256('policy'),
    objective:'Inspect this example.', register:registerControls(mechanisms.filter(m => m.heldOut)),
    budget:{ timeoutMs:100, maxToolCalls:3, contextTokens:1000, maxOutputTokens:100 },
    models:{ codex:{ ...model, id:'a' }, claude:{ ...model, id:'b' } } });
  const commitment = design.digest;
  const openings = openingSlots(design,commitment);
  const replies = openings.map(({ lane,promptHash }) => {
    const answer = { findings:[], done:false, messages:[{ kind:'observation', text:lane+'-note', evidence:[] }] };
    return { id:lane,promptHash,snapshot:design.snapshot,answer,outputHash:hash(answer),private:'not for delivery' };
  });
  const frozen = freezeOpenings(design,commitment,replies);
  const anchor = frozen.digest;
  const followups = followupSlots(design,commitment,frozen,anchor);
  const receipts = [...openings,...followups].map((job,i) => ({
    id:job.id, session:'session'+i, subscriptionOnly:true, isolationProof:hash(i), providerProof:hash(i+7),
    snapshot:design.snapshot, tools:design.tools, model:job.pin.id, effort:'high', cli:model.cli, state:'done',
    promptHash:job.promptHash, outputHash:replies[i]?.outputHash ?? hash(job.id), exposed:job.exposed,
    startedMs:Math.floor(i / 2) * 100, hardCaps:true, limits:{ ...job.limits }, durationMs:45, toolCalls:2,
    peakContext:800, cachedInput:60, uncachedInput:100, output:15,
  }));
  const grade = { causalOnly:true,blinded:true,independent:true,mechanisms:structuredClone(mechanisms),
    openings:frozen.openings.map(({id,digest},i) => ({ id,digest,findings:i || !mechanisms.length ? [] : ['first'] })),
    pairs:frozen.openings.map(({id}) => {
      const result = arm => {
        const r = receipts.find(row => row.id === arm+'-'+id);
        return { outputHash:r.outputHash, exposed:r.exposed,
          findings:mechanisms.length && arm==='G' ? ['second','later','outside'] : [] };
      };
      return { id,G:result('G'),P:result('P') };
    }) };
  return { design,commitment,frozen,anchor,replies,receipts,followups,grade };
}

test('same openings, private exposure and counterbalanced order with one shared cost', () => {
  const f = fixture();
  assert.deepEqual(f.design.order,fixture(1).design.order.reverse());
  assert.equal(f.receipts.length,6);
  assert.equal(new Set(f.receipts.map(r => r.session)).size,6);
  f.replies[0].answer.messages[0].text = 'modified';
  for (const job of f.followups) {
    assert.ok(job.prompt.includes(job.lane+'-note'));
    assert.equal(job.prompt.includes(job.lane === 'claude' ? 'codex-note' : 'claude-note'),job.arm === 'G');
    assert.ok(!job.prompt.includes('modified') && !job.prompt.includes('not for delivery'));
    assert.ok(!job.prompt.includes(f.design.register));
  }
  const audit = auditFork(f);
  assert.deepEqual(audit.errors,[]);
  assert.equal(audit.consumption.total.uncachedInput,600);
  assert.equal(audit.consumption.opening.output,30);
  assert.equal(audit.consumption.P.byLane.codex.cachedInput,60);
});

test('one deduplicated causal recovery from two remaining opportunities, no retrospective or extra credit', () => {
  const f = fixture();
  const r = scoreFork(f,f.grade);
  assert.equal(r.primary.delta,0.5);
  assert.equal(r.primary.remaining,2);
  assert.deepEqual(r.primary.G,{ gain:1,finalRecall:2/3,recovery:0.5 });
  assert.deepEqual(r.primary.P,{ gain:0,finalRecall:1/3,recovery:0 });
  assert.equal(r.byKind.retrospective.G.gain,1);
  assert.deepEqual(r.additional.G,['outside']);
  assert.equal(r.byKind.explicit.status,'no-misses');
  f.grade.openings[0].findings.push('second','third');
  const all = scoreFork(f,f.grade).primary;
  assert.equal(all.status,'no-misses');
  assert.equal(all.G.finalRecall,1);
  assert.equal(all.G.recovery,null);
  assert.equal(all.delta,null);
  const clean = fixture(0,[]);
  assert.equal(scoreFork(clean,clean.grade).primary.status,'no-controls');
  assert.equal(scoreFork(clean,clean.grade).primary.P.finalRecall,null);
});

test('unsafe opening fields, altered receipts, changed keys and reclassification are rejected', () => {
  const f = fixture();
  const first = f.replies[0];
  first.answer.unshared = 'data';
  first.outputHash = hash(first.answer);
  assert.throws(() => freezeOpenings(f.design,f.commitment,f.replies),/opening/);
  for (const change of [
    x => { x.design.limits.timeoutMs++; },
    x => { x.frozen.openings[0].answer.done = true; },
    x => { x.grade.mechanisms[1].kind = 'retrospective'; },
    x => { x.grade.mechanisms.pop(); x.grade.mechanisms.pop(); },
    x => { x.grade.pairs[0].P.outputHash = sha256('replaced'); },
    x => { x.grade.openings[0].digest = sha256('replaced'); },
    x => { x.grade.causalOnly = false; },
  ]) {
    const x = fixture();
    change(x);
    assert.throws(() => scoreFork(x,x.grade));
  }
});

test('no budget can be borrowed, no substitutions, missing accounting and cross-arm leaks fail closed', () => {
  for (const change of [
    r => { r[2].durationMs = 101; }, r => { r[4].toolCalls++; r[4].toolCalls++; },
    r => { r[3].limits.timeoutMs = 1000; }, r => { r[4].peakContext = 1001; },
    r => { r[5].output = 101; }, r => { r[1].effort = 'low'; },
    r => { delete r[3].cachedInput; }, r => { r[1].state = 'failed'; },
    r => { r[3].session = r[0].session; }, r => { r[4].model = 'different'; },
    r => { r[5].subscriptionOnly = false; }, r => { r[3].hardCaps = false; },
    r => { r[4].startedMs = 10; }, r => { r[3].exposed = []; },
    r => { r[4].tools = sha256('different'); }, r => { r[2].isolationProof = null; },
    r => { r.push(r[2]); }, r => { r.pop(); },
  ]) {
    const f = fixture();
    change(f.receipts);
    const audit = auditFork(f);
    assert.equal(audit.eligible,false);
    assert.equal(audit.consumption.total.attempts,f.receipts.length);
    assert.throws(() => scoreFork(f,f.grade),/Ineligible/);
  }
});

test('communication harms retain denominators, missing and inapplicable observations stay unknown', () => {
  const f = fixture();
  const counts = opportunities => ({ opportunities, count:0, evidence:sha256('observed') });
  f.grade.observations = {
    incorrectAdoption: { G:{ ...counts(4), count:1 }, P:counts(4) },
    abandonment:{ G:counts(0), P:counts(0) },
    newSubsystems:{ G:counts(6) },
  };
  const { harms, consumption } = scoreFork(f,f.grade);
  assert.equal(harms.incorrectAdoption.delta,0.25);
  assert.equal(harms.abandonment.G.fraction,null);
  assert.equal(harms.newSubsystems.delta,null);
  assert.equal(harms.confirmationShare.P,null);
  assert.equal(harms.unsupportedConfidence.G,null);
  assert.equal(consumption.total.wallMs,245);
  assert.equal(consumption.total.durationMs,270);
  f.grade.observations.incorrectAdoption.G.count = 5;
  assert.throws(() => scoreFork(f,f.grade),/harm evidence/);
});
