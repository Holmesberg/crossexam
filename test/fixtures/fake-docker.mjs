import fs from 'node:fs';
import path from 'node:path';

if (process.argv.length < 3) process.exit(0); // node --test loads every file under test/
const [control, hostFlag, socket, ...args] = process.argv.slice(2);
const mode = fs.readFileSync(path.join(control, 'mode'), 'utf8');
fs.appendFileSync(path.join(control, 'docker.ndjson'), `${JSON.stringify(args.map((arg) =>
  arg.includes('PASSWORD=') || arg.includes('DATABASE_URL=') ? arg.split('=')[0] : arg))}\n`);
if (hostFlag !== '--host' || !/^(?:npipe:|unix:)/.test(socket)) process.exit(10);

if (args[0] === 'image') {
  console.log(`sha256:${(args.at(-1) === 'postgres:17' ? 'b' : mode === 'new-image' ? 'c' : 'a').repeat(64)}`);
} else if (args[0] === 'network' && args[1] === 'create' && mode === 'setup-error') {
  process.exit(2);
} else if (args[0] === 'run' && args.includes('--entrypoint')) {
  console.log('email person@example.org password=sample-pass api_key=test-key token=synthetic-token');
  if (mode === 'interrupted') process.kill(process.pid, 'SIGTERM');
  if (mode === 'browser-error') process.exit(3);
  console.log(`ℹ pass ${mode === 'no-tests' ? 0 : 1}\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0`);
  if (mode !== 'missing-witness') {
    const target = args.find((arg) => arg.endsWith(',target=/witness')).slice('type=bind,source='.length, -',target=/witness'.length);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XW1sAAAAASUVORK5CYII=';
    fs.writeFileSync(path.join(target, 'consent.png'), Buffer.from(png, 'base64'));
  }
}
