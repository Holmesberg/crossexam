import os from 'node:os';
import path from 'node:path';
import { redact, redactLog } from '../redact.mjs';
import { findBin, ownArgs, parseJsonLoose, plainName, runProcess, scrubEnv, writeText } from '../util.mjs';

const WRITE_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'];

export function claudeArgs({ schema, sandbox, addDirs = [], config = {} }) {
  if (sandbox !== 'read-only') throw new Error('The claude lane runs read-only steps only in this version.');
  // Only the owner's own settings load: a target repository's settings can hold hooks, which run commands.
  const args = [...ownArgs(config), '-p', '--output-format', 'json', '--strict-mcp-config', '--setting-sources', 'user'];
  // Without a blanket allowance Claude reads only the working folder and the folders added to it, and is refused elsewhere.
  if (config.allowedTools) args.push('--allowedTools', ...config.allowedTools);
  args.push('--disallowedTools', ...WRITE_TOOLS);
  if (config.model) args.push('--model', plainName('lanes.claude.model', config.model));
  if (config.effort) args.push('--effort', plainName('lanes.claude.effort', config.effort));
  for (const directory of addDirs) args.push('--add-dir', directory);
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  return args;
}

export function parseClaude(stdout, schema) {
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, error: 'no JSON result on stdout' };
  }
  const usage = parsed.usage?.input_tokens != null && parsed.usage?.output_tokens != null
    ? {
        input: (parsed.usage.input_tokens ?? 0) + (parsed.usage.cache_creation_input_tokens ?? 0) + (parsed.usage.cache_read_input_tokens ?? 0),
        cachedInput: parsed.usage.cache_read_input_tokens ?? 0,
        output: parsed.usage.output_tokens ?? 0,
      }
    : undefined;
  const session = parsed.session_id;
  if (parsed.is_error || parsed.subtype !== 'success') {
    // Only the failed terminal result can attest to an HTTP rejection.
    // A quoted error inside a successful model answer is ordinary text.
    const status = parsed.api_error_status;
    const http = Number.isInteger(status) && status >= 400 && status < 600;
    const error = `claude ended with ${parsed.subtype}${http ? ` (HTTP ${status})` : ''}: ${String(parsed.result ?? '').slice(0, 400)}`;
    return { ok: false, error, usage, session, ...(http && { limited: status === 429 }) };
  }
  if (!schema) return { ok: true, text: String(parsed.result ?? ''), usage, session, turns: parsed.num_turns };
  const json = parsed.structured_output ?? parseJsonLoose(parsed.result);
  if (json === undefined) return { ok: false, error: 'no structured output', usage, session };
  return { ok: true, text: JSON.stringify(json, null, 2), json, usage, session, turns: parsed.num_turns };
}

export function claudeLane() {
  const bin = (config) => config.bin ?? findBin('claude');
  return {
    async available(config = {}) {
      const executable = bin(config);
      if (!executable) return { ok: false, detail: 'claude was not found; set lanes.claude.bin or CROSSEXAM_CLAUDE_BIN' };
      const result = await runProcess({ bin: executable, args: [...ownArgs(config), 'auth', 'status'], cwd: os.homedir(), env: scrubEnv(process.env, config.passEnv), timeoutMs: 30000 });
      if (result.code !== 0 || result.timedOut || result.truncated) return { ok: false, detail: 'Claude sign-in check failed' };
      const status = parseJsonLoose(result.stdout);
      const plan = status?.authMethod === 'claude.ai' && (status.apiProvider ?? 'firstParty') === 'firstParty';
      if (status?.loggedIn && (plan || config.anySignIn === true)) return { ok: true, detail: `signed in (${status.authMethod})` };
      if (status?.loggedIn) return { ok: false, detail: `signed in with ${status.authMethod ?? 'an unknown method'}, not a Claude plan, so its use may be billed; run \`claude auth login --claudeai\`, or set lanes.claude.anySignIn` };
      if (status) return { ok: false, detail: 'not signed in; run `claude auth login --claudeai`' };
      return { ok: false, detail: `\`claude auth status\` failed with exit ${result.code}` };
    },
    async run({ prompt, schema, sandbox, cwd, addDirs, config, stepDir, timeoutMs }) {
      const args = claudeArgs({ schema, sandbox, addDirs, config });
      const result = await runProcess({ bin: bin(config), args, cwd, env: scrubEnv(process.env, config.passEnv), input: prompt, timeoutMs, note: path.join(stepDir, 'agent.json') });
      writeText(path.join(stepDir, 'stdout.txt'), redactLog(result.stdout));
      writeText(path.join(stepDir, 'stderr.txt'), redact(result.stderr));
      const meta = { exitCode: result.code, timedOut: result.timedOut, durationMs: result.durationMs };
      const parsed = parseClaude(result.stdout, schema);
      if (result.timedOut) return { ok: false, error: `timed out after ${Math.round(timeoutMs / 60000)} minutes`, usage: parsed.usage, session: parsed.session, meta };
      if (parsed.ok && result.code !== 0) return { ok: false, error: `exit ${result.code}`, usage: parsed.usage, session: parsed.session, meta };
      if (!parsed.ok && result.code !== 0 && parsed.error === 'no JSON result on stdout') {
        parsed.error = `exit ${result.code}: ${(result.error ?? result.stderr).slice(0, 400)}`;
      }
      return { ...parsed, meta: { ...meta, turns: parsed.turns } };
    },
  };
}
