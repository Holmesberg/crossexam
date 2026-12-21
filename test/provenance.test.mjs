import assert from 'node:assert/strict';
import test from 'node:test';
import { buildProvenanceReport } from '../src/eval/provenance.mjs';

function fork() {
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const cause = (id, kind, heldOut = true) => ({ id, kind, heldOut, verified: true, receipt: 'c'.repeat(64) });
  return {
    blinded: true, independent: true,
    mechanisms: [
      cause('early', 'explicit'), cause('copy', 'implicit'), cause('missed', 'implicit'),
      cause('prompted', 'explicit'), cause('combined', 'implicit'), cause('private', 'unknown'),
      cause('both', 'implicit'), cause('withdrawal', 'explicit'), cause('extra', 'retrospective', false),
    ],
    openings: [
      { id: 'codex', digest: a, findings: ['early', 'early'], clues: ['left'] },
      { id: 'claude', digest: b, findings: ['copy'], clues: ['right'] },
    ],
    pairs: [
      { id: 'codex',
        G: { exposed: [b, a], findings: ['copy', 'prompted', 'combined', 'both', 'extra'], withdrawn: ['withdrawal'] },
        P: { exposed: [a], findings: ['private', 'withdrawal', 'both'] },
        links: [
          { id: 'copy', type: 'transferred', peer: 'copy', evidence: 'citation 1' },
          { id: 'prompted', type: 'stimulated', peer: 'right', evidence: 'citation 2' },
          { id: 'combined', type: 'synthesized', peer: 'right', own: 'left', evidence: 'citation 3' },
          { id: 'withdrawal', type: 'suppressed', peer: 'right', evidence: 'explicit retraction' },
        ] },
      { id: 'claude',
        G: { exposed: [a, b], findings: ['prompted', 'prompted'] },
        P: { exposed: [b], findings: [] } },
    ],
  };
}

test('provenance is per recipient and needs evidence beyond co-occurrence or silence', () => {
  const data = fork();
  const before = structuredClone(data);
  const { lanes } = buildProvenanceReport(data);
  assert.deepEqual(data, before);
  const classes = lane => Object.fromEntries(lane.findings.map(row => [row.id, row.classification]));
  assert.deepEqual(classes(lanes[0]), {
    early: 'independent', copy: 'transferred', prompted: 'stimulated', combined: 'synthesized',
    withdrawal: 'suppressed', private: 'independent', both: 'unknown', extra: 'unknown',
  });
  assert.deepEqual(classes(lanes[1]), { copy: 'independent', prompted: 'unknown' });
  assert.deepEqual(lanes[0].findings.find(row => row.id === 'combined'), {
    id: 'combined', kind: 'implicit', opening: false, G: true, P: false, classification: 'synthesized',
    peer: 'right', own: 'left', evidence: 'citation 3',
  });
  data.pairs[0].links = [];
  const unlinked = classes(buildProvenanceReport(data).lanes[0]);
  assert.equal(unlinked.copy, 'unknown');
  assert.equal(unlinked.withdrawal, 'independent');
});

test('count unique recoveries after both frozen openings and retain misses by requirement type', () => {
  const data = fork();
  data.pairs.reverse();
  const result = buildProvenanceReport(data);
  assert.deepEqual(result.opening, ['copy', 'early']);
  assert.deepEqual(result.G, {
    found: ['both', 'combined', 'copy', 'early', 'extra', 'prompted'],
    recovered: ['both', 'combined', 'extra', 'prompted'],
  });
  assert.deepEqual(result.P.recovered, ['both', 'private', 'withdrawal']);
  assert.deepEqual(result.paired, { both: ['both'], GOnly: ['combined', 'extra', 'prompted'], POnly: ['private', 'withdrawal'] });
  assert.deepEqual(result.heldOut, {
    explicit: { total: 3, opening: 1, G: 2, P: 2 },
    implicit: { total: 4, opening: 1, G: 3, P: 2 },
    retrospective: { total: 0, opening: 0, G: 0, P: 0 },
    unknown: { total: 1, opening: 0, G: 0, P: 1 },
  });
});

test('unverified, incomplete, mismatched and cross-exposed forks cannot enter the report', () => {
  for (const change of [
    d => { d.blinded = false; },
    d => { d.independent = false; },
    d => { d.mechanisms[0].verified = false; },
    d => { d.mechanisms[0].receipt = ' '; },
    d => { d.mechanisms[0].kind = 'bug'; },
    d => { delete d.mechanisms[0].heldOut; },
    d => d.mechanisms.push(d.mechanisms[0]),
    d => d.openings.pop(),
    d => d.pairs.pop(),
    d => { d.pairs[0].id = 'other'; },
    d => { d.openings[0].digest = 'f'.repeat(64); },
    d => d.openings[0].clues.push('early'),
    d => d.openings[0].findings.push('ungraded'),
    d => d.pairs[0].P.findings.push('ungraded'),
    d => d.pairs[1].P.exposed.push(d.openings[0].digest),
    d => { d.pairs[0].G.exposed = [d.openings[0].digest, d.openings[0].digest]; },
    d => { delete d.pairs[1].P.findings; },
  ]) {
    const data = fork();
    change(data);
    assert.throws(() => buildProvenanceReport(data));
  }
});

test('reject inconsistent links, in particular a P hit with no explicit withdrawal in G', () => {
  for (const change of [
    p => p.links.push(p.links[0]),
    p => { p.links[0].peer = 'right'; },
    p => { p.links[1].evidence = ' '; },
    p => { p.links[1].peer = 'left'; },
    p => { p.links[1].type = 'guessed'; },
    p => { p.links[2].own = 'right'; },
    p => { p.links[2].peer = 'missing'; },
    p => { p.G.withdrawn = []; },
    p => p.G.findings.push('withdrawal'),
    p => { p.P.findings = []; },
  ]) {
    const data = fork();
    change(data.pairs[0]);
    assert.throws(() => buildProvenanceReport(data));
  }
});
