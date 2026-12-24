// Run by the Node test supervisor in the container, not imported by the application.
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import report from '../reporters/node-test.mjs';

async function* bounded(source) {
  let bytes = 0;
  for await (const event of source) {
    const { type, data } = event;
    if (type === 'test:stdout' || type === 'test:stderr') {
      bytes += Buffer.byteLength(data.message);
      if (bytes > 1024 * 1024) process.exit(70);
    }
    const err = data.details?.error;
    if (type === 'test:fail' && err) {
      // A crash or missing import is not proof of a defect. Also distinguish
      // assertions with identical headings but different expected/actual values.
      const cause = err.cause ?? err;
      const detail = inspect([cause.name, cause.code, cause.message, cause.operator, cause.expected, cause.actual],
        { customInspect: false, sorted: true, depth: 10 });
      const signature = createHash('sha256').update(detail).digest('hex');
      yield { type, data: { ...data, details: { ...data.details, error: {
        code: cause.code == null ? err.code : String(cause.code), failureType: err.failureType, exitCode: err.exitCode, signal: err.signal,
        message: signature + ' ' + (cause.message ?? err.message ?? ''),
      } } } };
    } else yield event;
  }
}

export default async function* fixReport(source) {
  yield* report(bounded(source));
}
