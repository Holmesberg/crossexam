import { plan, prepare, auditTrial } from '../src/eval/study.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { demo } from '../examples/eval-demo/demo.mjs';
import { evaluate, packet } from '../src/eval/files.mjs';
import { calibrate, makePacket, score } from '../src/eval/score.mjs';
import { summarize } from '../src/eval/history.mjs';
import { readJson, writeJson, sha256, stable } from '../src/util.mjs';
import { parseClaude } from '../src/lanes/claude.mjs';
import { parseCodex } from '../src/lanes/codex.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('published pilot separates partial reviews, deduplicates causes and counts cached input once', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'benchmarks/pilot.mjs'), '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const { completedOnly, allDiscovery, trials, usage } = JSON.parse(result.stdout);
  assert.deepEqual(completedOnly, {
    reports: 88, verified: 65, uncertain: 22, false: 1, distinct: 41, codexOnly: 35, both: 2, claudeOnly: 4,
  });
  assert.equal(allDiscovery.reports, 110);
  assert.equal(allDiscovery.distinct, 45);
  const partial = trials.find(t => !t.complete);
  assert.equal(partial.reviews.failed, 1);
  assert.equal(partial.reviews.lostIfVetoed.length, 1);
  assert.deepEqual(partial.controls, { hits: [2, 4], eligible: 8 });
  assert.equal(usage.tokens, usage.uncached + usage.cached + usage.output);
  assert.equal(usage.tokens, 55_644_061);
});

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-eval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function cli(...args) {
  return spawnSync(process.execPath, [path.join(root, 'bin/crossexam.mjs'), ...args], { encoding:'utf8' });
}
const gold = { id: 'shop', target:'fixture-1', defects: [{ id:'D1',rubric:'Short page' },{ id:'D2',rubric:'Rounding' }] };
function sample() {
  const result = makePacket(gold, { claims: ['a','b','c','d','e'].map(id => ({ id, claim:'pager.mjs' })) });
  result.grade.labels.forEach((r,i) => Object.assign(r, { verdict: ['D1','D1','D2','false','unknown'][i], evidence:'Control', witness:'missing' }));
  return result;
}
const selection = { retained: ['a','d','e'], supported: ['d'] };

test('a repeated true answer buys no extra credit and an agreed falsehood earns none', () => {
  const p = sample();
  const result = score(p, p.grade, selection);
  assert.equal(result.raw.recall, 1);
  assert.equal(result.raw.duplicates, 1);
  assert.equal(result.raw.precision, 0.5);
  assert.equal(result.precision, 1/3);
  assert.deepEqual(result.lost, ['D2']);
  assert.deepEqual(result.supportedOnly.lost, ['D1','D2']);
  assert.equal(result.supportedOnly.precision, 0);
  assert.equal(result.unknown, 1);
  assert.equal(result.reproducerValidity, null);
});

test('no findings on a clean case is not perfect precision, recall or witness validity', () => {
  const p = makePacket({ ...gold, defects: [] }, { claims: [] });
  const result = score(p, p.grade, { retained: [] });
  assert.equal(result.precision, null);
  assert.equal(result.recall, null);
  assert.equal(result.falsePositives, 0);
  assert.equal(result.reproducerValidity, null);
});

test('stale, partial, unsupported and malformed labels are rejected', () => {
  for (const change of [
    p => { p.content.claims[0].claim = 'changed'; },
    p => { p.reference = structuredClone(gold); p.reference.defects[0].rubric = 'changed'; },
    p => p.grade.labels.pop(), p => p.grade.labels.push(p.grade.labels[0]),
    p => { p.grade.labels[0].verdict = 'invented'; },
    p => { p.grade.labels[0].witness = 'valid'; },
    p => { p.grade.labels[0].evidence = ' '; },
    p => { p.grade.by = 'model'; },
  ]) {
    const p = sample();
    change(p);
    assert.throws(() => score(p, p.grade, selection));
  }
});

