// Crash and races, with real processes: kill a run mid-step, fire commands at one run together, stale locks, damaged run files. Run: node stress/crash.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)); const root = path.resolve(here, '..');
const cliPath = path.join(root, 'bin/crossexam.mjs'); const flags = [];
const flag = (id, text) => { flags.push(id); console.log(`FLAG ${id}: ${text}`); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function setup(slowMs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-stress-d-')); const marker = path.join(dir, 'marker.txt'); fs.writeFileSync(marker, '');
  fs.writeFileSync(path.join(dir, 'brief.md'), 'Brief.');
  const lane = (name) => slowMs ? { bin: process.execPath, binArgs: [path.join(here, 'slow-fake.mjs'), marker, String(slowMs), path.join(root, 'test/fixtures', name)] } : { bin: process.execPath, binArgs: [path.join(root, 'test/fixtures', name)] };
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ lanes: { claude: lane('fake-claude.mjs'), codex: lane('fake-codex.mjs') } }));
  const args = (list) => [cliPath, ...list, '--profile', 'p.json'];
  const cli = (...list) => { const r = spawnSync(process.execPath, args(list), { cwd: dir, encoding: 'utf8' }); return { code: r.status, out: r.stdout + r.stderr }; };
  const start = (...list) => new Promise((resolve) => { const child = spawn(process.execPath, args(list), { cwd: dir }); let out = ''; child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d)); child.on('close', (code) => resolve({ code, out })); });
  const marks = () => fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean);
  const runFile = (id) => path.join(dir, '.crossexam', 'runs', id, 'run.json');
  return { dir, cli, start, marks, runFile, args };
}
const idOf = (text) => text.match(/run (\S+?)[.:]/)?.[1];
const stack = (text) => /\n\s+at .+:\d+:\d+/.test(text);

