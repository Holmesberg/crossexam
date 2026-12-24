// Local only, with a running Docker and node:22-alpine. Plays whole repairs through the real
// controller, Docker and Git. Only the model answers are scripted. Without names it plays all.
// Usage: node test/fix-cases/play.mjs [case ...]    CROSSEXAM_ROOT judges another checkout.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(process.env.CROSSEXAM_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
const { fix } = await load('src/fix/run.mjs');
const { createVerifier } = await load('src/fix/verify.mjs');
const { sha256, stable } = await load('src/util.mjs');
const { scenarios } = await import('./cases.mjs');

const image = process.env.CROSSEXAM_FIX_IMAGE || 'node:22-alpine';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-crash-'));
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(scenarios);
const failed = [];

// Identical container runs are shared between scenarios of one call, unless the
// scenario asks for the plain verifier. The tests here are deterministic.
const memo = new Map();
const shared = async (options) => {
  const verifier = await createVerifier({ ...options, timeoutMs: 30000 });
  return { image: verifier.image, run: (input) => {
    const key = sha256(stable({ ...input, image: verifier.image }));
    if (!memo.has(key)) memo.set(key, verifier.run(input));
    return memo.get(key);
  } };
};

for (const name of names) {
  const s = scenarios[name];
  if (!s) throw new Error('Unknown scenario ' + name);
  const home = path.join(dir, name);
  const repo = path.join(home, 'target');
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Demo');
  git('config', 'user.email', 'demo@example.invalid');
  git('config', 'core.autocrlf', 'false');
  for (const [file, text] of Object.entries(s.files)) fs.writeFileSync(path.join(repo, file), text);
  git('add', '.');
  git('commit', '-qm', 'Example');

  const answers = structuredClone(s.answers);
  const asked = [];
  let session = 0;
  const services = {
    createVerifier: s.plain ? createVerifier : shared,
    preflight: async (lane) => ({ lane }),
    participate: async ({ prompt }) => {
      const role = Object.keys(answers[0] ?? {})[0];
      asked.push({ role, payload: JSON.parse(prompt.split('\n\n').at(-1)) });
      if (!answers.length) throw new Error('One more model call than planned');
      return { text: JSON.stringify(answers.shift()[role]), session: name + '-' + ++session, valid: true };
    },
  };
  const input = { repo, state: path.join(home, 'state'), request: s.request, image };
  const started = Date.now();
  const { approval } = await fix(input, services);
  const r = await fix({ ...input, approve: approval }, services);
  const report = JSON.parse(fs.readFileSync(path.join(r.dir, 'report.json')));
  const got = {
    status: r.status,
    branch: !!r.branch,
    calls: r.calls,
    attacks: report.attempts.flatMap((a) => a.attacks.map(({ pair, action }) => pair.before + '>' + pair.after + ' ' + action)),
    actions: report.attempts.flatMap((a) => a.attacks.map((x) => x.action)),
    probes: report.attempts.map((a) => a.check ? a.check.probes.map((p) => p.after).join(' ') : 'none'),
  };
  console.log('\n' + name.padEnd(28) + ' ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
  console.log('  ' + s.about);
  console.log('  status ' + got.status + ' · branch ' + (got.branch ? 'YES' : 'no') + ' · model calls ' + got.calls);
  console.log('  four proof tests on each repair: ' + got.probes.join(' | '));
  console.log('  attack: ' + (got.attacks.join(' | ') || 'none'));
  if (r.message) console.log('  message: ' + r.message.replace(/See .*$/s, 'See (receipt)'));
  if (s.want) {
    const wrong = Object.entries(s.want).filter(([k, v]) => JSON.stringify(got[k]) !== JSON.stringify(v));
    if (wrong.length) { failed.push(name); console.log('  NOT AS WANTED: ' + wrong.map(([k, v]) => k + ' should be ' + JSON.stringify(v)).join(', ')); }
    else console.log('  as wanted');
  }
}
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
console.log('\n' + (names.length - failed.length) + ' of ' + names.length + ' as wanted' + (failed.length ? '. Not: ' + failed.join(', ') : ''));
process.exitCode = failed.length ? 1 : 0;
