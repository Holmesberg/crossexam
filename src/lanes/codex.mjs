import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, redactLog } from '../redact.mjs';
import { findBin, ownArgs, plainName, parseJsonLoose, runProcess, scrubEnv, writeJson, writeText } from '../util.mjs';

const SANDBOXES = new Set(['read-only', 'workspace-write']);

export function codexArgs({ schemaFile, sandbox, cwd, addDirs = [], config = {}, lastMessageFile }) {
  if (!SANDBOXES.has(sandbox)) throw new Error(`The codex lane refuses sandbox "${sandbox}".`);
  const args = [...ownArgs(config), 'exec', '--json', '--color', 'never', '-s', sandbox, '-C', cwd, '-o', lastMessageFile];
  if (config.model) args.push('-m', plainName('lanes.codex.model', config.model));
  if (config.effort) args.push('-c', `model_reasoning_effort="${plainName('lanes.codex.effort', config.effort)}"`);
  if (sandbox === 'workspace-write') for (const directory of addDirs) args.push('--add-dir', directory);
  if (schemaFile) args.push('--output-schema', schemaFile);
  args.push('-');
  return args;
}

export function parseCodex(stdout, lastMessage, schema) {
  const events = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const session = events.find((event) => event.type === 'thread.started')?.thread_id;
  const turns = events.filter((event) => event.type === 'turn.completed');
  const usage = turns.length && turns.every(event => event.usage?.input_tokens != null && event.usage?.output_tokens != null)
    ? turns.reduce(
      (sum, event) => ({
        input: sum.input + (event.usage.input_tokens ?? 0),
        cachedInput: sum.cachedInput + (event.usage.cached_input_tokens ?? 0),
        output: sum.output + (event.usage.output_tokens ?? 0),
      }),
      { input: 0, cachedInput: 0, output: 0 },
    ) : undefined;
  const failure = events.find((event) => event.type === 'turn.failed' || event.type === 'error');
  const text =
    lastMessage ||
    [...events].reverse().find((event) => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item?.text ||
    '';
  if (failure) {
    const reason = failure.error?.message ?? failure.message ?? JSON.stringify(failure).slice(0, 300);
    return { ok: false, error: `codex reported ${failure.type}: ${reason}`, usage, session };
  }
  if (!text) return { ok: false, error: 'codex produced no final message', usage, session };
  if (!schema) return { ok: true, text, usage, session };
  const json = parseJsonLoose(text);
  if (json === undefined) return { ok: false, error: 'the final message is not JSON', usage, session };
  return { ok: true, text: JSON.stringify(json, null, 2), json, usage, session };
}

export function codexLane() {
  const bin = (config) => config.bin ?? findBin('codex');
  return {
    logsCommands: true,
    async available(config = {}) {
      const executable = bin(config);
      if (!executable) return { ok: false, detail: 'codex was not found; set lanes.codex.bin or CROSSEXAM_CODEX_BIN' };
      const result = await runProcess({ bin: executable, args: [...ownArgs(config), 'login', 'status'], cwd: os.homedir(), env: scrubEnv(process.env, config.passEnv), timeoutMs: 30000 });
      const text = `${result.stdout}\n${result.stderr}`.trim();
      const line = text.split('\n').find((item) => /^\s*logged in/i.test(item));
      if (result.code === 0 && line) {
        const detail = redact(line.trim()).replace(/\s-\s.*$/, '');
        if (/^logged in using chatgpt\b/i.test(detail) || config.anySignIn === true) return { ok: true, detail };
        return { ok: false, detail: `${detail}, not a ChatGPT plan, so its use may be billed; run \`codex login\`, or set lanes.codex.anySignIn` };
      }
      return { ok: false, detail: 'not signed in; run `codex login`' };
    },
    async run({ prompt, schema, sandbox, cwd, addDirs, config, stepDir, timeoutMs }) {
      fs.mkdirSync(stepDir, { recursive: true });
      const lastMessageFile = path.join(stepDir, 'last-message.txt');
      fs.rmSync(lastMessageFile, { force: true });
      const schemaFile = schema ? writeJson(path.join(stepDir, 'schema.json'), schema) : undefined;
      const args = codexArgs({ schemaFile, sandbox, cwd, addDirs, config, lastMessageFile });
      const result = await runProcess({ bin: bin(config), args, cwd, env: scrubEnv(process.env, config.passEnv), input: prompt, timeoutMs, note: path.join(stepDir, 'agent.json') });
      writeText(path.join(stepDir, 'stdout.txt'), redactLog(result.stdout));
      writeText(path.join(stepDir, 'stderr.txt'), redact(result.stderr));
      const lastMessage = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8').trim() : '';
      fs.rmSync(lastMessageFile, { force: true }); // output.md keeps the answer
      const meta = { exitCode: result.code, timedOut: result.timedOut, durationMs: result.durationMs };
      if (result.timedOut) return { ok: false, error: `timed out after ${Math.round(timeoutMs / 60000)} minutes`, meta };
      const parsed = parseCodex(result.stdout, lastMessage, schema);
      if (parsed.ok && result.code !== 0) return { ok: false, error: `exit ${result.code}: ${result.stderr.slice(0, 400)}`, usage: parsed.usage, session: parsed.session, meta };
      if (!parsed.ok && result.code !== 0 && !parsed.session) parsed.error = `exit ${result.code}: ${(result.error ?? result.stderr).slice(0, 400)}`;
      return { ...parsed, meta };
    },
  };
}