// D1: kill the parent while two agents run. Do the agents die with it? Does resume start them again?
{
  const w = setup(2500);
  const child = spawn(process.execPath, w.args(['run', 'plan', '--brief', 'brief.md']), { cwd: w.dir, stdio: 'ignore' });
  while (w.marks().filter((line) => line.startsWith('start')).length < 2) await sleep(50);
  const id = fs.readdirSync(path.join(w.dir, '.crossexam', 'runs'))[0];
  const before = w.marks().filter((line) => line.startsWith('start')).map((line) => line.split(' ')[1]);
  child.kill('SIGKILL'); await sleep(150);
  const locked = fs.existsSync(path.join(w.dir, '.crossexam', 'runs', id, 'active.json'));
  const status = w.cli('status', id).out.match(/State \*\*(\w+)/)?.[1];
  const resumed = w.start('resume', id);
  const result = await resumed;
  const ended = w.marks().filter((line) => line.startsWith('end')).map((line) => line.split(' ')[1]);
  const orphans = before.filter((pid) => ended.includes(pid)).length;
  const starts = w.marks().filter((line) => line.startsWith('start')).length;
  const final = JSON.parse(fs.readFileSync(w.runFile(id), 'utf8'));
  console.log(`D1 parent killed with ${before.length} agents running: lock file left=${locked}, status shows "${status}", ${orphans} of them kept running to the end (orphans), resume ended ${result.code} (${final.state}); agent processes in all ${starts} for ${Object.keys(final.steps).length} steps, counted ${final.usage.agentsStarted}`);
  if (result.code !== 3) flag('D1-resume', `resume after a kill ended ${result.code}: ${result.out.slice(0, 200)}`);
  const stoppedByResume = fs.readFileSync(path.join(w.dir, '.crossexam', 'runs', id, 'events.ndjson'), 'utf8').split('\n').filter((line) => line.includes('left-agent-stopped')).length;
  console.log(`   agents alive after the kill and stopped by resume: ${stoppedByResume}; survivors that ran to the end: ${orphans}`);
  if (orphans) flag('D1-orphans', 'agents of a killed run kept running beside the resumed ones');
  if (status === 'running') console.log('   note: status still says "running" for a run whose process is dead');
}
// D3: twelve commands at once on a run that waits for approval.
{
  const w = setup(0); const id = idOf(w.cli('run', 'plan', '--brief', 'brief.md').out);
  let unreadable = 0; const watch = setInterval(() => { try { JSON.parse(fs.readFileSync(w.runFile(id), 'utf8')); } catch { unreadable += 1; } }, 2);
  const results = await Promise.all([...Array(4)].flatMap((_, i) => [w.start('resume', id), w.start('approve', id, '--note', `yes ${i}`), w.start('status', id)]));
  clearInterval(watch);
  const approved = results.filter((r) => /Approved gate/.test(r.out)).length; const traces = results.filter((r) => stack(r.out)).length;
  const odd = results.filter((r) => ![0, 1, 3].includes(r.code)).length;
  const after = JSON.parse(fs.readFileSync(w.runFile(id), 'utf8'));
  const end = w.cli('resume', id); const end2 = /awaiting/.test(end.out) ? (w.cli('approve', id, '--note', 'final'), w.cli('resume', id)) : end;
  console.log(`D3 12 commands at once: ${approved} approvals recorded, ${traces} stack traces, ${odd} odd exit codes, run.json unreadable ${unreadable} times, gate ${after.gates.plan.status}; then finished: ${/: done\./.test(end2.out) || /already done/.test(end2.out)}`);
  if (traces || odd || unreadable) flag('D3', 'racing commands misbehaved'); if (!/: done\.|already done/.test(end2.out)) flag('D3-end', end2.out.slice(0, 200));
  // D3b: six different answers for one host step at once.
  const h = setup(0); const hid = idOf(h.cli('run', 'plan', '--brief', 'brief.md', '--lane', 'claude=host').out);
  for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(h.dir, `a${i}.md`), `answer ${i}`);
  const subs = await Promise.all([...Array(6)].map((_, i) => h.start('submit', hid, 'draft-claude', `a${i}.md`)));
  const text = fs.readFileSync(path.join(h.dir, '.crossexam', 'runs', hid, 'steps', 'draft-claude', 'output.md'), 'utf8');
  console.log(`D3b 6 answers at once for one step: exits ${subs.map((r) => r.code).join('')}, kept "${text}", step ${JSON.parse(fs.readFileSync(h.runFile(hid), 'utf8')).steps['draft-claude'].status}`);
  if (!/^answer \d$/.test(text) || subs.some((r) => stack(r.out))) flag('D3b', 'concurrent submits left a mixed or missing answer');
}
// D4-D6: stale takeover file, lock held by a live stranger, damaged run.json.
{
  const w = setup(0); const id = idOf(w.cli('run', 'plan', '--brief', 'brief.md').out); const folder = path.dirname(w.runFile(id));
  fs.writeFileSync(path.join(folder, 'active.json'), JSON.stringify({ pid: 999999 })); fs.writeFileSync(path.join(folder, 'active.json.takeover'), JSON.stringify({ pid: 999998 }));
  const stuck = w.cli('resume', id); fs.rmSync(path.join(folder, 'active.json.takeover'));
  const freed = w.cli('resume', id);
  console.log(`D4 dead lock + dead takeover file: exit ${stuck.code}, says how to clear it=${/delete .*takeover/.test(stuck.out)}; after deleting it resume exits ${freed.code}`);
  if (stuck.code !== 1 || !/takeover/.test(stuck.out) || freed.code !== 3) flag('D4', stuck.out.slice(0, 200));
  fs.writeFileSync(path.join(folder, 'active.json'), JSON.stringify({ pid: process.pid }));
  const held = w.cli('resume', id);
  console.log(`D5 lock held by a live unrelated process: exit ${held.code}: ${held.out.trim().split('\n')[0].slice(0, 160)}`);
  if (!/delete|remove/i.test(held.out)) console.log('   note: the message does not say how to clear a lock whose process id was reused');
  fs.rmSync(path.join(folder, 'active.json'));
  const good = fs.readFileSync(w.runFile(id), 'utf8'); const outs = [];
  for (const [label, text] of [['cut in half', good.slice(0, good.length / 2)], ['empty', ''], ['not a run', '{"id": 5}'], ['null', 'null']]) {
    fs.writeFileSync(w.runFile(id), text);
    for (const command of ['status', 'resume', 'pending', 'approve']) { const r = w.cli(command, id, ...(command === 'approve' ? ['--note', 'x'] : [])); if (r.code === 0 || stack(r.out) || r.code === null) outs.push(`${command} on ${label}: exit ${r.code}${stack(r.out) ? ' with stack' : ''} ${r.out.trim().split('\n')[0].slice(0, 80)}`); }
  }
  console.log(`D6 damaged run.json (4 kinds x 4 commands): ${outs.length} handled badly`); for (const line of outs.slice(0, 8)) console.log('   ' + line);
  if (outs.length) flag('D6', 'a damaged run file is not reported cleanly');
}
console.log(`\ncrash: ${flags.length ? 'FLAGS ' + flags.join(', ') : 'no flags'}`);
process.exit(flags.length ? 1 : 0);
