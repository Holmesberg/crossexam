// One completed two-lane fork, graded offline. Each mechanism is a blinded,
// independently verified normalized cause. Include *all* held-out controls,
// even those never reported. "explicit" is a contract violation, "implicit"
// a behavior inconsistency, "retrospective" a requirement added after the fact.
// Receipts and frozen opening digests are checked for consistency here. The
// caller authenticates records, grading independence and exposure externally.
import { check, index, key } from './score.mjs';

const kinds = ['explicit', 'implicit', 'retrospective', 'unknown'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function ids(list, catalog) {
  check(Array.isArray(list), 'Expected an array of mechanism or clue IDs.');
  const result = new Set();
  for (const id of list) {
    result.add(key(id));
    check(!catalog || catalog.has(id), 'Unknown mechanism ' + id);
  }
  return result;
}

function outcome(row, expected, catalog) {
  check(Array.isArray(row?.exposed) && row.exposed.length === expected.length &&
    expected.every(hash => row.exposed.includes(hash)), 'Wrong or missing frozen opening exposure.');
  return ids(row.findings, catalog);
}

// An exposure is an opportunity, not evidence that a peer supplied a result.
// Require an adjudicated link to the actual peer record. "suppressed" requires
// an explicit G withdrawal plus a matched P report, never just a missing hit.
function checkLink({ id, type, peer, own, evidence }, local, other, G, P, withdrawn) {
  check(typeof evidence === 'string' && evidence.trim() && other.sources.has(peer),
    'Missing peer source or adjudication evidence for ' + id);
  if (type === 'suppressed') {
    check(P.has(id) && withdrawn.has(id) && !G.has(id), 'Unsupported suppression of ' + id);
    return;
  }
  check(G.has(id) && !local.found.has(id), 'No new recipient report for ' + id);
  if (type === 'transferred') {
    check(peer === id && other.found.has(id), 'Transfer requires the same peer mechanism.');
    return;
  }
  check(!other.found.has(id) && !local.sources.has(peer), 'Expected a new mechanism and a peer-only source.');
  if (type === 'synthesized') {
    check(local.sources.has(own) && !other.sources.has(own), 'Synthesis needs distinct contributions from both openings.');
  } else check(type === 'stimulated' && own === undefined, 'Invalid stimulation or unknown link type.');
}

function compare(pair, local, other, catalog) {
  const G = outcome(pair.G, [local.digest, other.digest], catalog);
  const P = outcome(pair.P, [local.digest], catalog);
  const withdrawn = ids(pair.G.withdrawn ?? [], catalog);
  for (const id of withdrawn) check(!G.has(id), 'Contradictory G disposition for ' + id);
  const links = index(pair.links ?? [], 'provenance link');
  for (const link of links.values()) checkLink(link, local, other, G, P, withdrawn);

  const findings = [...new Set([...local.found, ...G, ...P])].sort().map(id => {
    const link = links.get(id);
    const opening = local.found.has(id);
    // Classify the exchange when present. A private-only report or a cause
    // already in one's own opening has an independent source. A simultaneous
    // P hit alone cannot establish how an unlinked G report arose.
    const classification = link?.type ?? (opening || !G.has(id) ? 'independent' : 'unknown');
    return { id, kind: catalog.get(id).kind, opening, G: G.has(id), P: P.has(id), classification,
      ...(link && { peer: link.peer, evidence: link.evidence }),
      ...(link?.type === 'synthesized' && { own: link.own }) };
  });
  return { id: pair.id, findings };
}

// openings: [{id: 'codex'|'claude', digest, findings: [ids], clues: [ids]}]
// Include causes described in notes under findings. Clues are lesser source
// fragments, with separate IDs. pairs use the same two IDs, each with
// G/P: {exposed: [opening digests], findings: [ids]} and optional links such
// as {id: 'm3', type: 'synthesized', own: 'c1', peer: 'c2', evidence: 'ref3'}.
// G.withdrawn lists explicit retractions. P sees only its own opening.
export function buildProvenanceReport({ blinded, independent, mechanisms, openings, pairs } = {}) {
  check(blinded === true && independent === true, 'Require blinded, independent adjudication.');
  const catalog = index(mechanisms, 'mechanism');
  for (const row of catalog.values()) {
    check(kinds.includes(row.kind) && typeof row.heldOut === 'boolean', 'Invalid mechanism kind or held-out flag.');
    check(row.verified === true && digest(row.receipt), 'Missing independent verification for ' + row.id);
  }
  const frozen = index(openings, 'opening');
  const outcomes = index(pairs, 'pair');
  const lanes = ['codex', 'claude'];
  check(frozen.size === 2 && outcomes.size === 2 && lanes.every(id => frozen.has(id) && outcomes.has(id)),
    'Require one opening and one pair for each lane.');
  const records = lanes.map(id => {
    const opening = frozen.get(id);
    const found = ids(opening.findings, catalog);
    const clues = ids(opening.clues ?? []);
    for (const clue of clues) check(!catalog.has(clue), 'Clue IDs must be separate from mechanisms.');
    return { digest: opening.digest, found, sources: new Set([...found, ...clues]) };
  });
  check(records.every(row => digest(row.digest)) && records[0].digest !== records[1].digest,
    'Supply distinct frozen opening digests.');
  const reports = lanes.map((id, i) => compare(outcomes.get(id), records[i], records[1 - i], catalog));

  // Team outcomes retain both originals. Count a mechanism once per arm,
  // including when both follow-ups found it or a lane repeated it.
  const rows = reports.flatMap(report => report.findings);
  const observed = stage => new Set(rows.filter(row => row[stage]).map(row => row.id));
  const opening = observed('opening');
  const G = observed('G');
  const P = observed('P');
  const recovery = [...new Set([...G, ...P])].filter(id => !opening.has(id)).sort();
  const arm = found => ({ found: [...new Set([...opening, ...found])].sort(),
    recovered: recovery.filter(id => found.has(id)) });
  const heldOut = Object.fromEntries(kinds.map(kind => {
    const gold = mechanisms.filter(row => row.heldOut && row.kind === kind);
    const hits = found => gold.filter(({ id }) => opening.has(id) || found.has(id)).length;
    return [kind, { total: gold.length, opening: hits(opening), G: hits(G), P: hits(P) }];
  }));
  return { lanes: reports, opening: [...opening].sort(), G: arm(G), P: arm(P), heldOut,
    paired: { both: recovery.filter(id => G.has(id) && P.has(id)),
      GOnly: recovery.filter(id => !P.has(id)), POnly: recovery.filter(id => !G.has(id)) } };
}
