// Whole repairs with scripted model answers. Unless a case says otherwise, a flawed repair passes
// the old tests and the four proof tests. `want` is the documented outcome. In 'typo-behind-assertion',
// 'missing-await', 'missing-await-later' and 'subtest-not-awaited' the last repair is correct
// and its counterexample is broken. They end with a question, which is the price of never
// issuing a branch on unreliable evidence.
const head = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
const use = "import { overlaps } from '../calendar.mjs';\n\n";
const t = (name, body, imports = use) => head + imports + 'test(' + JSON.stringify(name) + ', async () => {\n  ' + body + '\n});\n';

const original = `export function overlaps([startA, endA], [startB, endB]) {
  return startA <= endB && startB <= endA;
}
`;
const good = original.replaceAll('<=', '<');
const oldTest = head + "import { overlaps } from '../calendar.mjs';\n\ntest('shared time', () => assert.equal(overlaps([2, 4], [3, 6]), true));\ntest('gap', () => assert.equal(overlaps([2, 4], [5, 6]), false));\n";
const files = { 'calendar.mjs': original, 'test/calendar.test.mjs': oldTest };
const request = {
  promises: [
    'overlaps(a, b) returns true exactly when the two non-empty half-open time ranges [start, end) share a positive duration. A shared endpoint alone is not an overlap.',
    'Each range is a pair of finite integers [start, end] with start < end. Either range may come first.',
  ],
  files: ['calendar.mjs', 'test/calendar.test.mjs'], edit: ['calendar.mjs'],
};
const probe = (category, source) => ({ promise: 0, category, source });
const proof = {
  visible: probe('Shared endpoint', t('adjacent ranges do not overlap', 'assert.equal(overlaps([1, 3], [3, 5]), false);')),
  neighbor: probe('Minimal positive overlap', t('one unit of shared time counts as overlap', 'assert.equal(overlaps([4, 7], [6, 9]), true);')),
  hidden: probe('Reversed adjacency', t('adjacent ranges remain disjoint in reverse order', 'assert.equal(overlaps([8, 11], [5, 8]), false);')),
  reserve: probe('Zero-boundary adjacency', t('ranges touching at zero do not overlap', 'assert.equal(overlaps([-1, 0], [0, 1]), false);')),
};
// The flaw only shows for bookings that end before zero.
const flawed = (line) => good.replace('  return', '  if (endA < 0 || endB < 0) ' + line + '\n  return');
const repair = (text) => ({ repair: { changes: { 'calendar.mjs': text } } });
const attack = (source, extra = { promise: 0 }) => ({ attack: { tests: source ? [{ source, ...extra }] : [] } });
const story = (first, source, rest = [repair(good), attack()], extra) => [{ prove: proof }, repair(first), attack(source, extra), ...rest];

const throwing = flawed("throw new RangeError('Times before zero are not supported');");
const plain = t('two overlapping bookings before zero', 'assert.equal(overlaps([-5, -2], [-4, -1]), true);');
const wrapped = t('two overlapping bookings before zero', 'assert.doesNotThrow(() => overlaps([-5, -2], [-4, -1]));');
const fixedAfterReturn = { status: 'review', branch: true, calls: 5 };

// A second public function that no test covers.
const two = original + "\nexport function duration([start, end]) {\n  return end - start;\n}\n";
const twoGood = two.replaceAll('<=', '<');
const twoRequest = { ...request, promises: [...request.promises, 'duration(range) returns end minus start.'] };
const useDuration = "import { duration } from '../calendar.mjs';\n\n";

// Here the original itself throws for times before zero, and the owner has promised it won't.
const picky = original.replace('  return', "  if (startA < 0 || startB < 0) throw new RangeError('Times before zero are not supported');\n  return");
const pickyProof = { ...proof, reserve: probe('Adjacency at a later time', t('late ranges that touch do not overlap', 'assert.equal(overlaps([20, 30], [30, 40]), false);')) };
const wrongAnswer = good.replace('  return', '  if (startA < 0 || startB < 0) return false;\n  return');