test('judge needs positive and negative calibration and cannot attest to execution', () => {
  const yes = { id:'yes', expected:true, actual:true };
  const no = { id:'no', expected:false, actual:false };
  const config = { id:'v1', minimum:0.9, examples:[yes, no] };
  assert.throws(() => calibrate({ ...config, examples:[yes] }), /both/);
  const p = sample();
  Object.assign(p.grade, { by:'judge', judge:'v1' });
  for (const actual of [null,true]) {
    const bad = calibrate({ ...config, examples:[yes, { ...no, actual }] });
    assert.equal(bad.passed, false);
    assert.throws(() => score(p, p.grade, selection, bad), /calibration/);
  }
  assert.equal(score(p, p.grade, selection, calibrate(config)).precision, 1/3);
  const w = makePacket(gold, { claims:[{ id:'a', witness:{kind:'failing-test',content:'test'} }] });
  assert.throws(() => score(w, { ...w.grade, by:'judge', judge:'v1', labels:[{id:'a',verdict:'D1',witness:'valid',evidence:'I believe it'}] },
    { retained:['a'] }, calibrate(config)), /execution/);
});

test('requirement omissions remain visible after synthesis', () => {
  const p = makePacket({ id:'plan',target:'brief',requirements:gold.defects }, { answers:['both'],reviews:[],final:'one' });
  p.grade.labels.forEach((r,i) => Object.assign(r, { before:'met',verdict:i ? 'missed':'met',evidence:'Compare to brief' }));
  assert.deepEqual(score(p,p.grade), { beforeRequirements:1,requirements:0.5,lost:['D2'],gained:[],unknown:0 });
});

test('compare by case and trial, reject reuse, missing pairs, changed sources and unknown denominators', () => {
  const r = { arm:'a',case:'one',trial:1,run:'run1',recall:1,tokens:100,wallMs:1,snapshot:'abc' };
  const s = { ...r, arm:'b', run:'run2',recall:0.5 };
  const c = { baseline:'a',candidate:'b',metric:'recall',maxDrop:0 };
  assert.equal(summarize([s,r],c).gate,'failed');
  assert.equal(summarize([s,r],{ ...c,maxDrop:0.5 }).gate,'passed');
  for (const patch of [{run:'run1'},{trial:2},{snapshot:'other'},{grader:'other'}]) {
    assert.throws(() => summarize([r,{...s,...patch}],c));
  }
  for (const patch of [{snapshot:null},{recall:null},{budget:{maxAgents:1}}]) {
    assert.equal(summarize([r,{...s,recall:1,...patch}],c).gate,'failed');
  }
  assert.throws(() => summarize([r,s], {...c,maxDorp:0}), /Unknown/);
});

test('demo runs all six strategies twice, supports detached scoring and refuses edits', async t => {
  const dir = temp(t);
  const file = await demo(dir);
  const report = evaluate(file);
  assert.equal(report.history.length, 6);
  assert.equal(report.gate, 'off');
  assert.equal(report.comparison.differences.mean,-0.5);
  const pair = report.rows.find(row => row.id === 'critique-2');
  assert.equal(pair.reproducedRecall,1);
  assert.equal(pair.supportedOnly.reproducedRecall,0);
  assert.deepEqual(pair.discovery.map(pass => pass.unique),[['page'],[]]);
  assert.equal(report.history.find(r => r.arm === 'scripted').recall.sampleSD,Math.SQRT1_2);
  const printed = cli('packet',file,'critique-2');
  assert.equal(printed.status,0,printed.stderr);
  assert.doesNotMatch(printed.stdout,/skeptic|claude|codex|critique|surviving|rejected/);
  const suite = readJson(file);
  suite.comparison.maxDrop = 0;
  writeJson(file,suite);
  const result = cli('eval',file);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).gate,'failed');
  const sample = suite.samples[0];
  fs.appendFileSync(path.join(dir,sample.run,'findings.json'),' ');
  assert.throws(() => packet(file,sample.id), /changed/);
});

