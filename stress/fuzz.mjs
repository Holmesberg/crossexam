// Fuzz: redaction speed and robustness, the answer-format checker, and bad command lines. Run: node stress/fuzz.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { redact, redactLog } from '../src/redact.mjs';
import { parseJsonLoose, schemaErrors } from '../src/util.mjs';
import { CRITIQUE_SCHEMA, LOSS_SCHEMA } from '../src/workflows/plan.mjs';
import { FINDINGS_SCHEMA, VERDICT_SCHEMA } from '../src/workflows/hunt.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flags = [];
const flag = (id, text) => { flags.push(id); console.log(`FLAG ${id}: ${text}`); };
let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32; const pick = (list) => list[Math.floor(rnd() * list.length)];

// Speed: time must grow about linearly with size.
const shapes = {
  word: (n) => 'a'.repeat(n), base64: (n) => 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(Math.ceil(n / 35)).slice(0, n),
  dotted: (n) => 'a.b-'.repeat(n / 4), keyish: (n) => 'token'.repeat(n / 5), emailish: (n) => 'a+b.'.repeat(n / 4), scheme: (n) => 'ab+'.repeat(n / 3),
  spaced: (n) => 'word '.repeat(n / 5), quoted: (n) => 'key="' + '\\"'.repeat(n / 2), event: (n) => JSON.stringify({ type: 'item.completed', item: { aggregated_output: 'x'.repeat(n) } }),
};
for (const [name, make] of Object.entries(shapes)) {
  const times = [];
  for (const n of [4000, 8000, 16000, 32000, 256000, 1024000]) {
    const text = make(n); const t = performance.now(); redactLog(text); const ms = performance.now() - t; times.push(ms);
    if (ms > 1500) break;
  }
  const sizes = [4000, 8000, 16000, 32000, 256000, 1024000];
  const growth = times.length > 1 ? (times.at(-1) / Math.max(times.at(-2), 0.05)) / (sizes[times.length - 1] / sizes[times.length - 2]) * 2 : 0;
  const last = [4000, 8000, 16000, 32000, 256000, 1024000][times.length - 1]; const perMb = times.at(-1) * (1e6 / last) * (growth > 3 && times.at(-1) > 50 ? 1e6 / last : 1);
  console.log(`A1 ${name}: ${times.map((ms) => ms.toFixed(1)).join(' / ')} ms, x${growth.toFixed(1)} per doubling (2.0 is linear), ~${(perMb / 1000).toFixed(1)} s per MB`);
  if ((growth > 3 && times.at(-1) > 50) || perMb > 5000) flag(`A1-${name}`, 'redaction time grows faster than the input');
}
// Robustness: never throws, returns a string, removes planted secrets.
let thrown = 0, leaked = 0;
const alphabet = ['{', '}', '"', '\\', '\n', ':', ',', '[', ']', ' ', 'password', 'token=', 'sk-', 'a', '@', '.', '://', 'Bearer ', ' ', '\0'];
for (let i = 0; i < 3000; i += 1) {
  const text = Array.from({ length: 1 + Math.floor(rnd() * 60) }, () => pick(alphabet)).join('');
  try { if (typeof redactLog(text) !== 'string') thrown += 1; } catch { thrown += 1; }
}
const deep = '['.repeat(20000) + ']'.repeat(20000);
try { redactLog(deep); redactLog(JSON.stringify({ a: 'x'.repeat(100) }) + '\n' + deep); } catch (error) { thrown += 1; console.log('deep:', error.message); }
for (const secret of ['hunter2xyz']) for (const text of [
  JSON.stringify({ password: secret }), JSON.stringify({ a: { api_key: [secret] } }), JSON.stringify({ text: `export DB_PASSWORD=${secret}` }),
  JSON.stringify({ text: `{"apiKey": "${secret}"}` }), `Authorization: Bearer ${secret}`, `postgres://user:${secret}@host/db`, JSON.stringify({ cmd: `curl -H "X-Api-Key: ${secret}"` }),
  JSON.stringify({ text: JSON.stringify({ text: JSON.stringify({ secret }) }) }), `PGPASSWORD=${secret} psql`, JSON.stringify({ env: { DATABASE_URL: `mysql://u:${secret}@h/d` } }),
]) if (redactLog(text).includes(secret)) { leaked += 1; console.log('  leak:', text.slice(0, 90)); }
console.log(`A2 redactLog: ${thrown} threw or returned a non-string, ${leaked} planted secrets survived`);
if (thrown) flag('A2-throw', 'redactLog threw'); if (leaked) flag('A2-leak', 'a planted secret survived');
// Answer formats: never throws; accepts what it should.
const values = () => pick([null, 1, 'x', true, [], {}, [1], { a: 1 }, { findings: [] }, { verdict: 'sound', findings: [{}] }, { __proto__: 1 }, JSON.parse('{"__proto__":{"x":1},"constructor":1}'), { complete: 'yes', losses: {} }, [[[]]]]);
let schemaThrew = 0;
for (const schema of [CRITIQUE_SCHEMA, LOSS_SCHEMA, FINDINGS_SCHEMA, VERDICT_SCHEMA]) for (let i = 0; i < 500; i += 1) {
  const value = rnd() < 0.5 ? values() : Object.fromEntries(Object.keys(schema.properties).map((key) => [key, values()]));
  try { if (!Array.isArray(schemaErrors(schema, value))) schemaThrew += 1; parseJsonLoose(JSON.stringify(value) + pick(['', '}', '```', '{'])); } catch { schemaThrew += 1; }
}
const good = [[CRITIQUE_SCHEMA, { verdict: 'sound', findings: [{ severity: 'minor', kind: 'risk', claim: 'c', evidence: 'e', fix: 'f' }] }], [LOSS_SCHEMA, { complete: true, losses: [] }],
  [VERDICT_SCHEMA, { verdict: 'confirmed', reason: 'r', evidence: 'e' }], [FINDINGS_SCHEMA, { findings: [{ title: 't', claim: 'c', file: 'f', lines: '1', mechanism: 'm', severity: 'minor', witness: { kind: 'failing-test', content: 'x' } }] }]];
