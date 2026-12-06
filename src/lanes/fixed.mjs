import path from 'node:path';
import { findBin, runProcess } from '../util.mjs';

// The workflow builds argv. Child processes receive neither host credentials nor Docker overrides.
export function fixedLane(overrides = {}) {
  return {
    command(tool, args) {
      const [bin, ...prefix] = overrides[tool] ?? [findBin(tool, { PATH: process.env.PATH ?? process.env.Path })];
      if (!bin) throw new Error(`${tool} is required for verification.`);
      return { bin: path.resolve(bin), args: [...prefix, ...args] };
    },
    run(command, { cwd, timeoutMs, env }) {
      const permitted = /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG|LC_ALL)$/i;
      const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => permitted.test(key)));
      return runProcess({ ...command, cwd, timeoutMs, env: { ...host, ...env } });
    },
  };
}
