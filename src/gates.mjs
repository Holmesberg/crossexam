import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './util.mjs';

export function gateHashes(dir, files = []) {
  return Object.fromEntries(files.map((file) => {
    try {
      return [file, sha256(fs.readFileSync(path.join(dir, file)))];
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw error;
      return [file, null];
    }
  }));
}

export function changedGateFiles(dir, gate, files = gate.files ?? []) {
  if (!gate.fileHashes) return gate.status === 'approved' ? [...files] : []; // an approval that names no contents covers none
  const current = gateHashes(dir, files);
  return [...new Set([...Object.keys(gate.fileHashes), ...Object.keys(current)])]
    .filter((file) => gate.fileHashes[file] !== current[file]);
}