const wrongful = good.filter(([schema, value]) => schemaErrors(schema, value).length).length;
console.log(`A3 schemaErrors: ${schemaThrew} threw, ${wrongful} valid answers refused`);
if (schemaThrew || wrongful) flag('A3', 'schema checker misbehaved');
// Command line: bad input must exit non-zero with one plain message, no stack trace, nothing written outside the state folder.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stress-a-'));
fs.writeFileSync(path.join(dir, 'brief.md'), 'Brief.');
const fake = (name) => ({ bin: process.execPath, binArgs: [path.join(root, 'test/fixtures', name)] });
fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ lanes: { claude: fake('fake-claude.mjs'), codex: fake('fake-codex.mjs') } }));
const cli = (...args) => { const r = spawnSync(process.execPath, [path.join(root, 'bin/crossexam.mjs'), ...args], { cwd: dir, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
const started = cli('run', 'plan', '--brief', 'brief.md', '--profile', 'p.json', '--lane', 'claude=host', '--lane', 'codex=host');
const id = started.out.match(/run (\S+?)[.:]/)?.[1];
const cases = [['status', 'nosuch'], ['pending', 'nosuch'], ['resume', 'nosuch'], ['approve', 'nosuch', '--note', 'x'], ['submit', 'nosuch', 's', 'brief.md'], ['status', '..'],
  ['run', 'plan'], ['run', 'plan', '--brief', 'missing.md', '--profile', 'p.json'], ['run', 'nosuch'], ['run', 'plan', '--brief', 'brief.md', '--lane', 'claude'], ['run', 'plan', '--brief', 'brief.md', '--lane', '=host'],
  ['run', 'plan', '--brief', 'brief.md', '--lane', 'claude=bogus'], ['run', 'hunt', '--target', 'missing-folder', '--profile', 'p.json'], ['run', 'plan', '--brief', 'brief.md', '--synthesizer', 'x'],
  ['submit', id, 'draft-claude', 'brief.md', '--minutes', '-1'], ['submit', id, '../../x', 'brief.md'], ['submit', id, 'draft-claude', 'missing.md'], ['submit', id, 'draft-claude', '.'], ['run', 'plan', '--frobnicate'],
  ['coverage', 'brief.md'], ['run', 'plan', '--brief', 'brief.md', '--profile', 'brief.md'], ['run', 'plan', '--brief', '.', '--profile', 'p.json'], ['approve', id, '--note', 'x'], ['resume', id, '--profile', 'missing.json'],
  ['run', 'verify', '--repo', '.', '--candidate', 'x', '--journey', 'j', '--profile', 'p.json'], ['run', 'hunt', '--slices', 'brief.md', '--profile', 'p.json'], ['run', 'hunt', '--control', 'brief.md', '--profile', 'p.json']];
let ugly = 0;
for (const args of cases) {
  const { code, out } = cli(...args);
  const stack = /\n\s+at .+\(.+:\d+:\d+\)|\n\s+at (?:file|node):/.test(out);
  if (code === 0 || stack || code === null) { ugly += 1; console.log(`  A4 ${JSON.stringify(args).slice(0, 110)} -> exit ${code}${stack ? ', stack trace' : ''}: ${out.trim().split('\n')[0].slice(0, 120)}`); }
}
const strays = fs.readdirSync(dir).filter((name) => !['brief.md', 'p.json', '.crossexam'].includes(name));
console.log(`A4 CLI: ${cases.length} bad invocations, ${ugly} ended with exit 0 or a stack trace; stray files: ${strays.join(', ') || 'none'}`);
if (ugly) flag('A4', 'bad input not handled cleanly');
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nfuzz: ${flags.length ? 'FLAGS ' + flags.join(', ') : 'no flags'}`);
process.exitCode = flags.length ? 1 : 0;
