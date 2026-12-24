import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { redactLog } from '../redact.mjs';
import { findBin, iso, killTree, readJson, runProcess, scrubEnv, sha256, writeJson } from '../util.mjs';
import { claudeAccount, claudeArgs, claudeSession, codexArgs, codexSession, validateAnswer } from './protocol.mjs';

const clients = {
  codex: { version: '0.180.0-alpha.5.1', model: 'gpt-6.3-astra', provider: 'openai', session: codexSession, args: codexArgs },
  claude: { version: '2.1.350', model: 'claude-fable-5-2', provider: 'claude.ai', session: claudeSession, args: claudeArgs },
};

// Ignore profiles, environment credentials, home overrides and proxy settings.
// Only the local owner's default subscription may be used.
export function participantEnv(env = process.env) {
  const safe = scrubEnv(env);
  for (const key of Object.keys(safe)) {
    if (/^CLAUDE|^CODEX|PROXY$|^SSL_|^NODE_|^XDG_/i.test(key)) delete safe[key];
  }
  return { ...safe, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1' };
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function connect({ bin, cwd, env, args, session, timeoutMs, prompt, receipt, log }) {
  const child = spawn(bin, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32' });
  let failure, drain;
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stop = error => {
    if (failure) return;
    failure ??= error;
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
    output.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const timer = setTimeout(() => stop(new Error('Participant timed out')), timeoutMs);
  const exit = () => stop(new Error('Interrupted participant'));
  process.once('exit', exit);
  const finished = new Promise(resolve => {
    child.on('error', stop);
    child.once('exit', () => {
      drain = setTimeout(() => stop(new Error('CLI output pipe left open')), 1000);
    });
    child.once('close', resolve);
  });
  child.stdin.on('error', stop);
  let bytes = 0, err = '';
  const cap = data => {
    bytes += data.length;
    if (bytes > 16 * 1024 * 1024) stop(new Error('Participant stream too large'));
  };
  child.stdout.on('data', cap);
  child.stderr.on('data', chunk => { cap(chunk); err += chunk.toString(); });
  const lines = output[Symbol.asyncIterator]();
  const send = event => child.stdin.write(JSON.stringify(event) + '\n');
  const next = async () => {
    const { done, value } = await lines.next();
    if (failure) throw failure;
    if (done) throw new Error('CLI closed without completing the protocol');
    let event;
    try { event = JSON.parse(value); } catch { throw new Error('Malformed participant event'); }
    if (log !== undefined) {
      const line = /\/reasoning\//.test(event.method) ? JSON.stringify({ method: event.method }) : redactLog(value);
      fs.writeSync(log, line + '\n');
    }
    receipt.events++;
    return event;
  };
  try {
    const answer = await session({ send, next, prompt, receipt });
    child.stdin.end();
    // Reject trailing actions, retries or a second result even after a valid-looking answer.
    while (true) {
      const { value, done } = await lines.next();
      if (done) break;
      const event = JSON.parse(value);
      const threadStarted = !prompt && event.method === 'thread/started' && event.params?.thread?.id === receipt.session;
      if ((!threadStarted && !['thread/status/changed', 'thread/closed', 'thread/readState/changed'].includes(event.method)) || event.id != null)
        throw new Error('Unexpected event after participant completion: ' + (event.method || event.type));
      if (log !== undefined) fs.writeSync(log, redactLog(value) + '\n');
      receipt.events++;
    }
    receipt.exitCode = await finished;
    if (failure) throw failure;
    if (receipt.exitCode !== 0 || /retrying|reconnecting|falling back|switched to|using credits|overage active|permission denied/i.test(err))
      throw new Error('CLI exit, retry, fallback or denied action');
    return answer;
  } catch (error) {
    stop(error);
    throw failure;
  } finally {
    clearTimeout(timer);
    clearTimeout(drain);
    process.off('exit', exit);
  }
}

async function launch({ lane, prompt, stepDir, identity, timeoutMs = 900000 }) {
  if (!Object.hasOwn(clients, lane)) throw new Error('A fix participant must be codex or claude');
  const { version, model, provider, args, session } = clients[lane];
  const start = Date.now();
  const receipt = { lane, version, provider, model, effort: 'high', started: iso(), sent: false, valid: false, events: 0 };
  const env = participantEnv();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-participant-'));
  let log;
  try {
    if (stepDir) {
      fs.mkdirSync(stepDir, { recursive: true, mode: 0o700 });
      log = fs.openSync(path.join(stepDir, 'events.jsonl'), 'wx', 0o600);
      receipt.promptHash = sha256(prompt);
    }
    const executable = findBin(lane, env);
    if (!executable || !path.isAbsolute(executable)) throw new Error('No local ' + lane + ' CLI on PATH');
    const bin = fs.realpathSync(executable);
    receipt.sha256 = await digest(bin);
    if (identity && ['lane', 'version', 'model', 'provider', 'sha256'].some(k => identity[k] !== receipt[k]))
      throw new Error('CLI identity changed since preflight');
    async function status(args) {
      const result = await runProcess({ bin, args, env, cwd, timeoutMs: 30000, maxBytes: 65536 });
      if (result.code !== 0 || result.timedOut || result.truncated || result.error) throw new Error(lane + ' status unavailable ' + args.at(-1) + ' (' + result.code + ')');
      return (result.stdout + result.stderr).trim();
    }
    const current = await status(['--version']);
    if (!current.split(/\s/).includes(version)) throw new Error('Unsupported ' + lane + ' CLI version, expected ' + version);
    if (lane === 'claude') {
      const auth = await status(['--safe-mode', '--setting-sources', '', '--tools', '', '--strict-mcp-config', 'auth', 'status', '--json']);
      receipt.account = claudeAccount(JSON.parse(auth), readJson(path.join(os.homedir(), '.claude.json')));
    } else if (!/^logged in using chatgpt\b/im.test(await status(['login', 'status']))) {
      throw new Error('Codex requires a ChatGPT sign-in');
    }
    if (fs.readdirSync(cwd).length || receipt.sha256 !== await digest(bin)) throw new Error('CLI or empty workspace changed');
    const text = await connect({ bin, args: args(model), session, cwd, env, prompt, receipt, log, timeoutMs });
    if (prompt) {
      validateAnswer(text, receipt.usage);
      receipt.answerHash = sha256(text);
    }
    receipt.durationMs = Date.now() - start;
    receipt.valid = true;
    return prompt ? { text, ...receipt } : receipt;
  } finally {
    if (log !== undefined) {
      fs.closeSync(log);
      receipt.durationMs ??= Date.now() - start;
      writeJson(path.join(stepDir, 'participant.json'), receipt);
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

// No user message or turn/start is sent in a preflight.
export const preflight = lane => launch({ lane, timeoutMs: 45000 });

export async function participate({ lane, prompt, identity, stepDir, timeoutMs }) {
  if (typeof prompt !== 'string' || !prompt.trim() || !stepDir || !identity?.valid)
    throw new Error('Participant requires a prompt, fresh evidence directory and successful preflight');
  return launch({ lane, prompt, identity, stepDir, timeoutMs });
}
