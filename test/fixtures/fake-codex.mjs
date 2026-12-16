import fs from 'node:fs';
import { huntAnswer } from './hunt-answers.mjs';

const args = process.argv.slice(2);
if (!args.length) process.exit(0); // node --test loads every file under test/
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, `codex ${args[0]}\n`);
if (args[0] === 'login') {
  if (process.env.FAKE_CODEX_SIGNED_OUT) {
    console.error('Not logged in');
    process.exit(1);
  }
  console.log(`Logged in using ${process.env.FAKE_AUTH ?? 'ChatGPT'}`);
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const out = args[args.indexOf('-o') + 1];
const schema = args.includes('--output-schema');
const emit = (event) => console.log(JSON.stringify(event));
emit({ type: 'thread.started', thread_id: 't-1' });
emit({ type: 'turn.started' });
if (process.env.FAKE_LIMIT_CODEX) {
  emit({ type: 'turn.failed', error: { message: process.env.FAKE_LIMIT_CODEX } });
  process.exit(1);
}
if (process.env.FAKE_FAIL) {
  emit({ type: 'turn.failed', error: { message: 'usage limit reached' } });
  process.exit(1);
}
const seen = { prompt: prompt.length, billedKey: Boolean(process.env.OPENAI_API_KEY), args };
const required = schema ? JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')).required : [];
const answer = huntAnswer(required, prompt) ?? (required.includes('complete') ? { complete: true, losses: [] } : { verdict: 'sound', findings: [] });
const final = schema ? JSON.stringify(answer) : `draft ${JSON.stringify(seen)}`;
emit({ type: 'item.completed', item: { id: 'i-1', type: 'agent_message', text: final } });
emit({ type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 80, output_tokens: 30 } });
fs.writeFileSync(out, final);
if (args.includes('--fake-nonzero')) process.exitCode = 7;
