import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './util.mjs';

// Lane settings that choose what runs on this machine, what it may touch, or who pays for it.
const OWNER_ONLY = ['bin', 'binArgs', 'allowedTools', 'passEnv', 'anySignIn'];

// A crossexam.json found in the working folder may belong to a repository nobody has reviewed.
// Only a profile named with --profile on this very command may set the owner-only keys.
export function loadProfile(named, folder = process.cwd(), name = 'crossexam.json') {
  const found = path.join(folder, name);
  const file = named ? path.resolve(folder, named) : fs.existsSync(found) ? found : null;
  if (!file) {
    if (name !== 'crossexam.json') throw new Error(`The profile this run used is missing: ${found}. Name one with --profile.`);
    return { file: null, profile: {} };
  }
  const profile = readJson(file);
  if (!named) {
    const set = Object.entries(profile?.lanes ?? {}).flatMap(([lane, config]) => OWNER_ONLY.filter((key) => config?.[key] !== undefined).map((key) => `lanes.${lane}.${key}`));
    if (set.length) throw new Error(`${file} sets ${set.join(', ')}, which can run programs or spend money on this machine. If you trust it, name it yourself: --profile ${JSON.stringify(file)}`);
  }
  return { file, profile };
}
