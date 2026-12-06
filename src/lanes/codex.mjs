import fs from 'node:fs';
import path from 'node:path';
import { findBin, parseJsonLoose, runProcess, scrubEnv, writeJson, writeText } from '../util.mjs';

const SANDBOXES = new Set(['read-only', 'workspace-write']);

export function codexArgs({ schemaFile, sandbox, cwd, addDirs = [], config = {}, lastMessageFile }) {
  if (!SANDBOXES.has(sandbox)) throw new Error(`The codex lane refuses sandbox "${sandbox}".`);
  const args = [...(config.binArgs ?? []), 'exec', '--json', '--color', 'never', '-s', sandbox, '-C', cwd, '-o', lastMessageFile];
  if (config.model) args.push('-m', config.model);
  if (config.effort) args.push('-c', `model_reasoning_effort="${config.effort}"`);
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
  const usage = events
    .filter((event) => event.type === 'turn.completed' && event.usage)
    .reduce(
      (sum, event) => ({
        input: sum.input + (event.usage.input_tokens ?? 0),
        cachedInput: sum.cachedInput + (event.usage.cached_input_tokens ?? 0),
        output: sum.output + (event.usage.output_tokens ?? 0),
      }),
      { input: 0, cachedInput: 0, output: 0 },
    );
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
      const result = await runProcess({ bin: executable, args: [...(config.binArgs ?? []), 'login', 'status'], env: scrubEnv(), timeoutMs: 30000 });
      const text = `${result.stdout}\n${result.stderr}`.trim();
      if (result.code === 0 && /logged in/i.test(text)) return { ok: true, detail: text.split('\n')[0].replace(/\S+@\S+/g, '<email>') };
      return { ok: false, detail: 'not signed in; run `codex login`' };
    },
    async run({ prompt, schema, sandbox, cwd, addDirs, config, stepDir, timeoutMs }) {
      fs.mkdirSync(stepDir, { recursive: true });
      const lastMessageFile = path.join(stepDir, 'last-message.txt');
      fs.rmSync(lastMessageFile, { force: true });
      const schemaFile = schema ? writeJson(path.join(stepDir, 'schema.json'), schema) : undefined;
      const args = codexArgs({ schemaFile, sandbox, cwd, addDirs, config, lastMessageFile });
      const result = await runProcess({ bin: bin(config), args, cwd, env: scrubEnv(), input: prompt, timeoutMs });
      writeText(path.join(stepDir, 'stdout.txt'), result.stdout);
      writeText(path.join(stepDir, 'stderr.txt'), result.stderr);
      const meta = { exitCode: result.code, timedOut: result.timedOut, durationMs: result.durationMs };
      if (result.timedOut) return { ok: false, error: `timed out after ${Math.round(timeoutMs / 60000)} minutes`, meta };
      const lastMessage = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8').trim() : '';
      const parsed = parseCodex(result.stdout, lastMessage, schema);
      if (parsed.ok && result.code !== 0) return { ok: false, error: `exit ${result.code}: ${result.stderr.slice(0, 400)}`, usage: parsed.usage, session: parsed.session, meta };
      if (!parsed.ok && result.code !== 0 && !parsed.session) parsed.error = `exit ${result.code}: ${(result.error ?? result.stderr).slice(0, 400)}`;
      return { ...parsed, meta };
    },
  };
}
