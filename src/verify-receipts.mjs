import fs from 'node:fs';
import path from 'node:path';
import { fileHash, iso, readJson, sha256, stable, writeJson, writeText } from './util.mjs';
import { hashCopy } from './verify-source.mjs';
import { inside, resolvedPath } from './verify-policy.mjs';

export function redact(text, secrets = []) {
  let clean = String(text ?? '');
  for (const secret of secrets.filter(Boolean)) clean = clean.replaceAll(secret, '[redacted]');
  return clean
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[\w+\/.=-]+/gi, '[redacted authorization]')
    .replace(/((?:[\w-]*(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key)|(?:authorization|cookie|key))["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/gi, '$1[redacted]')
    .replace(/-----BEGIN (?:[^\r\n]* )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[^\r\n]* )?PRIVATE KEY-----|$)/g, '[redacted private key]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AIza[\w-]{25,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b/g, '[redacted token]')
    .replace(/\b[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+\b/g, '[redacted email]');
}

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

export function verifyEvidence(runDir) {
  try {
    const receipts = path.join(runDir, 'receipts');
    const dir = latestAttempt(receipts);
    if (!dir) return 'No verification attempt was recorded.';
    if (fs.existsSync(path.join(dir, 'in-flight.json'))) return 'An interrupted Docker action requires reconciliation.';
    if (fs.existsSync(path.join(dir, 'resources.json'))) return 'Run-owned Docker resources require reconciliation.';
    const result = readJson(path.join(dir, 'result.json'), null);
    if (result?.result !== 'passed') return result?.error ?? 'The latest verification attempt did not pass.';
    if (!sameFiles(result.files) || !/^\d{6}$/.test(result.sourceAttempt)) return 'Verification inputs are stale. Resume to refresh the evidence.';
    const source = path.join(receipts, result.sourceAttempt, 'source');
    if (!fs.existsSync(source) || !inside(resolvedPath(runDir), resolvedPath(source)) || hashCopy(source) !== result.inputs.source) {
      return 'Verification inputs are stale. Resume to refresh the evidence.';
    }
    if (!Object.keys(result.witnesses).length || !sameFiles(result.witnesses)) return 'Browser witness is missing or stale.';
    if (!validCommands(dir, result.commands) || !validCommands(path.dirname(source), result.sourceCommands)) {
      return 'The latest command receipts are missing, stale or failed.';
    }
    return null;
  } catch {
    return 'Verification evidence is unreadable or stale. Resume to refresh the evidence.';
  }
}
