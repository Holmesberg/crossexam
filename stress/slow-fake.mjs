// A fake command line that takes a while: node slow-fake.mjs <marker file> <ms> <real fake> ...args
import fs from 'node:fs'; import { pathToFileURL } from 'node:url';
const [marker, ms, real, ...rest] = process.argv.slice(2);
if (!['auth', 'login'].includes(rest[0])) {
  fs.appendFileSync(marker, `start ${process.pid}\n`);
  await new Promise((resolve) => setTimeout(resolve, Number(ms)));
  fs.appendFileSync(marker, `end ${process.pid}\n`);
}
process.argv = [process.argv[0], real, ...rest];
await import(pathToFileURL(real).href);
