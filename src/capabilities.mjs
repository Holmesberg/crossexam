import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './util.mjs';

export const COVERAGE = ['executable', 'source', 'documentation', 'none', 'unknown'];
export const STATUS = ['intended', 'known-defect', 'unverified'];
export const RISK = ['low', 'medium', 'high', 'unknown'];

const FIELDS = ['id', 'name', 'coverage', 'status', 'issue', 'checks', 'paths', 'upgradeRisk', 'dependsOn'];
const text = (value) => typeof value === 'string' && value.trim() !== '';
const textList = (value) => Array.isArray(value) && value.every(text);

// Every problem in a parsed manifest, as plain sentences. An empty list means it is valid.
function validPattern(pattern) {
  try {
    return Boolean(new RegExp(pattern));
  } catch {
    return false;
  }
}

export function validateManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['The manifest must be an object with a "capabilities" list.'];
  for (const key of Object.keys(manifest)) if (key !== 'capabilities') errors.push(`Unknown top-level field "${key}".`);
  if (!Array.isArray(manifest.capabilities)) return [...errors, 'The manifest needs a "capabilities" list.'];
  const ids = new Set();
  manifest.capabilities.forEach((item, index) => {
    const label = `Capability ${index + 1}${text(item?.id) ? ` ("${item.id}")` : ''}`;
    const bad = (message) => errors.push(`${label}: ${message}`);
    if (!item || typeof item !== 'object' || Array.isArray(item)) return bad('must be an object.');
    for (const key of Object.keys(item)) if (!FIELDS.includes(key)) bad(`unknown field "${key}".`);
    if (!text(item.id)) bad('needs a non-empty "id".');
    else if (ids.has(item.id)) bad('duplicate id.');
    else ids.add(item.id);
    if (!text(item.name)) bad('needs a non-empty "name".');
    if (!COVERAGE.includes(item.coverage)) bad(`"coverage" must be one of ${COVERAGE.join(', ')}, not ${JSON.stringify(item.coverage)}.`);
    if (!STATUS.includes(item.status)) bad(`"status" must be one of ${STATUS.join(', ')}, not ${JSON.stringify(item.status)}.`);
    if (item.status === 'known-defect' && !text(item.issue)) bad('a known-defect must name its "issue" (an id or a URL).');
    if (item.issue !== undefined && item.status !== 'known-defect') bad('"issue" belongs only to a known-defect.');
    const checks = item.checks ?? [];
    if (!Array.isArray(checks)) bad('"checks" must be a list.');
    else {
      checks.forEach((check, at) => {
        const where = `check ${at + 1}`;
        if (!check || typeof check !== 'object' || Array.isArray(check)) return bad(`${where} must be an object with a "file".`);
        for (const key of Object.keys(check)) if (!['file', 'pattern'].includes(key)) bad(`${where} has an unknown field "${key}".`);
        if (!text(check.file)) bad(`${where} needs a non-empty "file".`);
        if (check.pattern !== undefined && !text(check.pattern)) bad(`${where} has an empty "pattern".`);
        else if (check.pattern !== undefined && !validPattern(check.pattern)) bad(`${where} has an invalid "pattern": ${check.pattern}`);
      });
      if (item.coverage === 'executable' && !checks.length) bad('executable coverage needs at least one check.');
    }
    if (item.paths !== undefined && !textList(item.paths)) bad('"paths" must be a list of glob strings.');
    if (item.upgradeRisk !== undefined && !RISK.includes(item.upgradeRisk)) bad(`"upgradeRisk" must be one of ${RISK.join(', ')}, not ${JSON.stringify(item.upgradeRisk)}.`);
    if (item.dependsOn !== undefined && !textList(item.dependsOn)) bad('"dependsOn" must be a list of capability ids.');
  });
  for (const item of manifest.capabilities) {
    if (!Array.isArray(item?.dependsOn)) continue;
    for (const id of item.dependsOn) if (!ids.has(id)) errors.push(`Capability "${item.id}": dependsOn names "${id}", which is not in the manifest.`);
  }
  return errors;
}

export function loadManifest(file) {
  const manifest = readJson(file);
  const errors = validateManifest(manifest);
  if (errors.length) throw Object.assign(new Error(`Invalid manifest ${file}:\n${errors.map((line) => `  ${line}`).join('\n')}`), { errors });
  return manifest;
}

// Declared means the manifest names checks for intended behavior. Only running them shows that it still holds.
export const isDeclared = (capability) =>
  capability.status === 'intended' && capability.coverage === 'executable' && (capability.checks?.length ?? 0) > 0;

export function coverageReport(manifest, root) {
  const rows = manifest.capabilities.map((capability) => ({
    id: capability.id,
    coverage: capability.coverage,
    status: capability.status,
    checks: capability.checks?.length ?? 0,
    upgradeRisk: capability.upgradeRisk ?? 'unknown',
    declared: isDeclared(capability),
    ...(capability.issue && { issue: capability.issue }),
  }));
  const by = (field, values) => Object.fromEntries(values.map((value) => [value, rows.filter((row) => row[field] === value).length]));
  const files = [...new Set(manifest.capabilities.flatMap((item) => (item.checks ?? []).map((check) => check.file)))];
  const missing = root && files.filter((file) => !fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile());
  return { rows, ...(missing && { missing }), summary: { total: rows.length, declared: rows.filter((row) => row.declared).length, coverage: by('coverage', COVERAGE), status: by('status', STATUS) } };
}

export function renderCoverage({ rows, summary, missing }) {
  const head = ['capability', 'coverage', 'status', 'checks', 'declared'];
  const body = rows.map((row) => [row.id, row.coverage, row.issue ? `${row.status} (${row.issue})` : row.status, String(row.checks), row.declared ? 'yes' : 'no']);
  const widths = head.map((title, at) => Math.max(title.length, ...body.map((line) => line[at].length)));
  const line = (cells) => cells.map((cell, at) => cell.padEnd(widths[at])).join('  ').trimEnd();
  const list = (counts) => Object.entries(counts).filter(([, n]) => n).map(([key, n]) => `${n} ${key}`).join(', ') || 'none';
  return [
    line(head),
    ...body.map(line),
    '',
    `${summary.total} capabilities, ${summary.declared} declared (intended, with executable checks).`,
    `Coverage: ${list(summary.coverage)}.`,
    `Status: ${list(summary.status)}.`,
    'A known-defect or unverified capability is never counted as declared.',
    'No check was run. `crossexam run preserve` runs them.',
    ...(missing?.length ? ['', `Check files not found: ${missing.join(', ')}.`] : []),
  ].join('\n');
}

const normalize = (file) => String(file).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');

// A glob is `**` (any folders), `*` (within one name) or `?` (one character of a name). Matched whole, case-sensitive.
export function globToRegExp(glob) {
  const source = normalize(glob);
  let out = '';
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at];
    if (char === '*' && source[at + 1] === '*') {
      const slash = source[at + 2] === '/';
      out += slash ? '(?:.*/)?' : '.*';
      at += slash ? 2 : 1;
    } else if (char === '*') out += '[^/]*';
    else if (char === '?') out += '[^/]';
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

export const matchesGlob = (glob, file) => globToRegExp(glob).test(normalize(file));

// The capabilities whose `paths` match any changed file.
export function touched(manifest, changedFiles) {
  const files = changedFiles.map(normalize);
  return manifest.capabilities.filter((capability) => (capability.paths ?? []).some((glob) => {
    const pattern = globToRegExp(glob);
    return files.some((file) => pattern.test(file));
  }));
}