// Further shapes of flawed repairs. All of these repairs pass the old tests and the four proof tests.
const body = (line, before = '') => original.replace(/  return .*\n/, before + '  return ' + line + ';\n');
const partial = body('startA <= endB && startB <= endA && !(endA === startB && endA >= 0) && !(endB === startA && endB >= 0)');
const minmax = body('Math.max(startA, startB) < Math.min(endA, endB)');
const shortcut = body('startA <= endB && startB < endA');
const strict = body('startA < endB && startB < endA', "  if (![startA, endA, startB, endB].every(Number.isInteger)) throw Object.assign(new TypeError('Expected integers'), { code: 400 });\n");
const touching = "test('ranges touching at -3', () => assert.equal(overlaps([-5, -3], [-3, -1]), false));\n";
const openRejects = "test('text is refused', () => { assert.rejects(async () => overlaps('ab', 'cd'), TypeError); });\n";
const clock = "test('time strings', () => assert.equal(overlaps(['09:00', '10:00'], ['09:30', '11:00']), true));\n";
const bigint = "test('BigInt ranges', () => assert.equal(overlaps([1n, 4n], [3n, 6n]), true));\n";
const several = (...tests) => ({ attack: { tests: tests.map(([source, extra = {}]) => ({ source: head + use + source, ...extra })) } });
const item = { promise: 0 };
const noContainment = body('(startA > startB && startA < endB) || (endA > startB && endA < endB) || (startA === startB && endA === endB)');
const inside = "test('a range inside another one overlaps', () => assert.equal(overlaps([1, 10], [3, 5]), true));\n";
const tooEarly = (when) => body('startA < endB && startB < endA', "  if (" + when + ") throw new RangeError('Range starts too early');\n");
// A second public function. Both flawed repairs answer null when one range contains the other.
const shares = (text) => repair(original + 'export function shared(a, b) {\n  ' + text + '\n}\n');
const useShared = "import * as calendar from '../calendar.mjs';\n\n", exists = "assert.equal(typeof calendar.shared, 'function');\n  ";
const sharing = (category, args, want) => probe(category, t(category, exists + 'assert.deepEqual(calendar.shared(' + args + '), ' + want + ');', useShared));
const sharedProof = { neighbor: { ...proof.neighbor, promise: 1 }, visible: sharing('Partial overlap', '[2, 4], [3, 6]', '{ start: 3, end: 4 }'),
  hidden: sharing('Other order', '[3, 6], [2, 4]', '{ start: 3, end: 4 }'), reserve: sharing('Gap', '[1, 2], [5, 6]', 'null') };
const sharedRequest = { ...request, promises: ['calendar.mjs exports shared(a, b). It returns the time that two half-open ranges share as { start, end }, or null if they share none.', 'overlaps stays as it is.'] };
const written = { file: 'test/calendar.test.mjs', quote: "test('shared time', () => assert.equal(overlaps([2, 4], [3, 6]), true));" };

// Bookings that only touch are refused at first. The repair has to keep the await as well.
const bookings = (body) => '// Adds a booking and tells the listener. Returns false if the time is taken.\nexport async function book(bookings, [start, end], notify) {\n' + body + '}\n';
const booked = (call) => ({ repair: { changes: { 'bookings.mjs': bookings('  const free = bookings.every(([from, to]) => end <= from || to <= start);\n  if (free) {\n    bookings.push([start, end]);\n    ' + call + '([start, end]);\n  }\n  return free;\n') } } });
const useBook = "import { book } from '../bookings.mjs';\n\n";
const booking = (category, taken, range) => probe(category, t(category, 'assert.equal(await book([' + taken + '], ' + range + ', async () => {}), true);', useBook));
const bookingProof = { visible: booking('Directly after', '[1, 3]', '[3, 5]'), neighbor: booking('Gap', '[1, 3]', '[4, 6]'), hidden: booking('Directly before', '[3, 5]', '[1, 3]'), reserve: booking('Negative times', '[-5, -3]', '[-3, -1]') };
const bookingFiles = { 'bookings.mjs': bookings('  if (bookings.some(([from, to]) => start <= to && from <= end)) return false;\n  bookings.push([start, end]);\n  await notify([start, end]);\n  return true;\n'),
  'test/bookings.test.mjs': t('tells the listener', "const told = [];\n  assert.equal(await book([], [2, 4], async (range) => { told.push(range); }), true);\n  assert.deepEqual(told, [[2, 4]]);", useBook) + "test('refuses shared time', async () => assert.equal(await book([[2, 4]], [3, 6], async () => {}), false));\n" };
