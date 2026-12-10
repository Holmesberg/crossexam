import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const BILLED_ROUTES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'AWS_BEARER_TOKEN_BEDROCK',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'AZURE_OPENAI_API_KEY',
];
const CREDENTIALS = ['GH_TOKEN', 'GITHUB_TOKEN'];
const NESTED_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];

export const iso = () => new Date().toISOString();

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export const fileHash = (file) => sha256(fs.readFileSync(file));

export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function newId(workflow, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `${stamp}-${workflow}-${randomBytes(2).toString('hex')}`;
}

export function scrubEnv(env = process.env) {
  const drop = new Set([...BILLED_ROUTES, ...CREDENTIALS, ...NESTED_KEYS]);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !drop.has(key.toUpperCase())));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return file;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
      sleepSync(25 * (attempt + 1));
    }
  }
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (fallback !== undefined && error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export function parseJsonLoose(text) {
  if (typeof text !== 'string') return undefined;
  const candidates = [text.trim()];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) candidates.push(fenced[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {}
  }
  return undefined;
}

export function missingRequired(schema, value) {
  if (!schema || schema.type !== 'object') return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['(not an object)'];
  return (schema.required ?? []).filter((key) => !(key in value));
}

export function findBin(name, env = process.env) {
  const override = env[`CROSSEXAM_${name.toUpperCase()}_BIN`];
  if (override) return override;
  const extensions = process.platform === 'win32' ? ['.exe'] : [''];
  for (const directory of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return name === 'codex' && process.platform === 'win32' ? desktopCodex(env.LOCALAPPDATA) : null;
}

// The Codex desktop app keeps its command line in a folder per version and leaves it off PATH.
function desktopCodex(local) {
  if (!local) return null;
  const root = path.join(local, 'OpenAI', 'Codex', 'bin');
  if (!fs.existsSync(root)) return null;
  const found = fs.readdirSync(root).map((name) => path.join(root, name, 'codex.exe')).filter((file) => fs.existsSync(file));
  return found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
}

export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const killed = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 2000 });
    if (killed.status !== 0) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

export function runProcess({ bin, args = [], cwd, env, input, timeoutMs = 0, maxBytes = 16 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer = null;
    let child;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code,
        signal: signal ?? null,
        error: error ?? null,
        timedOut,
        truncated,
        durationMs: Date.now() - started,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    };
    try {
      child = spawn(bin, args, {
        cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(null, null, error.message);
      return;
    }
    child.stdout.on('data', (chunk) => {
      if (outBytes < maxBytes) {
        out.push(chunk);
        outBytes += chunk.length;
      } else truncated = true;
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes < maxBytes) {
        err.push(chunk);
        errBytes += chunk.length;
      } else truncated = true;
    });
    child.on('error', (error) => finish(null, null, error.message));
    child.on('close', (code, signal) => finish(code, signal));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutMs);
    }
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
