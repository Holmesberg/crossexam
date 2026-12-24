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
// What the command lines need to start, find their own sign-in and reach the network. Nothing else is passed on.
const PASSED = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', '__CF_USER_TEXT_ENCODING',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CODE_GIT_BASH_PATH',
]);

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

// `extra` names variables the owner's profile adds. A billed route is never passed, even when named.
export function scrubEnv(env = process.env, extra = []) {
  const pass = new Set([...PASSED, ...extra.map((name) => name.toUpperCase())]);
  for (const name of BILLED_ROUTES) pass.delete(name);
  return Object.fromEntries(Object.entries(env).filter(([key]) => pass.has(key.toUpperCase()) || /^LC_/i.test(key)));
}

// The owner's profile may add arguments, but never one that lifts a sandbox or a permission check.
export function ownArgs(config = {}) {
  const args = config.binArgs ?? [];
  const bad = args.find((arg) => /dangerously|bypass|yolo|danger-full-access/i.test(arg));
  if (bad) throw new Error(`binArgs may not include ${bad}.`);
  return args;
}

// Models and effort levels come from profiles, which a repository can supply, and end up on a command line.
export function plainName(name, value) {
  if (value !== undefined && !/^[A-Za-z0-9][\w.:[\]-]{0,99}$/.test(String(value))) throw new Error(`${name} must be a plain name, not ${JSON.stringify(value)}.`);
  return value;
}

export function sleepSync(ms) {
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

// Checks the parts of JSON Schema that the workflows use, and says where an answer departs from them.
export function schemaErrors(schema, value, at = 'the answer') {
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type && kind !== schema.type) return [`${at} must be ${schema.type}, not ${kind}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${at} must be one of ${schema.enum.join(', ')}`];
  if (kind === 'array') return schema.items ? value.flatMap((item, index) => schemaErrors(schema.items, item, `${at}[${index}]`)) : [];
  if (kind !== 'object') return [];
  const known = schema.properties ?? {};
  return [
    ...(schema.required ?? []).filter((key) => !Object.hasOwn(value, key)).map((key) => `${at} lacks ${key}`),
    ...Object.entries(value).flatMap(([key, item]) => {
      if (Object.hasOwn(known, key)) return schemaErrors(known[key], item, `${at}.${key}`);
      return schema.additionalProperties === false ? [`${at} has an unknown ${key}`] : [];
    }),
  ];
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

// Children get their own process group outside Windows, so a signal to crossexam would pass them by. Stop them with it.
const running = new Set();
let watching = false;
function watchSignals() {
  if (watching) return;
  watching = true;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(signal, () => {
      for (const pid of running) killTree(pid);
      process.exit(code);
    });
  }
}

function isProgram(pid, bin) {
  try {
    if (process.platform === 'linux') return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] === bin;
    const found = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 5000 });
    return found.status === 0 && found.stdout.trim().startsWith(bin);
  } catch {
    return false;
  }
}

// A crossexam that was killed outright could not stop its agents. Each agent leaves a note while it runs;
// the next run stops any that are still alive, so that a step is not answered and paid for twice at once.
export function stopLeftAgents(stepsDir) {
  const stopped = [];
  let names = [];
  try {
    names = fs.readdirSync(stepsDir);
  } catch {}
  for (const name of names) {
    const file = path.join(stepsDir, name, 'agent.json');
    const note = readJson(file, null);
    if (!note) continue;
    // On Windows a child dies with its parent, and a process id proves nothing about what runs under it now.
    if (process.platform !== 'win32' && Number.isInteger(note.pid) && isProgram(note.pid, note.bin)) {
      killTree(note.pid);
      stopped.push({ step: name, pid: note.pid });
    }
    fs.rmSync(file, { force: true });
  }
  return stopped;
}

export function runProcess({ bin, args = [], cwd, env, input, timeoutMs = 0, maxBytes = 16 * 1024 * 1024, note }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = [];
    const err = [];
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let timer = null;
    let drain = null;
    let child;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      running.delete(child?.pid);
      if (note) fs.rmSync(note, { force: true });
      if (timer) clearTimeout(timer);
      if (drain) clearTimeout(drain);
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
    if (child.pid) {
      running.add(child.pid);
      watchSignals();
      if (note) writeJson(note, { pid: child.pid, bin, since: iso() });
    }
    // A grandchild can inherit a pipe and outlive the command. Waiting for
    // 'close' after killing a dead pid would then hold the run indefinitely.
    const stop = (reason) => {
      if (settled) return;
      if (child.exitCode === null && child.signalCode === null) killTree(child.pid);
      else if (process.platform !== 'win32') {
        // Only address the group. Its leader may have exited and its pid been reused.
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
      finish(null, child.signalCode, reason);
    };
    const collect = (stream, chunks) => {
      let remaining = maxBytes;
      stream.on('data', (chunk) => {
        if (settled) return;
        chunks.push(chunk.subarray(0, remaining));
        remaining -= chunk.length;
        if (remaining < 0) {
          truncated = true;
          stop('output limit exceeded');
        }
      });
    };
    collect(child.stdout, out);
    collect(child.stderr, err);
    child.on('error', (error) => finish(null, null, error.message));
    child.on('exit', () => {
      running.delete(child.pid);
      if (!settled) drain = setTimeout(() => stop('output pipe remained open after exit'), 1000);
    });
    child.on('close', (code, signal) => finish(code, signal));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stop('timed out');
      }, timeoutMs);
    }
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}
