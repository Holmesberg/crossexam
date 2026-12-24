# Changelog

## Unreleased

### One approved repair

- [`crossexam fix`](docs/fix.md) previews the promised behavior, source revision, file access and roles. Explicit approval starts a bounded subscription run on a small self-contained Node project. A verified proposal becomes a local Git branch for review.
- Each repair starts with a visible example, a passing neighbor and two sealed examples. A fresh investigator challenges the candidate. Docker checks the original and repaired behavior, including changes to existing failure signatures. Every counterexample runs again on later repairs. If it speaks for an approved promise, ran before and then crashes or disappears, it blocks the branch, also when the crash comes after the last test. The report separates such unreliable evidence from a demonstrated defect.
- [Replay the public calendar case](benchmarks/repair.md) without model calls. The interactive example works offline. `npm run replay:fix` runs the saved files in a local Docker image.
- The [repair design](docs/loop.md) explains how the owner resolves conflicting promises and architecture choices. Queueing, scheduling and automatic acceptance remain outside this command.

### Reliability

- Local profiles can tighten budgets. Raising them requires an explicit profile. Name a trusted profile again on resume for privileged settings and Docker workflows.
- Run locks now require a filesystem with hard links. A dead owner or interrupted takeover can be recovered. Stalled output pipes and excessive process output fail the step.
- Failed Claude results can report a structured HTTP status. A five-hour allowance message pauses the affected pool. A build execution deadline remains a failure.

### You need to change something

- **Exit codes.** `run` and `resume` exit 0 only when the run is done: 1 failed, 3 waiting for approval, 4 waiting for a host, 5 paused by a budget or usage limit. `lanes` exits 1 when a command line is unavailable.
- **`verify` and `preserve` need `--profile`.** A `crossexam.json` found in the working folder is no longer enough for them.
- **Owner-only profile settings.** `bin`, `binArgs`, `allowedTools`, `passEnv` and `anySignIn` work only in a profile you name with `--profile`, on `resume` too.
- **Sources and hunt targets** outside the working folder need `--add-dir`. `--target` now resolves against `--cwd`.
- **Old approvals.** An approval recorded without file hashes must be given again.
- **Sign-in.** A command line signed in with anything but a Claude or ChatGPT plan is refused unless the profile sets `anySignIn: true`.
- **Environment.** Agents get a short list of variables. Name any others they need in `passEnv`.
- **Claude's context.** Claude loads only your own settings and reads only the working folder and added folders. A target repository's `CLAUDE.md`, settings and hooks no longer apply; list files to read under `context`.

### Safer

- A target repository can no longer run programs through Claude hooks or a planted `crossexam.json`.
- Text that looks like a secret is removed from the logs kept for each step.
- A profile cannot add a flag that lifts a sandbox, and `model` and `effort` must be plain names.
- On Linux and macOS, stopping crossexam now stops its agents too. If crossexam itself was killed outright, the next `resume` stops any agent it left running, so no step is paid for twice at once.
- `resume`, `submit` and `approve` lock the run first, so two of them cannot overwrite each other.
- When a killed `verify` or `preserve` run left containers behind, `resume` now prints the commands that remove them. It still never removes them itself.

### More honest results

- `preserve` no longer reports "preserved" when a test process ends in a way its results do not explain, and it keeps an unanswered gate open across a clean rerun.
- On Node 22, `preserve` now reports a file that crashes while loading or after its last test, even when one of its tests also failed. The crash was missing from the report, though the run still asked for review.
- `verify` notices an edited result, refuses an export that Git attributes altered, and says that it has not shown a browser ran.
- `coverage` says "declared" instead of "preserved", checks patterns, and with `--cwd` fails on a missing check file.
- Every answer is checked against its whole format. A kept answer that no longer fits is run again instead of stopping every resume.
- `hunt` always sends a finding to the other model family, also when a host answered for the first. Findings judged by the same family after lane routing are marked `sameFamily`.
- A loss check that says "incomplete" but names nothing is no longer reported as "nothing lost".
- A run whose process died shows as `interrupted`.
- A host answer that does not fit its format is refused with the reasons, and a submitted answer can be replaced until the run uses it.

### Faster

- Redacting a log takes time in proportion to its size: about 0.2 seconds per megabyte, where a megabyte of unbroken text would have taken about 27 minutes (estimated from 32 KB taking 1.6 seconds).

### Tested

- `npm run stress`: fuzzing, seeded random fault runs and crash tests.
- `node examples/preserve-demo/demo.mjs`: a refactor that passes its own tests and fails `preserve`.
- The README lists results by kind: fake agents, real containers, real models.

## 0.1

First version: `plan`, `hunt`, `verify`, `preserve`, `coverage`.