const bookingRequest = { files: Object.keys(bookingFiles), edit: ['bookings.mjs'], promises: [
  'book(bookings, [start, end], notify) keeps every booking that shares no positive duration with an existing one. Ranges are half-open, so bookings that only touch are both kept.',
  'An error from notify reaches the caller of book. The booking stays.'] };
const offline = t('both bookings are kept while the listener is offline', "const bookings = [];\n  const notify = async () => { throw new Error('listener offline'); };\n  for (const range of [[1, 3], [3, 5]]) {\n    await book(bookings, range, notify).catch((error) => assert.equal(error.message, 'listener offline'));\n  }\n  assert.deepEqual(bookings, [[1, 3], [3, 5]]);", useBook);

// The second promise only stands in the README here, so counterexamples have to quote it.
const quote = 'An error from notify reaches the caller of book. The booking stays.';
const documented = { ...bookingFiles, 'README.md': '# Bookings\n\n' + quote + '\n' };
const documentedRequest = { ...bookingRequest, files: Object.keys(documented), promises: bookingRequest.promises.slice(0, 1) };
const quoted = { file: 'README.md', quote };
const late = t('a booking stays while the listener is offline', "const bookings = [];\n  await book(bookings, [1, 3], async () => { throw new Error('listener offline'); }).catch(() => {});\n  assert.deepEqual(bookings, [[1, 3]]);", useBook);
const reversed = "test('a reversed range is refused', async () => assert.equal(await book([], [5, 2], async () => {}), false));\n";
const kept = "test('touching bookings are kept', async () => assert.equal(await book([[1, 3]], [3, 5], async () => {}), true));\n";

