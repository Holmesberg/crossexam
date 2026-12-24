import fs from 'node:fs';
import path from 'node:path';
import { acquire } from '../store.mjs';
import { iso, newId, readJson, sha256, stable, writeJson } from '../util.mjs';
import { inside, resolvedPath } from '../verify-policy.mjs';
import { repository } from './repository.mjs';
import { reviewSummary } from './report.mjs';
import { preflight, participate } from './participants.mjs';
import { answer, binding, challenge, disclosure, examples, OwnerDecision, promptFor, verdict } from './rules.mjs';
import { createVerifier, evaluateProbePair, prove, verifyPackage, verifyRepair } from './verify.mjs';

const live = { preflight, participate, createVerifier };

export function assignment(item) {
  return item % 5 === 0 ? { prove: 'claude', repair: 'codex', attack: 'claude' }
    : { prove: 'codex', repair: 'claude', attack: 'codex' };
}

function nextItem(root) {
  return (fs.existsSync(root) ? fs.readdirSync(root).filter(n => /^\d{8}-\d{6}-fix-[a-f0-9]+$/.test(n)).length : 0) + 1;
}

// Approvals bind both the exported content and the role order. An edited
// request, a new base, or another item starting requires a fresh preview.
export async function fix({ repo, state, image, request, approve, disclose }, services = live) {
  if (!state || !repo || !image) throw new Error('Use --repo, --state outside the repo, and --image with a trusted local Node image.');
  const root = path.join(resolvedPath(state), 'fixes');
  if (resolvedPath(root) !== root) throw new Error('Use a private fixes directory without redirection.');
  const target = resolvedPath(repo);
  if (inside(target, resolvedPath(state)) || inside(resolvedPath(state), target)) throw new Error('Keep state separate from the target.');
  const git = repository(target);
  const snapshot = git.snapshot(request, image);
  const { base, files, tests } = snapshot;
  const { promises, edit: allowed, oldFailures = [], verifyOnly = [] } = request;
  const shown = Object.fromEntries(request.files.map(file => [file, files[file]]));
  const previous = disclose && priorReview(root, disclose, snapshot);
  const item = previous ? previous.item : nextItem(root);
  const roles = assignment(item);
  const approval = sha256(stable({ snapshot: snapshot.approval, root, target, item, roles, disclose, previous }));
  const plan = { base, target, root, item, roles, promises, files: request.files, verifyOnly, allowed, oldFailures, image, disclose, approval };
  if (!approve) return { status: 'preview', ...plan };
  if (approval !== approve) throw new Error('Approval differs from current request, roles or base. Preview again.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(state, 'runs', 'fixes'), { recursive: true });
  const release = acquire(state, 'fixes');
  try {
    if ((!previous && nextItem(root) !== item) || git.head() !== base) throw new Error('Preview is stale.');
    const id = newId(previous ? 'extra' : 'fix');
    if (previous) fs.writeFileSync(path.join(root, disclose, 'disclosed-to'), id, { flag: 'wx' });
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    const report = { ...plan, id, started: iso(), status: 'running', calls: [], attempts: [], objections: [], snapshot: snapshot.approval };
    const save = () => writeJson(path.join(dir, 'report.json'), report);
    const sessions = new Set();
    save();
    try {
      const verifier = await services.createVerifier({ image, dir });
      report.imageId = verifier.image;
      if (previous && previous.imageId !== verifier.image) throw new Error('Docker image changed since proof.');
      const identities = {};
      for (const lane of ['codex', 'claude']) identities[lane] = await services.preflight(lane);
      report.identities = identities;
      const ask = async (role, data) => {
        const lane = roles[role];
        const prompt = promptFor(role, { promises, files: shown, ...data });
        const step = report.calls.length + 1;
        const stepDir = path.join(dir, step + '-' + role);
        const call = { role, lane, step, started: iso(), promptHash: sha256(prompt) };
        report.calls.push(call);
        save();
        if (Buffer.byteLength(prompt) > 512 * 1024) throw new Error('Input too large. No truncation allowed.');
        let result;
        try {
          result = await services.participate({ lane, prompt, stepDir, identity: identities[lane], timeoutMs: 300000 });
        } catch (error) {
          const file = path.join(stepDir, 'participant.json');
          if (fs.existsSync(file)) {
            const { usage, durationMs, sent } = readJson(file);
            Object.assign(call, { usage, durationMs, sent, interrupted: true });
          }
          throw error;
        }
        Object.assign(call, { session: result.session, model: result.model, usage: result.usage, durationMs: result.durationMs });
        writeJson(path.join(stepDir, 'exchange.json'), { prompt, text: result.text });
        if (!result.valid || !result.session || sessions.has(result.session)) throw new Error('Invalid or reused session.');
        sessions.add(result.session);
        save();
        return answer(result.text, role);
      };
      const probes = previous?.probes ?? examples(await ask('prove', {}), promises, id);
      report.probes = probes;
      save();
      const checks = { verifier, files, tests, allowed, oldFailures, probes };
      const baseline = report.baseline = await prove(checks);
      save();
      if (!baseline.valid) throw new OwnerDecision('Proof did not establish the bug. ' + baseline.reasons.join('. '));
      const challenges = report.challenges = previous?.challenges ?? [];
      const counts = report.failures = previous?.failures ?? {};
      let feedback = previous?.attempts.at(-1)?.feedback;
      let last = previous?.attempts.at(-1)?.repair;
      const visible = probes.find(p => p.kind === 'visible');
      let returned = !!previous?.returned;
      const maxAttempts = previous ? 1 : 3;
      // The tests of each counterexample that ran on an earlier candidate.
      const ran = new Map();
      for (let turn = 1; turn <= maxAttempts; turn++) {
        const repair = await ask('repair', { edit: allowed, visible, previous: last, feedback,
          failedExamples: disclosure(probes, counts, promises) });
        const attempt = { repair, attacks: [] };
        report.attempts.push(attempt);
        save();
        last = repair;
        const { changes } = repair;
        const params = { ...checks, changes, baseline };
        const check = attempt.check = await verifyRepair(params);
        feedback = attempt.feedback = [];
        for (const p of check.probes) {
          if (p.after !== 'pass') counts[p.kind] = (counts[p.kind] ?? 0) + 1;
        }
        if (check.probes.some(p => p.after === 'invalid')) throw new OwnerDecision('The candidate prevented reliable verification.');
        // Old results and new examples run separately. Keep hidden output private.
        for (const reason of check.reasons) if (!/^(visible|neighbor|hidden|reserve) observed /.test(reason))
          feedback.push(verifyOnly.length ? 'The frozen suite changed its behavior.' : reason);
        // One return carries every weaker objection of this turn. The last attempt cannot go back.
        const spent = returned || turn === maxAttempts;
        const review = async (probe) => {
          const pair = await evaluateProbePair({ verifier, files, changes, probe, ran: ran.get(probe.path) });
          ran.set(probe.path, pair.ran);
          const action = verdict(pair, probe.basis, spent);
          attempt.attacks.push({ probe, pair, action });
          if (['required', 'unreliable', 'return-once'].includes(action)) {
            feedback.push({ action, probe });
            if (action === 'return-once') returned = report.returned = true;
          }
          if (['objection', 'separate', 'inconclusive'].includes(action)
            && !report.objections.some(o => o.probe.path === probe.path && o.action === action)) report.objections.push({ turn, probe, action });
        };
        for (const probe of challenges) await review(probe);
        save();
        if (!check.valid || feedback.length) continue;

        const attack = await ask('attack', { candidate: changes, advice: repair.note });
        attempt.review = attack.note;
        for (const [n, test] of attack.tests.entries()) {
          const probe = challenge(test, shown, promises, id + '-' + turn + '-' + n);
          challenges.push(probe);
          await review(probe);
        }
        save();
        if (feedback.length) continue;
        const adopted = attempt.attacks.filter(({ probe, pair }) => pair.after === 'pass' && binding(pair, probe.basis));
        const pack = [...probes, ...adopted.map(({ probe, pair }) => ({ ...probe, population: pair.population }))];
        const joint = attempt.package = await verifyPackage({ ...params, probes: pack });
        save();
        if (!joint.valid || joint.candidate !== sha256(stable({ ...files, ...changes, ...Object.fromEntries(pack.map(p => [p.path, p.source])) })))
          throw new OwnerDecision('The combined suite or candidate identity did not hold. ' + joint.reasons.join('. '));
        report.branch = git.branch(snapshot, dir, id, changes, pack);
        report.status = 'review';
        break;
      }
      if (!report.branch) {
        // Nothing failed on the last candidate. It lacks reliable evidence, so it isn't rejected as defective.
        if (report.attempts.at(-1).check.valid && feedback.every(f => f.action === 'unreliable'))
          throw new OwnerDecision('A required challenge gives no reliable result. The last repair is unproven, not shown to be defective.');
        report.status = 'set-aside';
        report.message = 'Repair budget reached. Review the evidence.';
      }
    } catch (error) {
      report.status = error instanceof OwnerDecision ? 'question' : 'stopped';
      report.message = error.message;
    } finally {
      report.ended = iso();
      save();
      fs.writeFileSync(path.join(dir, 'report.md'), reviewSummary(report), { flag: 'wx', mode: 0o600 });
    }
    return { status: report.status, id, dir, branch: report.branch, calls: report.calls.length,
      objections: report.objections.length, message: report.message };
  } finally {
    release();
  }
}

function priorReview(root, id, snapshot) {
  if (!/^\d{8}-\d{6}-fix-[a-f0-9]+$/.test(id)) throw new Error('Expected a fix ID.');
  if (fs.existsSync(path.join(root, id, 'disclosed-to'))) throw new Error('Disclosure has already been used.');
  const r = readJson(path.join(root, id, 'report.json'));
  if (r.id !== id || r.status !== 'set-aside' || r.snapshot !== snapshot.approval || r.failures.hidden !== 3)
    throw new Error('Disclosure requires three hidden failures on this exact input.');
  return r;
}
