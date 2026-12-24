import path from 'node:path';
import { redact } from '../redact.mjs';

// Reject oversized identities instead of merging distinct names.
export const maxBytes = 16 * 1024;
export const maxMessage = 512;
export const totals = () => ({ passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, suites: 0, empty: 0, failures: 0 });

export function count(result) {
  if (result.type === 'file') return result.error ? 'failures' : 'empty';
  return result.suite ? 'suites' : result.outcome;
}

function line(record) {
  const json = JSON.stringify(record);
  if (Buffer.byteLength(json) > maxBytes) throw new Error('Test result exceeds the line limit.');
  return json + '\n';
}

const relative = (file) => path.relative(process.cwd(), file).split(path.sep).join('/');
const short = (message) => message.slice(0, maxMessage).split(/[\r\n\u2028\u2029]/, 1)[0];

// The file wrapper only says "test failed". Keep the diagnostic, never the source,
// stack frames, or arbitrary output surrounding it.
function diagnostic(message) {
  for (const text of message.split(/\r?\n/)) {
    const match = /^[A-Za-z]*Error(?: \[(ERR_[A-Z_]+)\])?: (.+)$/.exec(text);
    if (!match) continue;
    const code = match[1] ?? (match[2].startsWith('Cannot find module ') ? 'MODULE_NOT_FOUND' : undefined);
    return { ...(code && { code }), message: short(match[2]) };
  }
}

// Node 22 reports an error outside any test, such as a crash while the file loads or one after a test
// has ended, only as this diagnostic. Node 20 names the file only in the message.
// When a test in the file also failed, nothing else in the results shows it.
function stray(message) {
  const match = /^Error: (?:A resource|Test "[\s\S]*?"(?: at (.+):\d+:\d+)?) generated asynchronous activity after the test ended\. This activity created the error "([\s\S]*)" (?:which|and would have caused the test to fail, but instead) triggered an (?:uncaughtException|unhandledRejection) event/.exec(message);
  return match && { file: match[1], cause: diagnostic(match[2]) ?? { message: short(match[2]) } };
}

function failure(error) {
  // An abort can arrive without a code or even a message.
  const { code = null, failureType = null, exitCode, signal } = error;
  return { code, failureType, message: short(error.message ?? ''),
    ...(exitCode != null && { exitCode }), ...(signal && { signal }) };
}

function outcome(type, data) {
  if (data.skip === true || typeof data.skip === 'string') return 'skipped';
  if (data.todo === true || typeof data.todo === 'string') return 'todo';
  if (type === 'test:pass') return 'passed';
  return ['cancelledByParent', 'testAborted', 'testTimeoutFailure'].includes(data.details.error.failureType) ? 'cancelled' : 'failed';
}

function interrupted(file) {
  return { type: 'file', file, error: { code: null, failureType: null, message: 'Test process ended with unfinished tests.' } };
}

export default async function* report(source) {
  const secrets = process.env.TEST_DATABASE_URL ? [new URL(process.env.TEST_DATABASE_URL).password] : [];
  const names = [];
  const causes = new Map();
  const pending = new Map();
  const strays = new Map();
  const counts = totals();
  let planned;
  let finished = 0;
  for await (const { type, data } of source) {
    if (type === 'test:plan' && data.nesting === 0) planned = data.count;
    if (type === 'test:stderr') {
      const cause = diagnostic(data.message);
      if (cause) causes.set(relative(data.entryFile ?? data.file), cause);
    }
    if (type === 'test:diagnostic' && data.nesting === 0) {
      const found = stray(data.message);
      const file = data.entryFile ?? data.file ?? found?.file;
      if (found && file) strays.set(relative(file), found.cause);
    }
    // Unlike test:complete, these events are in tree order even with concurrent tests.
    if (type === 'test:start') names[data.nesting] = data.name;
    if (type !== 'test:pass' && type !== 'test:fail' && type !== 'test:dequeue') continue;
    const { nesting, name, details } = data;
    const file = relative(data.entryFile ?? data.file);
    // Node 20 names empty and failed files by absolute path, newer runners by relative path.
    const wrapper = nesting === 0 && data.line === 1 && data.column === 1 && relative(name) === file;
    // A crash after a failed assertion can suppress the file failure. The runner
    // still counts only finished tests in its plan, so track top-level starts too.
    if (type === 'test:dequeue') {
      if (!wrapper && nesting === 0) pending.set(file, (pending.get(file) ?? 0) + 1);
      continue;
    }
    if (nesting === 0) finished++;
    let result;
    if (wrapper) {
      result = pending.get(file) ? interrupted(file) : { type: 'file', file };
      if (type === 'test:fail') result.error = { ...failure(details.error), ...(causes.get(file) ?? strays.get(file)) };
      pending.delete(file);
      if (result.error) strays.delete(file);
    } else {
      if (nesting === 0 && pending.get(file)) pending.set(file, pending.get(file) - 1);
      result = { type: 'test', file, ancestry: names.slice(0, nesting), name,
        suite: details.type === 'suite', outcome: outcome(type, data) };
      if (details.error) result.error = failure(details.error);
    }
    if (result.error) result.error.message = redact(result.error.message, secrets).slice(0, maxMessage);
    counts[count(result)]++;
    yield line(result);
  }
  if (planned !== finished) throw new Error('Incomplete test plan.');
  for (const [file, remaining] of pending) {
    if (!remaining) continue;
    counts.failures++;
    strays.delete(file);
    yield line(interrupted(file));
  }
  for (const [file, cause] of strays) {
    counts.failures++;
    yield line({ type: 'file', file, error: { code: null, failureType: null, ...cause, message: redact(cause.message, secrets).slice(0, maxMessage) } });
  }
  yield line({ type: 'end', totals: counts });
}