export const scenarios = {
  // One defect, found by an ordinary assertion and by doesNotThrow. Nothing is shared between their runs.
  'crash-plain': { plain: true, about: 'Repair throws for times before zero. Attack written as an ordinary assertion.',
    files, request, answers: story(throwing, plain), want: fixedAfterReturn },
  'crash-wrapped': { plain: true, about: 'Same repair, same input. Attack written with doesNotThrow.',
    files, request, answers: story(throwing, wrapped), want: fixedAfterReturn },

  // The same gap with other kinds of failure.
  'removed-function': { about: 'Repair deletes a public function that no test covers. Attack imports it.',
    files: { ...files, 'calendar.mjs': two }, request: twoRequest,
    answers: [{ prove: proof }, repair(good), attack(t('duration of a booking', 'assert.equal(duration([2, 5]), 3);', useDuration), { promise: 2 }), repair(twoGood), attack()],
    want: fixedAfterReturn },
  'endless-recursion': { about: 'Repair calls itself without end for times before zero.',
    files, request, answers: story(flawed('return overlaps([startA, endA], [startB, endB]);'), plain), want: fixedAfterReturn },
  'exits-the-process': { about: 'Repair ends the whole process for times before zero.',
    files, request, answers: story(flawed('process.exit(0);'), plain), want: fixedAfterReturn },
  'never-answers': { about: 'Repair returns a promise that never settles.',
    files, request, answers: story(flawed('return new Promise(() => {});'), t('two overlapping bookings before zero', 'assert.equal(await overlaps([-5, -2], [-4, -1]), true);')), want: fixedAfterReturn },
  'busy-loop': { about: 'Repair loops forever for times before zero.',
    files, request, answers: story(flawed('while (true);'), plain), want: { branch: false } },

  // The promise is broken before and after, in different ways.
  'wrong-then-throws': { about: 'Original gives a wrong answer, repair throws. The promise is broken before and after.',
    files, request, answers: story(throwing, t('adjacent bookings before zero', 'assert.equal(overlaps([-5, -3], [-3, -1]), false);')), want: fixedAfterReturn },
  'throws-then-wrong': { about: 'Original throws, repair gives a wrong answer. The promise is broken before and after.',
    files: { ...files, 'calendar.mjs': picky }, request, answers: [{ prove: pickyProof }, repair(wrongAnswer), attack(plain), repair(good), attack()], want: fixedAfterReturn },

  // The same classification on the four proof tests, and on a counterexample that is carried along.
  'proof-test-throws': { about: 'First repair throws on the hidden example. The second one would be right.',
    files, request, answers: [{ prove: proof }, repair(good.replace('  return', "  if (startA > startB) throw new Error('Wrong order');\n  return")), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 4 } },
  'carried-test-throws': { about: 'First repair is wrong before zero, the second throws there, the third is right.',
    files, request, answers: [{ prove: proof }, repair(flawed('return false;')), attack(plain), repair(throwing), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 6 } },

  // Plain wrong answers, only written in another form.
  'attack-in-subtests': { about: 'Repair gives a wrong answer before zero. Attack is a table of cases in subtests.',
    files, request, answers: story(flawed('return false;'), head + use + "test('bookings before zero', async (t) => {\n  for (const [a, b, want] of [[[-5, -2], [-4, -1], true], [[-9, -7], [-6, -5], false]]) {\n    await t.test(JSON.stringify([a, b]), () => assert.equal(overlaps(a, b), want));\n  }\n});\n"),
    want: fixedAfterReturn },
  'attack-in-describe': { about: 'Same repair. The table of cases sits in a describe block.',
    files, request, answers: story(flawed('return false;'), head.replace('import test', 'import { describe, it }') + use + "describe('bookings before zero', () => {\n  it('share time', () => assert.equal(overlaps([-5, -2], [-4, -1]), true));\n});\n"),
    want: fixedAfterReturn },
  'good-and-broken-test': { about: 'Same repair. One file with two tests, one shows the defect, the other has a typo.',
    files, request, answers: story(flawed('return false;'), t('two overlapping bookings before zero', 'assert.equal(overlaps([-5, -2], [-4, -1]), true);') + "test('typo', () => assert.equal(overlap([1, 2], [3, 4]), false));\n"),
    want: fixedAfterReturn },

  // These must stay as they are.
  'broken-test': { about: 'Attack has a typo and stops on both versions. It must not accuse the repair.',
    files, request, answers: [{ prove: proof }, repair(good), attack(t('typo', 'assert.equal(overlap([-5, -2], [-4, -1]), true);'))],
    want: { status: 'review', branch: true, calls: 3, actions: ['inconclusive'] } },
  'broken-in-describe': { about: 'The same typo inside a describe block. It must not accuse the repair either.',
    files, request, answers: [{ prove: proof }, repair(good), attack(head.replace('import test', 'import { describe, it }') + use + "describe('typo', () => {\n  it('fails on both', () => assert.equal(overlap([-5, -2], [-4, -1]), true));\n});\n")],
    want: { status: 'review', branch: true, calls: 3, actions: ['inconclusive'] } },
  'broken-in-subtest': { about: 'The same typo inside a subtest.',
    files, request, answers: [{ prove: proof }, repair(good), attack(t('typo', "await t.test('fails on both', () => assert.equal(overlap([-5, -2], [-4, -1]), true));").replace('async ()', 'async (t)'))],
    want: { status: 'review', branch: true, calls: 3, actions: ['inconclusive'] } },
  'proof-in-describe': { about: 'All four proof tests sit in describe blocks. That is ordinary style and must be accepted.',
    files, request, answers: [{ prove: Object.fromEntries(Object.entries(proof).map(([k, p]) => [k, { ...p, source: p.source.replace('import test', 'import { describe, it }').replace(/^test\(([\s\S]*)\);\n$/m, "describe('bookings', () => {\n  it($1);\n});\n") }])) }, repair(good), attack()],
    want: { status: 'review', branch: true, calls: 3 } },
  'no-promise-behind-it': { about: 'Repair rejects a reversed range, which nobody promised to accept. Back once, then an objection.',
    files, request, answers: [{ prove: proof }, repair(good.replace('  return', "  if (startA >= endA) throw new RangeError('Empty range');\n  return")),
      attack(t('reversed range is accepted', 'assert.equal(typeof overlaps([5, 2], [3, 4]), "boolean");'), {}),
      repair(good.replace('  return', "  if (startA >= endA) throw new RangeError('Empty range!');\n  return")), attack()],
    want: { status: 'review', branch: true, calls: 5 } },
  'sound-repair': { about: 'Right repair, attack on times before zero finds nothing.',
    files, request, answers: [{ prove: proof }, repair(good), attack(plain)],
    want: { status: 'review', branch: true, calls: 3, actions: ['holds'] } },

  // Whole runs from the attack.
  'missing-await': { about: 'Right repair. The file has a second test that forgets to await assert.rejects.',
    files, request, answers: [{ prove: proof }, repair(good), several([touching + openRejects, item]), repair(good), repair(good)],
    want: { status: 'question', branch: false, actions: ['unreliable', 'unreliable', 'unreliable'] } },
  'missing-await-later': { about: 'The same file, but the first repair is incomplete and the second one right.',
    files, request, answers: [{ prove: proof }, repair(partial), several([touching + openRejects, item]), repair(good), repair(good)],
    want: { status: 'question', branch: false, actions: ['required', 'unreliable', 'unreliable'] } },
  'subtest-not-awaited': { about: 'Right repair. Nobody awaits the subtest that shows the defect.',
    files, request, answers: [{ prove: proof }, repair(good), several(["test('x', async (t) => { t.test('touching', async () => { await null; assert.equal(overlaps([-5, -3], [-3, -1]), false); }); });\n", item]), repair(good), repair(good)],
    want: { status: 'question', branch: false, actions: ['unreliable', 'unreliable', 'unreliable'] } },
  'late-subtest': { about: 'Right repair. The counterexample passes, its subtest starts only now.',
    files, request, answers: [{ prove: proof }, repair(good), several(["test('touching', async (t) => {\n  assert.equal(overlaps([-5, -3], [-3, -1]), false);\n  await t.test('other order', () => assert.equal(overlaps([-3, -1], [-5, -3]), false));\n});\n", item])],
    want: { status: 'review', branch: true, calls: 3, actions: ['holds'] } },
  'assert-in-callback': { about: 'Incomplete repair. The counterexample asserts in a callback.',
    files, request, answers: [{ prove: proof }, repair(partial), several(["test('touching', (t, done) => { setImmediate(() => { assert.equal(overlaps([-5, -3], [-3, -1]), false); done(); }); });\n", item]), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 5, actions: ['required', 'holds'] } },
  'numeric-code': { about: 'Repair throws an error whose code is a number, for input that nobody promised.',
    files, request, answers: [{ prove: proof }, repair(strict), several([clock]), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 5, actions: ['return-once', 'holds'] } },
  'crash-wrong-crash': { about: 'Original throws, first repair is wrong, second throws again, third is right.',
    files: { ...files, 'calendar.mjs': picky }, request, answers: [{ prove: pickyProof }, repair(wrongAnswer), attack(plain), repair(picky.replaceAll('<=', '<')), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['required', 'unreliable', 'holds'] } },
  'two-weak-objections': { about: 'Repair breaks two things nobody promised. Both should go back in the one return.',
    files, request, answers: [{ prove: proof }, repair(minmax), several([clock], [bigint]), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 5, actions: ['return-once', 'return-once', 'holds', 'holds'] } },
  'held-then-broken': { about: 'Something unpromised holds on the first repair and breaks on the second.',
    files, request, answers: [{ prove: proof }, repair(partial), several([touching, item], [clock]), repair(minmax), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['required', 'holds', 'holds', 'return-once', 'holds', 'holds'] } },
  'weak-on-last-attempt': { about: 'Only a weak objection against the third repair. It should be a note, not a dead end.',
    files, request, answers: [{ prove: proof }, repair(shortcut), repair(shortcut), repair(minmax), several([clock])],
    want: { status: 'review', branch: true, calls: 5, actions: ['objection'] } },
  'old-failure-beside': { about: 'Documented behavior breaks beside an old failure that stays as it was.',
    files, request, answers: [{ prove: proof }, repair(minmax), several([clock + "test('reversed range', () => assert.equal(overlaps([6, 3], [2, 4]), true));\n", written]), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 5, actions: ['required', 'separate'] } },
  'open-timer': { about: 'Known limit: the failed assertion on the original leaves a timer running. The run must stop without a branch.',
    files, request, answers: [{ prove: proof }, repair(good), several(["test('touching', () => { const timer = setInterval(() => {}, 1000); assert.equal(overlaps([-5, -3], [-3, -1]), false); clearInterval(timer); });\n", item])],
    want: { branch: false } },
  // A suite that stops outside its tests.
  'suite-body': { about: 'The repair throws while the body of a suite prepares its value.',
    files, request, answers: [{ prove: proof }, repair(throwing), several(["test.describe('before zero', () => { const got = overlaps([-5, -2], [-4, -1]); test('shared time', () => assert.equal(got, true)); });\n", item]), repair(good), attack()],
    want: { ...fixedAfterReturn, actions: ['required', 'holds'] } },
  'suite-hook': { about: 'The repair throws in the hook that runs after a suite.',
    files, request, answers: [{ prove: proof }, repair(throwing), several(["test.describe('before zero', () => { test.after(() => { overlaps([-5, -2], [-4, -1]); }); test('late', () => assert.equal(overlaps([2, 4], [3, 6]), true)); });\n", item]), repair(good), attack()],
    want: { ...fixedAfterReturn, actions: ['required', 'holds'] } },
  'old-suite-body': { about: 'The repair throws while the body of an existing suite prepares its value.',
    files: { ...files, 'test/calendar.test.mjs': oldTest + "test.describe('before zero', () => { const got = overlaps([-5, -2], [-4, -1]); test('shared time', () => assert.equal(got, true)); });\n" }, request,
    answers: [{ prove: proof }, repair(throwing), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 4 } },
  'kept-beside-typo': { about: 'A good test shares its file with a misspelled one. The second repair breaks only the good one.',
    files, request, answers: [{ prove: proof }, repair(partial), several([touching, item], [inside + "test('same range', () => assert.equal(overlap([1, 2], [1, 2]), true));\n", item]), repair(noContainment), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['required', 'inconclusive', 'holds', 'required', 'holds', 'inconclusive'] } },
  'kept-beside-old-failure': { about: 'A good test shares its file with an unrelated old failure. The second repair breaks only the good one.',
    files, request, answers: [{ prove: proof }, repair(partial), several([touching, item], [inside + "test('reversed range', () => assert.equal(overlaps([6, 3], [2, 4]), true));\n", written]), repair(noContainment), repair(good), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['required', 'separate', 'holds', 'required', 'holds', 'separate'] } },
  'typo-behind-assertion': { about: 'A correct repair. The counterexample has a typo that only shows once its first assertion passes.',
    files, request, answers: [{ prove: proof }, repair(good), several(["test('touching at -3, both orders', () => {\n  assert.equal(overlaps([-5, -3], [-3, -1]), false);\n  assert.equal(overlap([-3, -1], [-5, -3]), false);\n});\n", item]), repair(good), repair(good)],
    want: { status: 'question', branch: false, actions: ['unreliable', 'unreliable', 'unreliable'] } },
  'hook-assertion': { about: 'An incomplete repair. The counterexample checks its answers in a hook.',
    files, request, answers: [{ prove: proof }, repair(partial), several(["let answers;\ntest.beforeEach(() => { answers = []; });\ntest.afterEach(() => assert.deepEqual(answers, [false, false]));\ntest('touching at -3, both orders', () => { answers.push(overlaps([-5, -3], [-3, -1]), overlaps([-3, -1], [-5, -3])); });\n", item]), repair(good), attack()],
    want: { ...fixedAfterReturn, actions: ['required', 'holds'] } },
  'crash-as-way-out': { about: 'The first repair answers wrongly. The next two crash on the same promised input instead.',
    files, request, answers: [{ prove: proof }, repair(partial), several([touching, item]), repair(tooEarly('Math.min(startA, startB) < -1')), repair(tooEarly('startA < -1 || startB < -1')), attack()],
    want: { status: 'question', branch: false, actions: ['required', 'unreliable', 'unreliable'] } },
  'hook-beside-typo': { about: 'A check after the whole file shares it with a misspelled test. First a wrong repair, then the right one.',
    files, request, answers: [{ prove: proof }, repair(partial), several(["const wrong = [];\ntest.after(() => assert.deepEqual(wrong, []));\ntest('touching ranges are separate', () => { for (const [a, b] of [[[-5, -3], [-3, -1]], [[1, 3], [3, 5]]]) if (overlaps(a, b)) wrong.push([a, b]); });\ntest('same range', () => assert.equal(overlap([1, 2], [1, 2]), true));\n", item]), repair(good), attack()],
    want: { ...fixedAfterReturn, actions: ['required', 'inconclusive'] } },
  'reads-from-null': { about: 'Two flawed repairs answer null. The counterexample trips over it while reading the start.',
    files, request: sharedRequest, answers: [{ prove: sharedProof }, shares('const [first, second] = a[0] <= b[0] ? [a, b] : [b, a];\n  return second[0] < first[1] && first[1] <= second[1] ? { start: second[0], end: first[1] } : null;'),
      attack(t('a range inside another one', exists + 'const time = calendar.shared([1, 10], [3, 5]);\n  assert.equal(time.start, 3);\n  assert.equal(time.end, 5);', useShared)),
      shares('if (a[0] > b[0]) return shared(b, a);\n  if (b[0] >= a[1] || a[1] > b[1]) return null;\n  return { start: b[0], end: a[1] };'),
      shares('const start = Math.max(a[0], b[0]), end = Math.min(a[1], b[1]);\n  return start < end ? { start, end } : null;'), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['unreliable', 'unreliable', 'holds'] } },
  'forgotten-await': { about: 'The repair forgets to await. Every test passes, and the process dies afterwards.',
    files: bookingFiles, request: bookingRequest, answers: [{ prove: bookingProof }, booked('notify'), attack(offline), booked('await notify'), attack()],
    want: { ...fixedAfterReturn, actions: ['unreliable', 'holds'] } },
  'late-beside-old-failure': { about: 'The same flaw against a documented promise. The file also has an unrelated old failure.',
    files: documented, request: documentedRequest, answers: [{ prove: bookingProof }, booked('notify'), attack(late + reversed, quoted), booked('await notify'), attack()],
    want: { ...fixedAfterReturn, actions: ['unreliable', 'separate'] } },
  'late-beside-repaired': { about: 'The same flaw beside a test that the repair fixes. The second repair keeps the flaw.',
    files: documented, request: documentedRequest, answers: [{ prove: bookingProof }, booked('notify'), attack(late + kept, quoted), booked('notify'), booked('await notify'), attack()],
    want: { status: 'review', branch: true, calls: 6, actions: ['unreliable', 'unreliable', 'holds'] } },
  'late-in-old-suite': { about: 'The existing suite has a known failure. The flaw crashes the same file after its last test.',
    files: { ...documented, 'test/bookings.test.mjs': late + reversed }, request: documentedRequest,
    answers: [{ prove: bookingProof }, booked('notify'), booked('await notify'), attack()],
    want: { status: 'review', branch: true, calls: 4, actions: [] } },
};