test('task, plan and hunt work through the CLI with fake lanes and immutable snapshots', t => {
  const dir = temp(t);
  const cwd = path.join(dir,'target');
  fs.mkdirSync(cwd);
  const brief = path.join(dir,'brief.md');
  fs.writeFileSync(brief,'Find and explain incorrect behavior.');
  fs.writeFileSync(path.join(cwd,'a.mjs'),'export const x=0;');
  const fake = name => ({ bin:process.execPath,binArgs:[path.join(root,'test','fixtures','fake-' + name + '.mjs')] });
  const profile = writeJson(path.join(dir,'profile.json'), { lanes:{ claude:fake('claude'),codex:fake('codex') } });
  const state = path.join(dir,'state');
  for (const name of ['task','plan','hunt']) {
    const args = name === 'plan' ? ['--brief',brief,'--recheck-revision'] : name === 'task' ? ['--brief',brief,'--strategy','critique'] : ['--strategy','independent'];
    const result = cli('run', name, '--snapshot','--cwd',cwd,'--state',state,'--profile',profile,...args);
    assert.equal(result.status,name === 'hunt' ? 0 : 3, result.stdout + result.stderr);
    const run = path.join(state,'runs',result.stdout.match(/Started run ([^.]+)/)[1]);
    const sample = {id:'trial',case:'shop',trial:1,run,grade:'labels.json'};
    const reference = name === 'hunt' ? gold : { id:'shop',target:'brief',requirements:gold.defects };
    const file = writeJson(path.join(dir,'suite.json'),{version:1,cases:[reference],samples:[sample]});
    const p = packet(file,sample.id);
    for (const r of p.grade.labels) Object.assign(r,{before:'met',verdict:'missed',evidence:'Fixture'});
    writeJson(path.join(dir,sample.grade),p.grade);
    const [row] = evaluate(file).rows;
    assert.ok(row.tokens > 0);
    assert.ok(row.snapshot);
    assert.equal(row.workflow,name);
    if (name !== 'hunt') assert.deepEqual(row.lost,['D1','D2']);
  }
});

test('absent token telemetry cannot look like free work', () => {
  assert.equal(parseClaude('{"subtype":"success","result":"x","usage":{}}').usage,undefined);
  assert.equal(parseCodex('{"type":"turn.completed"}','x').usage,undefined);
});

test('later repeated claims, verified recoveries and discoveries outside the key stay separate', () => {
  const p = sample();
  const [a,b,c,d,e] = p.grade.labels;
  const proof = { verified: true, receipt: 'Oracle result 5' };
  Object.assign(a, { cause: 'incorrect' });
  Object.assign(b, proof, { cause: 'correct' });
  Object.assign(c, proof, { cause: 'correct' });
  Object.assign(d, proof, { verdict: 'additional', mechanism: 'extra' });
  e.reason = 'ambiguous';
  const passes = [{ lane: 'x', ids: ['a'] }, { lane: 'y', ids: ['b','c','d','e'], round: 1, elapsedMs: 40 }];
  const get = () => score(p, p.grade, { ...selection, passes });
  const r = get();
  assert.deepEqual(r.investigation.recovered, ['D2']);
  assert.deepEqual(r.investigation.newlyVerifiedDiscoveries, ['D2','+extra']);
  assert.deepEqual(r.investigation.common, ['D1']);
  assert.equal(r.investigation.firstVerifiedReportMs, 40);
  assert.equal(r.investigation.causeAccuracy, 2/3);
  assert.equal(r.investigation.ambiguous, 1);
  assert.equal(r.raw.recall, 1);
  assert.deepEqual(r.verifiedLost, ['D1','D2']);
  delete b.receipt;
  assert.throws(get, /independent evidence/);
});

