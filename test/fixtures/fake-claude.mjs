import fs from 'node:fs';
import { huntAnswer } from './hunt-answers.mjs';

const args = process.argv.slice(2);
if (!args.length) process.exit(0); // node --test loads every file under test/
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, `claude ${args[0]}\n`);
if (args[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: process.env.FAKE_CLAUDE_SIGNED_OUT ? false : true, authMethod: process.env.FAKE_AUTH ?? 'claude.ai' }));
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
if (process.env.FAKE_LIMIT_CLAUDE) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: process.env.FAKE_LIMIT_CLAUDE, session_id: 's-limit', usage: { input_tokens: 5, output_tokens: 1 } }));
  process.exit(1);
}
if (process.env.FAKE_FAIL) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'stopped', session_id: 's-fail' }));
  process.exit(1);
}
const schema = args.includes('--json-schema');
const usage = { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 20 };
const required = schema ? JSON.parse(args[args.indexOf('--json-schema') + 1]).required : [];
const hunt = schema ? huntAnswer(required, prompt) : undefined;
const seen = { prompt: prompt.length, billedKey: Boolean(process.env.ANTHROPIC_API_KEY), args, env: Object.keys(process.env) };
console.log(
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: schema ? '' : `draft ${JSON.stringify(seen)}`,
    structured_output: schema ? hunt ?? (required.includes('complete') ? { complete: true, losses: [] } : { verdict: 'sound', findings: [] }) : undefined,
    session_id: 's-1',
    num_turns: 3,
    usage,
  }),
);
