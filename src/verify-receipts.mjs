import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileHash, iso, readJson, sha256, stable, writeJson, writeText } from './util.mjs';
import { assertReconciled, okay } from './sandbox.mjs';
import { redact } from './redact.mjs';
import { cleanGit, hashCopy } from './verify-source.mjs';
import { inside, resolvedPath } from './verify-policy.mjs';

export { redact };

export function beginAttempt(root) {
  fs.mkdirSync(root, { recursive: true });
  const latest = latestAttempt(root);
  const sequence = latest ? Number(path.basename(latest)) + 1 : 1;
  const dir = path.join(root, String(sequence).padStart(6, '0'));
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'result.json'), { result: 'running', startedAt: iso() });
  return dir;
}

export function latestAttempt(root) {
  if (!fs.existsSync(root)) return undefined;
  const name = fs.readdirSync(root).filter((item) => /^\d{6}$/.test(item)).sort().at(-1);
  return name && path.join(root, name);
}

export async function recordCommand({ dir, name, lane, command, cwd, env, inputs, timeoutMs, secrets, uncertain = false }) {
  const startedAt = iso();
  const display = { bin: redact(command.bin, secrets), args: command.args.map((arg) => redact(arg, secrets)), cwd: redact(cwd, secrets) };
  const pending = path.join(dir, 'in-flight.json');
  if (uncertain) writeJson(pending, { command: display, startedAt, inputs });
  const result = await lane.run(command, { cwd, env, timeoutMs });
  const stdout = redact(result.stdout, secrets);
  const stderr = redact(result.stderr, secrets);
  const output = {};
  for (const [kind, content] of Object.entries({ stdout, stderr })) {
    const file = `${name}.${kind}.txt`;
    writeText(path.join(dir, file), content);
    output[kind] = { file, sha256: sha256(content) };
  }
  writeJson(path.join(dir, `${name}.json`), {
    command: display, startedAt, finishedAt: iso(), inputs, exitCode: result.code, signal: result.signal,
    error: result.error && redact(result.error, secrets), timedOut: result.timedOut, truncated: result.truncated, output,
  });
  if (uncertain && result.code !== null && !result.timedOut && !result.signal && !result.error) fs.unlinkSync(pending);
  return result;
}

export function sameFiles(files) {
  try {
    return Object.entries(files).every(([file, hash]) => fs.lstatSync(file).isFile() && fileHash(file) === hash);
  } catch {
    return false;
  }
}

export function validReceipt(dir, name, inputs, exitCode = 0) {
  const receipt = readJson(path.join(dir, `${name}.json`), null);
  return receipt?.exitCode === exitCode && !receipt.truncated && !receipt.timedOut && !receipt.error && !receipt.signal &&
    stable(receipt.inputs) === stable(inputs) && ['stdout', 'stderr'].every((kind) => {
      const output = receipt.output?.[kind];
      return output?.file === `${name}.${kind}.txt` && sameFiles({ [path.join(dir, output.file)]: output.sha256 });
    });
}

export function validCommands(dir, commands) {
  return Array.isArray(commands) && commands.length > 0 && commands.every(({ name, inputs, exitCode, receiptHash }) =>
    /^\d{3}-[a-z0-9-]+$/.test(name) && sameFiles({ [path.join(dir, `${name}.json`)]: receiptHash }) &&
    validReceipt(dir, name, inputs, exitCode));
}