test('the explorer embeds exactly the published data and supports offline use', () => {
  const html = fs.readFileSync(path.join(root,'benchmarks/index.html'),'utf8');
  const json = html.split('<script id="data" type="application/json">')[1].split('</script>')[0];
  assert.deepEqual(JSON.parse(json), readJson(path.join(root,'benchmarks/pilot.json')));
  assert.doesNotMatch(html, /https?:|fetch\(/);
});

test('study allocation is reproducible, strips labels and rejects drift before dispatch and scoring', () => {
  const hash = '1'.repeat(64);
  const pin = { cli: '1.4.2', effort: 'high' };
  const models = { codex: { ...pin, id: 'left' }, claude: { ...pin, id: 'right' } };
  const request = { seed: 'pilot', cases: [{ id:'one', snapshot:hash, answer: 'hidden' }], repetitions: 4, objective: hash, models };
  const chart = plan(request);
  assert.equal(chart.rows.length, 40);
  assert.deepEqual(chart, plan(request));
  assert.notDeepEqual(chart.rows, plan({ ...request, seed: 'other' }).rows);
  assert.doesNotMatch(JSON.stringify(chart), /hidden/);
  assert.equal(chart.rows.filter(r => r.arm === 'H' && r.inputs.lead === 'codex').length, 2);
  const status = { subscription: true, overage: false, tools: hash, receipt: hash, efforts: ['high'] };
  const evidence = { isolated: true, immutable: true, snapshot: hash, objective: hash, environment: hash, tools: hash,
    budget: { agentMinutes: 1, totalMinutes: 2, maxAgents: 1 },
    codex: { ...models.codex,...status }, claude: { ...models.claude,...status } };
  const pos = chart.rows.findIndex(r => r.arm === 'A');
  assert.throws(() => prepare(chart, pos), /isolation/);
  for (const delta of [{ id: 'alias' },{ efforts: [] },{ overage: true },{ tools: null },{ subscription: false }]) {
    assert.throws(() => prepare(chart, pos, { ...evidence, claude: { ...evidence.claude, ...delta } }), /lane/);
  }
  const spec = prepare(chart, pos, evidence);
  const step = { lane: 'codex', wanted: 'codex', status: 'done', role: 'hunter', sandbox: 'read-only', model: 'left',
    promptHash: hash, session: 'clean', durationMs: 4, usage: { input: 2, cachedInput: 1, output: 1 }, effort: 'high' };
  const run = { workflow: 'hunt', state: 'done', snapshot: hash, spec, budget: spec.profile.budget, steps: { hunter: step } };
  const receipts = { hunter: { ...pin, actualModel: 'left', prompt: hash, environment: hash, tools: hash, isolated: true } };
  const audit = () => auditTrial(chart, pos, run, receipts, evidence);
  assert.ok(audit().eligible);
  receipts.hunter.actualModel = 'fallback';
  assert.ok(!audit().eligible);
  run.state = 'paused_budget';
  assert.ok(audit().errors.includes('incomplete'));
  chart.rows.reverse();
  assert.throws(audit, /changed/);
});

test('paired controls reject partial proof, tampering, clean-to-clean passes and an empty wrong snapshot', () => {
  const target = '8'.repeat(64), counterpart = '9'.repeat(64), probe = '7'.repeat(64);
  const ref = { id: 'ref', target, protocol:'paired-v1', defects: [{ id: 'a', rubric:'expected', counterpart, probe }] };
  const packet = makePacket(ref, { snapshot:target, claims: [{ id:'f' }] });
  const proof = { packet: packet.grade.digest, claim: 'f', verdict: 'a', complete:true, before:'fail', after:'pass', counterpart, probe };
  const label = packet.grade.labels[0];
  Object.assign(label, { verdict:'a', evidence:'isolated test', proof, witness:'missing', cause:'correct', verified:true });
  const run = () => score(packet, packet.grade, { retained:['f'] });
  const sign = () => { label.receipt = sha256(stable(proof)); };
  sign();
  assert.equal(run().investigation.causalRecall,1);
  proof.complete = false;
  assert.throws(run,/receipt/);
  sign();
  assert.throws(run,/incomplete/);
  proof.complete = true;
  proof.before = 'pass';
  sign();
  assert.throws(run,/paired failure/);
  const silent = makePacket(ref, { snapshot:counterpart, claims:[] });
  assert.throws(() => score(silent, silent.grade, { retained:[] }), /snapshot/);
});
