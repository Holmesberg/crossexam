import fs from 'node:fs';
import path from 'node:path';
import { otherLane } from '../lanes/index.mjs';
import { preamble } from './plan.mjs';
import { readJson, sha256, writeJson } from '../util.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.crossexam', '.claude', 'dist', 'build', 'coverage', '.next', '.cache']);
const SKIP_FILES = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|ttf|mp4|lock|map)$|(?:^|[\\/])(?:\.env(?:\..*)?|\.dev\.vars|auth\.json)$/i;

export const WITNESS_KINDS = ['failing-test', 'browser-steps'];

export const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'claim', 'file', 'lines', 'mechanism', 'severity', 'witness'],
        properties: {
          title: { type: 'string' },
          claim: { type: 'string' },
          file: { type: 'string' },
          lines: { type: 'string' },
          mechanism: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          witness: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'content'],
            properties: { kind: { type: 'string', enum: WITNESS_KINDS }, content: { type: 'string' } },
          },
        },
      },
    },
  },
};

export const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'reason', 'evidence'],
  properties: {
    verdict: { type: 'string', enum: ['confirmed', 'rejected', 'unverifiable'] },
    reason: { type: 'string' },
    evidence: { type: 'string' },
  },
};

export function listFiles(root, base = root) {
  const info = fs.statSync(root);
  if (info.isFile()) return [root];
  return fs.readdirSync(root, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const file = path.join(root, entry.name);
      if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : listFiles(file, base);
      return entry.isFile() && !SKIP_FILES.test(file) ? [file] : [];
    });
}

// Deterministic slices: files in path order, packed until a slice holds sliceFiles files or sliceBytes bytes.
export function makeSlices(targets, cwd, { sliceFiles = 10, sliceBytes = 120000 } = {}) {
  const shown = (file) => {
    const relative = path.relative(cwd, file);
    return (relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file).split(path.sep).join('/');
  };
  const slices = [];
  let current;
  for (const file of targets.flatMap((target) => listFiles(target))) {
    const size = fs.statSync(file).size;
    if (current && (current.paths.length >= sliceFiles || current.bytes + size > sliceBytes)) current = undefined;
    if (!current) {
      current = { name: `s${String(slices.length + 1).padStart(2, '0')}`, paths: [], bytes: 0 };
      slices.push(current);
    }
    current.paths.push(shown(file));
    current.bytes += size;
  }
  return slices.map(({ name, paths }) => ({ name, paths }));
}

export const hunterPrompt = (context, slice) => `${context}

# Your task: hunt for real defects in one slice of the code

Your slice (read these files; follow imports only as far as a claim needs):
${slice.paths.map((file) => `- ${file}`).join('\n')}

Find defects that make the code do the wrong thing: wrong results, lost data, security holes, crashes, broken contracts. Do not report style, naming, missing tests or speculation. Another agent, from a different model family, will try to disprove each finding, so report only what you can support.

Each finding needs:
- a claim, in one sentence;
- the file and line range;
- the mechanism: the exact path through the code that produces the wrong behaviour, in order;
- a witness that someone else can run: either a failing test (complete, runnable source with the assertion that fails today) or exact browser steps (URL, actions, expected and actual result). A finding without a runnable witness is discarded.

You cannot write files: your write access is read-only and a write may be refused. Put every finding in your final message as the JSON object that matches the schema, and nothing else. Return {"findings": []} if you find nothing.`;

export const skepticPrompt = (context, finding) => `${context}

# Your task: disprove a reported defect

Another agent reported the defect below. Your job is to show it is wrong. Read the code it cites and the code around it. Look for the guard, caller, type, config or test that makes it impossible; check that the mechanism's steps really happen in that order; check that the witness would really fail today and for the stated reason.

- "rejected": you found why it is not a defect, or the witness would not fail as claimed. Say exactly why, with file and line.
- "confirmed": you tried to disprove it and could not; the mechanism holds and the witness would fail. Say what you checked.
- "unverifiable": you could not settle it from the code and the witness.

Work read-only. Do not run servers. Return JSON that matches the schema.

# Reported defect

Title: ${finding.title}
Claim: ${finding.claim}
Location: ${finding.file}:${finding.lines}
Severity: ${finding.severity}

## Mechanism

${finding.mechanism}

## Witness (${finding.witness.kind})

${finding.witness.content}`;

const usable = (finding) => WITNESS_KINDS.includes(finding.witness?.kind) && String(finding.witness?.content ?? '').trim().length >= 20 &&
  [finding.claim, finding.file, finding.mechanism].every((value) => String(value ?? '').trim());

const hay = (finding) => `${finding.title}\n${finding.claim}\n${finding.file}\n${finding.mechanism}`.toLowerCase();
const matches = (finding, pattern) => hay(finding).includes(String(pattern).toLowerCase());

export function judgeControl(control, surviving) {
  const missed = control.defects.filter((defect) => !surviving.some((finding) => !finding.planted && matches(finding, defect.match)));
  const accepted = surviving.filter((finding) => finding.planted).map((finding) => finding.id);
  return { status: missed.length || accepted.length ? 'failed' : 'passed', missedDefects: missed.map((defect) => defect.id), acceptedFalseFindings: accepted };
}

