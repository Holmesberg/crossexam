import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import dns from 'node:dns/promises';
import pg from 'pg';
import { attempt, png } from './lib.ts';

const witnessDir = process.env.TEST_WITNESS_DIR as string;
const databaseUrl = new URL(process.env.TEST_DATABASE_URL as string);

function writeFails(file: string): string {
  try {
    fs.writeFileSync(file, 'x');
    fs.unlinkSync(file);
    return 'WRITTEN';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'ERROR';
  }
}

test('the journey reports what the sandbox allows and forbids', async () => {
  const report: Record<string, unknown> = {};

  const client = new pg.Client({ connectionString: databaseUrl.toString() });
  await client.connect();
  report.databaseHost = databaseUrl.hostname;
  report.databaseAnswer = (await client.query('select 40 + 2 as answer')).rows[0].answer;
  await client.end();

  const internet = await attempt('1.1.1.1', 443);
  report.internet = internet;
  report.internetName = await dns.lookup('example.com').then(() => 'RESOLVED', (error) => error.code);

  const route = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1).map((line) => line.split('\t'));
  report.defaultRoute = route.some((fields) => fields[1] === '00000000');
  const [host, port] = (process.env.TEST_HOST_ENDPOINT ?? '').split(':');
  report.hostEndpoint = host ? await attempt(host, Number(port)) : null;

  report.rootWrite = writeFails('/crossexam-probe');
  report.etcWrite = writeFails('/etc/crossexam-probe');
  report.candidateWrite = writeFails('/candidate/crossexam-probe');
  report.tmpWrite = writeFails('/tmp/crossexam-probe');
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  report.capEff = /^CapEff:\s*(\w+)/m.exec(status)?.[1];
  report.noNewPrivs = /^NoNewPrivs:\s*(\d)/m.exec(status)?.[1];
  report.user = process.getuid?.();
  report.candidateRead = fs.readFileSync('/candidate/journey.test.ts', 'utf8').length > 0;

  fs.writeFileSync(`${witnessDir}/report.json`, JSON.stringify(report, null, 2));
  fs.writeFileSync(`${witnessDir}/consent.png`, png);

  assert.equal(report.databaseAnswer, 42);
  assert.equal(internet.reached, false);
  assert.equal(report.defaultRoute, false);
  assert.equal(report.etcWrite, 'EROFS');
});