export function verifyEvidence(runDir, resultHash) {
  try {
    const receipts = path.join(runDir, 'receipts');
    const dir = latestAttempt(receipts);
    if (!dir) return 'No verification attempt was recorded.';
    if (fs.existsSync(path.join(dir, 'in-flight.json'))) return 'An interrupted Docker action requires reconciliation.';
    if (fs.existsSync(path.join(dir, 'resources.json'))) return 'Run-owned Docker resources require reconciliation.';
    const resultFile = path.join(dir, 'result.json');
    if (resultHash && !sameFiles({ [resultFile]: resultHash })) return 'The comparison receipt is missing or stale.';
    const result = readJson(resultFile, null);
    const compared = result?.result === 'compared';
    if (!compared && result?.result !== 'passed') return result?.error ?? 'The latest verification attempt did not pass.';
    if (!sameFiles(result.files) || !/^\d{6}$/.test(result.sourceAttempt)) return 'Verification inputs are stale. Resume to refresh the evidence.';
    const source = path.join(receipts, result.sourceAttempt, 'source');
    if (!fs.existsSync(source) || !inside(resolvedPath(runDir), resolvedPath(source)) || hashCopy(source) !== result.inputs.source) {
      return 'Verification inputs are stale. Resume to refresh the evidence.';
    }
    if (compared) {
      if (hashCopy(path.join(dir, 'outputs')) !== result.outputs) return 'Preservation outputs are stale. Resume to refresh the evidence.';
    } else if (!Object.keys(result.witnesses).length || !sameFiles(result.witnesses)) return 'Browser witness is missing or stale.';
    if (!validCommands(dir, result.commands) || (!compared && !validCommands(path.dirname(source), result.sourceCommands))) {
      return 'The latest command receipts are missing, stale or failed.';
    }
    return null;
  } catch {
    return 'Verification evidence is unreadable or stale. Resume to refresh the evidence.';
  }
}

export function startAttempt(ctx) {
  assertReconciled(latestAttempt(ctx.file('receipts')));
  const dir = beginAttempt(ctx.file('receipts'));
  const startedAt = iso();
  const deadline = Date.now() + Math.max(1, ctx.budget.totalMinutes * 60000 - ctx.run.elapsedMs);
  const resultFile = path.join(dir, 'result.json');
  const secrets = [randomBytes(24).toString('hex')];
  const commands = [];
  const files = {};
  const attempt = { dir, files, commands, inputs: {}, password: secrets[0], invoke, git, checked, track, finish, fail };
  let ordinal = 0;

  async function invoke(tool, args, { cwd = dir, env = {}, timeoutMs = 120000, uncertain = false, cleaning = false } = {}) {
    const { inputs } = attempt;
    const available = deadline - Date.now();
    if (available <= 0 && !cleaning) throw new Error('Verification time budget exhausted.');
    const command = ctx.fixed.command(tool, args);
    const operation = tool === 'docker' ? args[2] : tool === 'git' ? args[4] : args[0];
    const label = operation.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 28);
    const name = `${String(++ordinal).padStart(3, '0')}-${tool}-${label}`;
    const result = await recordCommand({ dir, name, lane: ctx.fixed, command, cwd, env, inputs,
      timeoutMs: cleaning ? timeoutMs : Math.min(timeoutMs, available), secrets, uncertain });
    commands.push({ name, inputs, exitCode: result.code, receiptHash: fileHash(path.join(dir, `${name}.json`)) });
    return { ...result, name };
  }
  async function checked(tool, args, options) {
    const result = await invoke(tool, args, options);
    if (!okay(result)) throw new Error(`${tool} ${args[0]} failed (exit ${result.code}). See ${result.name}.stderr.txt.`);
    return result.stdout;
  }
  async function git(args, env, cwd, allowFailure) {
    const options = { cwd, env: { ...cleanGit, ...env } };
    const command = ['-c', `safe.directory=${attempt.repo}`, '-c', 'core.fsmonitor=false', ...args];
    return allowFailure ? invoke('git', command, options) : checked('git', command, options);
  }

  function track(workflowFiles) {
    const binaries = ['git', 'tar', 'docker'].map((tool) => ctx.fixed.command(tool, []).bin);
    for (const file of [...workflowFiles, ...binaries, process.execPath, ...(ctx.run.spec.profileFile ? [ctx.run.spec.profileFile] : [])]) {
      files[resolvedPath(file)] = fileHash(file);
    }
    if (ctx.run.spec.profileFile && stable(readJson(ctx.run.spec.profileFile)) !== stable(ctx.profile)) throw new Error('The profile changed before verification.');
    return binaries;
  }

  function finish(result) {
    writeJson(resultFile, { startedAt, finishedAt: iso(), inputs: attempt.inputs, commands, ...result });
  }

  function fail(error) {
    const message = redact(error.message, secrets);
    finish({ result: 'failed', error: message });
    throw new Error(message);
  }

  return attempt;
}