function loadControl(file) {
  const control = readJson(file);
  const good = control && Array.isArray(control.defects) && control.defects.every((item) => item.id && item.match) &&
    (control.falseFindings ?? []).every((item) => item.id && usable(item));
  if (!good) throw new Error('The control file needs defects[{id, match}] and falseFindings[{id, title, claim, file, lines, mechanism, severity, witness}].');
  return { defects: control.defects, falseFindings: control.falseFindings ?? [] };
}

export default {
  name: 'hunt',
  summary: 'Fresh read-only hunters take slices of a target; a fresh skeptic from the other model family tries to disprove each finding; a planted-defect control checks the hunt itself.',
  async run(ctx, { targets = [], slicesFile, controlFile }) {
    const cwd = ctx.run.spec.cwd ?? process.cwd();
    const roots = (targets.length ? targets : [cwd]).map((target) => path.resolve(cwd, target));
    const slices = slicesFile ? readJson(slicesFile) : makeSlices(roots, cwd, ctx.profile.hunt);
    if (!Array.isArray(slices) || !slices.length || slices.some((slice) => !slice.name || !Array.isArray(slice.paths))) {
      throw new Error('Nothing to hunt: the target has no files, or the slices file is not [{name, paths}].');
    }
    const control = controlFile ? loadControl(controlFile) : undefined;
    const context = preamble(ctx.profile);
    const lanes = ['claude', 'codex'];
    const step = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    const hunted = await ctx.parallel(slices.map((slice, index) => () =>
      ctx.agent({
        id: `hunt-${step(slice.name)}`, lane: lanes[index % 2], role: 'hunter', prompt: hunterPrompt(context, slice), schema: FINDINGS_SCHEMA,
      })));

    const candidates = [];
    const rejected = [];
    hunted.forEach((result, index) => {
      result.json.findings.forEach((finding, number) => {
        const id = `${step(slices[index].name)}-${number + 1}`;
        // The skeptic comes from the other family than the one the slice was given to, whoever answered for it.
        const record = { id, slice: slices[index].name, hunter: lanes[index % 2], answeredBy: result.lane, ...finding };
        if (usable(finding)) candidates.push(record);
        else rejected.push({ ...record, reason: 'no runnable witness, or the claim, file or mechanism is empty; not sent to a skeptic' });
      });
    });
    for (const [index, planted] of (control?.falseFindings ?? []).entries()) {
      candidates.push({ ...planted, slice: 'control', hunter: lanes[index % 2], planted: true });
    }
    // The skeptic sees only the finding, in an order that does not reveal which ones were planted.
    candidates.sort((a, b) => (sha256(`${ctx.run.id}${a.id}`) < sha256(`${ctx.run.id}${b.id}`) ? -1 : 1));

    const verdicts = await ctx.parallel(candidates.map((finding) => () =>
      ctx.agent({
        id: `skeptic-${step(finding.id)}`, lane: otherLane(finding.hunter), role: 'skeptic', prompt: skepticPrompt(context, finding), schema: VERDICT_SCHEMA,
      })));

    const surviving = [];
    candidates.forEach((finding, index) => {
      const { json, lane } = verdicts[index];
      // A host stands in for the family it was asked as. Routing one command line to the other leaves a single family on both sides.
      const routed = (asked) => (['claude', 'codex'].includes(ctx.run.spec.laneOverrides?.[asked]) ? ctx.run.spec.laneOverrides[asked] : asked);
      const family = (asked, answered) => (answered === 'host' || !answered ? routed(asked) : answered);
      const sameFamily = family(finding.hunter, finding.answeredBy) === family(otherLane(finding.hunter), lane);
      const record = { ...finding, skeptic: { lane, verdict: json.verdict, reason: json.reason, evidence: json.evidence }, ...(sameFamily && { sameFamily }) };
      (json.verdict === 'confirmed' ? surviving : rejected).push(record);
    });
    const judged = control && { ...judgeControl(control, surviving), defects: control.defects.length, falseFindings: control.falseFindings.length };
    const result = {
      generatedAt: new Date().toISOString(),
      slices,
      surviving: surviving.map(({ planted, ...rest }) => ({ ...rest, ...(planted && { planted }) })),
      rejected,
      sameFamily: [...surviving, ...rejected].filter((finding) => finding.sameFamily).length,
      control: judged ?? { status: 'not run', note: 'No control file: nothing shows this hunt can find a known defect or refuse a known false one.' },
    };
    writeJson(ctx.file('findings.json'), result);
    if (judged?.status === 'failed') {
      const parts = [];
      if (judged.missedDefects.length) parts.push(`missed planted defect(s) ${judged.missedDefects.join(', ')}`);
      if (judged.acceptedFalseFindings.length) parts.push(`accepted planted false finding(s) ${judged.acceptedFalseFindings.join(', ')}`);
      throw new Error(`Hunt control failed: ${parts.join('; ')}. See findings.json; do not trust this hunt.`);
    }
    return { findings: ctx.file('findings.json'), surviving: surviving.length, rejected: rejected.length, sameFamily: result.sameFamily, control: result.control.status };
  },
};
