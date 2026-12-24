# CrossExam reference

[Project overview](../README.md) · [Single repair](fix.md) · [Experiment design](study.md) · [Evaluation guide](evaluation.md)

## Try it offline

Clone the branch below and use Node 20 or newer. Both examples run offline without installing packages, starting Docker or signing in.

```sh
git clone --branch codex/verified-fix https://github.com/Holmesberg/crossexam.git
cd crossexam
npm run benchmark
npm run demo:eval
```

`benchmark` recomputes the [field study](../benchmarks/README.md) from 110 anonymized report labels. `demo:eval` runs six strategies twice on a tiny pagination bug with simulated replies. Look at `critique-2`. A reviewer disputes the real bug. Requiring agreement would drop recall from 100% to zero. Keeping the original claim lets the executable check settle it.

## Run your own comparison

After [signing in](#five-minute-quick-start), use a clean copy of your app. Keep the results and private grading cases outside it. Both of these commands start real agents and consume subscription allowance.

```sh
crossexam run hunt --strategy independent --cwd app --state results --snapshot
crossexam run hunt --strategy critique --cwd app --state results --snapshot
```

Both readers get the whole target. The second command starts a fresh pair and adds one cross-review per report. The default budget allows 12 agents, enough for two readers and ten reviews. Set a [profile](#profile) before running a larger study.

To isolate the effect of review, compare **that run’s own** raw claims with the subset its reviewers support. Compare the two independent discovery passes separately. The [evaluation guide](evaluation.md) walks through grading, cost and repeated trials.

For a task with no required answer format, use `crossexam run task --strategy minimal --brief request.md --cwd app --state results`.

## Catch a regression with frozen tests

![A refactor that passes both of its own tests is judged by the tests from before it: one behavior preserved, one regressed, stopped for approval.](preserve-demo.svg)

An agent that changes code often changes the tests with it. Here a "simplified" ledger lost the rule that a retried payment is charged once, and the test that guarded the rule was rewritten to match. Every check was green. `preserve` ran both versions against the tests from *before* the change, named the broken promise and stopped.

Try it with Docker. The demo starts no agents and uses none of your subscription.

```sh
node examples/preserve-demo/demo.mjs
```

The refactor in the demo is scripted to show the failure; it isn't a recording of a model. The comparison is the real workflow in real containers.

## What it catches

| Before you | Run | What stops you |
|---|---|---|
| merge a refactor | [`preserve`](#preserve) | A behavior the old tests promised that the new code no longer keeps |
| act on one model's plan | [`plan`](#five-minute-quick-start) | Holes the other model finds, and points lost when two drafts become one |
| fix a reported bug | [`hunt`](#hunt) | A challenge to the evidence that you can investigate before editing |
| ship a user journey | [`verify`](#verify) | A journey whose tests fail in a sealed copy of the app |
| accept a proposed repair | [`fix`](fix.md) | A regression, a failing example or an unresolved challenge to the approved behavior |

CrossExam uses the Claude Code and Codex command lines you already have. The separate [`crossexam fix` command](fix.md) previews one repair for approval. It has its own subscription checks and Docker requirements. The profiles and resume rules below apply to `crossexam run` workflows.

## How it works

The optional `plan` workflow gives the same brief to both agents separately. Each reviews the other’s answer.

```mermaid
flowchart TD
  B[Your brief] --> C[Claude drafts]
  B --> X[Codex drafts]
  C --> XC["Codex critiques Claude's draft"]
  X --> CC["Claude critiques Codex's draft"]
  XC --> S[Synthesis<br/>drafts labelled only A and B]
  CC --> S
  S --> L[Loss check<br/>the other model lists what was dropped]
  L -->|something was lost| R["Revision, again from A and B"]
  L -->|nothing was lost| G{{Your approval}}
  R --> G
  G --> D[Done]
```

Each step starts in a fresh context. CrossExam saves results on disk so a stopped run can resume.

`preserve` uses no model at all:

```mermaid
flowchart LR
  T[Tests from before the change] --> O[Old code<br/>own container and database]
  T --> N[New code<br/>own container and database]
  O --> K[Compare test by test]
  N --> K
  K -->|same behavior| P[preserved]
  K -->|anything else| G{{Your approval}}
```

## Five-minute quick start

Start in the [checkout above](#try-it-offline) with Node 20 or newer, Claude Code and Codex installed. No configuration file is needed for a basic plan.

```sh
npm link                                          # adds the crossexam command

claude auth login --claudeai
codex login
crossexam lanes                                   # are both signed in?
```

Write what you want in a file, and run it against your project:

```sh
crossexam run plan --brief brief.md --cwd path/to/repo
```

It stops when there is something for you to decide. This is the output with the test suite's fake agents, paths shortened:

```text
Started run 20261214-204524-plan-e066.
Run 20261214-204524-plan-e066: awaiting_approval.
Report: .crossexam/runs/20261214-204524-plan-e066/report.md
Read: .crossexam/runs/20261214-204524-plan-e066/synthesis.md
Read: .crossexam/runs/20261214-204524-plan-e066/loss-check.md
```

Read the plan, then answer in your own words:

```sh
crossexam approve <id> --note "Yes, but do step 3 first"
crossexam resume <id>
```

Both drafts, both critiques, the synthesis and the loss check stay in `.crossexam/runs/<id>/`. `crossexam status last` shows the latest run. A `plan` starts six agents, or seven when something was lost.

Only have one of the two? `--lane codex=host` writes that side's prompts to files for you or another agent to answer with `crossexam submit`. Without `npm link`, use `node bin/crossexam.mjs` wherever this page says `crossexam`. On Windows, crossexam also finds the `codex.exe` that the Codex desktop app installs outside `PATH`.

**What it may spend.** CrossExam removes API keys, custom endpoints and Bedrock or Vertex switches from agent environments by default. It checks for Claude or ChatGPT plan sign-in. A failed, timed-out or truncated Claude sign-in check leaves the lane unavailable. An explicit [profile](#profile) can authorize other sign-ins for `run`. Check extra usage and credit settings on the accounts before starting.

## Results

The [16 December field study](../benchmarks/README.md) covers two live model families and three application snapshots. The earlier engineering checks below were recorded on 14 December, with the offline evaluator rerun on 16 December. Results depend on the build and environment.

### The machinery, with fake agents and planted faults

These runs test crossexam itself. They say nothing about how good the models' answers are.

| What | Command | Result |
|---|---|---|
| Unit and workflow tests | `npm test` | Includes the evaluator, fixture snapshots, browser driver and review strategies |
| Evaluator stress tests | `npm run stress:eval` | 10,000 randomized rounds, 154,665 simulated reports, 49,028 invalid inputs rejected and all 78,125 combinations of the hunt control checked |
| Random faults | `node stress/chaos.mjs 1 300` | 300 of 300 runs finish with every rule intact, on Windows and Linux |
| Hostile input | `node stress/fuzz.mjs` | 3,000 log strings, 2,000 malformed answers, 27 bad commands: no crash, no leaked secret |
| Killed runs | `node stress/crash.mjs` | The run resumes, and no agent keeps running beside its replacement |
| Races | `node stress/crash.mjs` | 12 commands fired at one run record exactly one approval |
| Scale | `node stress/chaos.mjs big` | A hunt with 816 fake agents finishes in about 7 seconds |

The random runs make agents fail, hit usage limits and answer with missing or malformed fields: about 1,500 agents and 290 faults per 300 runs. After each stop the suite checks locks, budgets, agent limits and token totals, and that an edited file needs approval again. One seed reproduces one run.

### Real containers

| What | Command | Result |
|---|---|---|
| `verify` and `preserve` on Docker 29.7.2 | `npm run test:docker` | 13 of 13 checks pass |
| A planted regression | same | Reported as regressed |
| A test process killed after every test passed | same | Not accepted as a pass |
| A container reaching the internet or the host | same | Blocked, while a control container reaches both |

### Real models

| What | Command | Result |
|---|---|---|
| A repository with planted hooks and instructions, opened by Claude | `npm run stress:live` | 0 of 4 hooks ran and the planted `CLAUDE.md` was ignored. Without crossexam's isolation flags all 4 ran. |
| `plan` with real Claude and Codex | `crossexam run plan` | Works, and paused when Codex reached its real weekly limit |
| Two independent hunters and cross-review | `crossexam run hunt --strategy independent` and `--strategy critique` | Both found the two planted defects on one small fixture. A single pair cannot establish an advantage. |
| What did each model contribute? | `npm run benchmark` | [Unique findings, overlap, disputed reports and cost](../benchmarks/README.md) from five pairs of independent readers, including one interrupted review |

The [evaluation guide](evaluation.md) shows how to compare recall, false positives, omissions and cost across repeated trials. A general advantage over giving one model more time remains unproven.

## What it guarantees

- **A fresh context per step.** No agent sees another's reasoning, only its written result.
- **Blind synthesis, checked.** The synthesizer, the loss checker and the reviser get the drafts and critiques as A and B. Which model wrote which is added only after they finish. Agents can still read the disk, so crossexam searches each Codex step's command log for the run's folder and the authored step names, and the report says whether it looked. Claude's command line doesn't log its reads yet, so its steps are reported as not checked.
- **Decisions you can answer with yes.** Each plan ends with numbered questions for you, and each comes with a recommended answer.
- **Resumable.** The engine checks saved output hashes on new runs and repeats changed steps. For small benchmark cases, use `--snapshot` to detect changes in the covered source tree and require a fresh run. Ordinary runs can reuse answers after a source edit. Earlier attempts count towards usage.
- **Budgets.** Defaults allow 12 agents, two in parallel, 30 minutes each and 180 minutes total. Each agent gets at most the remaining run time. Exhausting the total pauses the run as `paused_budget`. A shorter individual timeout can fail a step.
- **Pools.** Each lane has its own allowance pool by default. To share one, set the same `pool` name in an explicit profile. One agent runs per pool unless you change `poolActive` or the pool’s `maxActive`. Set `maxAgents`, `maxMinutes` and `maxTokens` under `budget.pools.<name>`. CrossExam checks caps before dispatch, including host steps, and reserves `agentMinutes` per agent. A running step can cross a token cap before its usage arrives.
- **Usage limits.** A provider limit pauses the run as `paused_limit` and blocks queued steps on that pool. On a failed Claude result, an integer `api_error_status` in the 400–599 range takes precedence. Only 429 indicates a limit. Without a usable status, CrossExam checks error wording such as “You've hit your 5-hour limit”. A build’s execution time limit remains an ordinary error. Wait for the account to reset before using `resume`, which clears the recorded limit and retries unfinished work.
- **Incomplete output.** The process runner stops a command that exceeds the output cap (16 MiB per stream by default). After the command exits, a background process holding an output pipe open for another second triggers a failure.
- **Read boundaries depend on the tools.** Codex can read outside the working directory. Text an agent quotes can reach the other model during review. Use an isolated account for sensitive work and keep private grading material outside the agents’ reach.
- **Read-only by default.** Claude reads and searches files and can't write, run commands or fetch pages. Codex runs in its `read-only` sandbox. Dangerous bypass flags are never passed, and a profile can't add one. Claude loads only your own settings, so a target repository's hooks and project settings (its `CLAUDE.md` included) don't apply; list files agents should read under `context`.
- **Only what agents need.** A command line gets a short list of environment variables, such as `PATH` and its own configuration folder. Other variables, including `DATABASE_URL`, stay behind unless you name them in `passEnv`; API keys never pass. Text that looks like a secret is removed from the logs kept for each step. An agent's answer is kept as written.
- **A human gate.** Approval records the approver's own words and the SHA-256 of every gate file. If a file changes, status names it and the run needs fresh approval. An approval from an earlier version that recorded no hashes must be given again.
- **Host steps.** When a command line isn't signed in, its steps can fall back to `host`. crossexam writes the prompt to a file, and you or another agent answers it with `crossexam submit`. An answer that doesn't fit the format its prompt gives is refused with the reasons, and a submitted answer can be replaced until the run uses it. It is kept even if that command line signs in before the run resumes.
- **One change at a time.** `resume`, `submit` and `approve` lock the run before reading it. Keep state on a filesystem that supports hard links. The next command can reclaim a dead process’s lock even if a previous recovery was interrupted.
- **Exit codes for scripts.** `run` and `resume` exit 0 only when the run is done: 1 means it failed, 3 that it waits for approval, 4 that it waits for a host, and 5 that a budget or usage limit paused it.

## What it doesn't guarantee

- **Preserve catches accidents, not cheating.** See its [threat model](#threat-model).
- **Preserve knows only what the old tests check.** A behavior that no test covered can break without a word.
- **Two models can be wrong together.** Independent labels and executable checks determine accuracy. A good claim can come with a bad reproducer.
- **Hunt doesn't run its witnesses.** A skeptic reads the failing test; nothing executes it yet.
- **Verify doesn't prove that a browser ran.** It checks that the journey's tests pass and that the screenshots are valid images.
- **A killed `verify` or `preserve` run leaves its containers.** Nothing is removed behind your back, so `resume` refuses to continue and prints the commands that clear them.
- **Codex can read your whole disk.** Its read-only sandbox opens any file your account can. Claude reads only the working folder and the folders you add.

## Status

Version 0.1 plus the unreleased changes in the [changelog](../CHANGELOG.md).

Next steps include a larger held-out corpus with repeated trials.

- **Running `hunt`'s witnesses**, and judging the evidence apart from the claim: a faulty witness sends a finding back for a better one instead of refuting it.
- **A verdict on every finding in `plan`:** each critic answers each of the other draft's findings, so that silence can't pass for agreement.
- **The files an agent read in the cache key**, so that editing them reruns the steps that read them.
- **Stronger browser evidence.** The [browser driver](dogfood.md) records repeatable gestures and assertions. A receipt alone cannot prove what a browser displayed.

`npm test` covers the core workflows. Run `npm run stress:eval` for generated grading cases and control checks, `npm run stress` for fault injection, `npm run test:docker` for container checks and `npm run test:browser` for the optional offline Chromium demo.

## Verify

```sh
crossexam run verify --state ./verification-state --profile ./example.verify.json \
  --repo ../example-app --candidate 0a1b2c3 --journey review
crossexam resume <id> --state ./verification-state --profile ./example.verify.json
crossexam status <id> --state ./verification-state
```

`verify` uses Git, tar and local Linux Docker images. Use `--without <commit>` for each ancestor to revert in the archived copy. The app image supplies Node, `tsx`, Chromium and the app's installed dependencies under `/app/node_modules`. Use a local daemon with isolated bridge support and pre-load both images. The run puts the app and PostgreSQL on a private network with no published ports and keeps the receipts outside the app repository.

Register the app's browser test in the profile:

```json
{
  "verify": {
    "image": "example-integration-browser",
    "databaseImage": "postgres:17-alpine",
    "protected": { "paths": ["../production"], "ports": [3000], "prefixes": ["production-"] },
    "journeys": {
      "review": {
        "appDir": ".", "entry": "tests/review-browser.test.ts", "port": 44990,
        "timeoutSeconds": 180, "witnesses": ["consent.png"]
      }
    }
  }
}
```

The test must bind its app server to `127.0.0.1` on `TEST_BROWSER_PORT`, use the supplied `TEST_DATABASE_URL` and write its required screenshots to `TEST_WITNESS_DIR`. It can use `buildWeb: true` to run Vite first. An `adapter` file beside the profile can supply the browser test when the candidate lacks `entry`. An optional `closest` test can leave diagnostic evidence when the browser entry is unavailable. List additional `fixtures` relative to `appDir` to record their individual hashes. Protected paths are resolved from the command's working directory. A profile can scope a path exception to its `stateRoot/runs/<id>` with `{ "path": "…", "allowRun": true }`.

Each attempt keeps its command receipts, redacted output and screenshot hashes. `resume` reuses a matching archived copy and refreshes Docker and browser evidence. If an attempt was interrupted, inspect `in-flight.json` and `resources.json` in the latest attempt. crossexam never removes Docker resources it finds left behind: `resume` stops and prints the commands that remove them. A change to the recorded result makes the run stale.

**A pass doesn't prove that a browser ran.** The candidate's own test writes the screenshots, and crossexam checks only that they are valid PNG files. Open them before relying on the pass.

To run `verify` against your own local Docker daemon, use `npm run test:docker` (opt-in, not part of `npm test`). It builds one small image from a pinned `node` base with `tsx` and `pg` (needs the network once, free), uses `postgres:17-alpine`, and runs the unchanged workflow on a synthetic two-file app. It asserts that the network is internal with `gateway_mode_ipv4=isolated`, that nothing publishes a port, that the container reaches its database by name and cannot reach the internet or the host (with a control on the default network showing both are reachable there), that the root file system is read-only with every capability dropped, that bind mounts and the PNG witness work, that no password reaches the receipts, that resuming reuses the copy, and that a failing journey still removes every resource and keeps valid receipts. It removes only what it created.

## Preserve

```sh
crossexam run preserve --repo ../project --baseline 0a1b2c3 --candidate 4d5e6f7 \
  --pack tests/pack.json --profile ./profile.json --state ./verification-state
```

To check a refactor, put `image`, `databaseImage`, `stateRoot` and `protected` under `preserve` in the profile as for Verify. Keep the state outside the repository. Commit a pack like this before the refactor.

```json
{
  "appDir": ".", "root": "/app", "paths": ["src", "tests"], "frozen": ["tests"],
  "same": ["pnpm-lock.yaml"], "imports": ["tsx"], "tests": ["tests/a.test.ts"],
  "concurrency": 8, "timeoutSeconds": 900, "environment": {}, "databaseArgs": [], "writable": []
}
```

Both commits run the baseline's pack and frozen files at `root`, each with its own database. Files in `same` must match both commits and the image. Paths inside the pack are relative to `appDir`. Containers are read-only apart from `/tmp` and the empty in-memory folders in `writable`. If a program under test writes to its user's home folder, add that folder there as an absolute path. Optional `build` takes a `command` array and an `output` folder. Optional `capabilities` points to a baseline manifest with repository-relative change globs and app-relative test files.

To check stored data, commit a second pack with `"seed": ["node", "src/seed.mjs"]` and only the tests that read old data. Before each side's tests, including reruns, the command runs once in its own container with the baseline's sources and any baseline build output, using `TEST_DATABASE_URL` to fill that run's fresh database. A failed seed stops the run.

Read `preservation.md` for the verdict and `preservation.json` for each test. Changed frozen files are listed even on a clean run. Unresolved changes, flaky results, uncovered capabilities, or a test process whose exit code its results don't explain open the `behavior` gate. Approve in your own words and resume for a fresh comparison. If you resume without answering, a clean comparison of the same commits keeps the gate open and lists what the earlier attempt found. Incomplete results stop the run. No agents start.

### Threat model

| | Caught? |
|---|---|
| A refactor that breaks a tested behavior by accident | Yes |
| Tests weakened, renamed or deleted along with the code | Yes: the candidate's copies are ignored, and the changed files are listed |
| A crash while loading, a process killed for memory, an early exit | Yes: it goes to review |
| A difference that comes and goes | Partly: a file with a regressed, fixed or missing test, or a crash, runs twice more on both sides, and changing results are reported as flaky. A new or skipped test isn't rerun |
| Network access, or writes outside the container's scratch space | Blocked |
| A behavior that no frozen test covers | **No** |
| Code written to fool the test tools, for example by replacing `assert.equal` | **No** |

The last row is there because the frozen tests import the candidate's code into their own process. Use `preserve` on code that might be wrong, not on code that might be hostile, and read the diff for changes that touch test tooling.

## Hunt

Use `--strategy independent` for two readers of the same scope. Choose `--strategy critique` to add a separate assessment of each finding. Both strategies retain all discoveries. The [hunt guide](hunt.md) covers the original six strategies, classifications, slices and controls.

Without a strategy, `hunt` keeps the original scripted behavior for compatibility. It alternates slices between hunters, filters missing witnesses and keeps only skeptic-confirmed claims in the surviving list. Read `raw-findings.json` to see what was found before review.

Smoke controls check diagnosis phrases and whether the skeptic explicitly rejected planted false reports. A text match cannot demonstrate correctness or witness validity. For a benchmark, omit `--control` and use [external grading](evaluation.md).

To try it on two small files with one real defect, run this from the repository folder. It starts up to six low-effort agents on your subscriptions:

```sh
node bin/crossexam.mjs run hunt --strategy scripted --cwd examples/hunt-smoke/target --target . --control examples/hunt-smoke/control.json --profile examples/hunt-smoke/profile.json
```

In a real hunt, keep the control file outside any folder the agents work in, so they can't read the answers. The example doesn't, so it shows that the pipeline works and is not a blind control.

If a command line isn't signed in, route its lane with `--lane claude=host` (or `codex=host`). Each hunter and skeptic step is then written to a prompt file for you or a calling session to answer with `crossexam submit`.

## Coverage

`crossexam coverage <manifest>` reads a capability manifest and prints, for each capability, how it is covered, its status and how many checks it has. It changes nothing and exits non-zero when the manifest is invalid, naming every problem.

```json
{
  "capabilities": [
    {
      "id": "sign-in",
      "name": "Owner signs in",
      "coverage": "executable",
      "status": "intended",
      "checks": [{ "file": "test/sign-in.test.js", "pattern": "signs in" }],
      "paths": ["src/auth/**"],
      "upgradeRisk": "high",
      "dependsOn": []
    },
    { "id": "export", "name": "Export", "coverage": "executable", "status": "known-defect", "issue": "#12", "checks": [{ "file": "test/export.test.js" }], "paths": ["src/export/*.js"], "dependsOn": ["sign-in"] }
  ]
}
```

- `id` and `name` are required, and ids are unique.
- `coverage` is `executable`, `source`, `documentation`, `none` or `unknown`. `executable` needs at least one check.
- `status` is `intended`, `known-defect` or `unverified`. A `known-defect` must also name its `issue`, an id or a URL.
- `checks` is a list of `{ file, pattern? }`: a test file and an optional test-name pattern. `paths` is a list of globs (`**`, `*`, `?`; Windows backslashes are accepted). `upgradeRisk` is `low`, `medium`, `high` or `unknown`. `dependsOn` lists the ids of other capabilities in the same manifest.
- Unknown fields or values, duplicate ids, a `dependsOn` naming a missing id, and a known defect without an issue are all rejected.

Only a capability that is `intended` and has executable checks is shown as declared. A known defect or an unverified capability never is, whatever its checks. `coverage` runs nothing, so declared means only that the manifest names the checks; add `--cwd <app folder>` to fail when one of their files is missing. The report ends with counts by coverage and status. For capabilities whose `paths` match a changed file, `preserve` also checks that each named check matches a preserved test, and it lists changed files that no capability names.

## Profile

CrossExam looks for `crossexam.json` in the working folder. A discovered profile may lower default limits. Raising a limit or setting `bin`, `binArgs`, `allowedTools`, `passEnv`, `pool`, `anySignIn`, `verify` or `preserve` requires a trusted file named with `--profile <file>`. Setting `anySignIn: true` can allow a billable sign-in.

**On resume**, name the trusted profile again to authorize those settings. This is required for every `verify` and `preserve` resume. Without an explicit profile, the limits must also stay within the last run’s caps. Removing a tighter cap counts as raising it. Only use `resume`, `submit` or `approve` with state you trust.

Use JSON numbers. Durations must be positive and representable in milliseconds. Concurrency must be a positive integer. Agent and token counts can be zero to prevent dispatch. Unknown budget fields are rejected.

```json
{
  "owner": "the project's owner",
  "context": ["AGENTS.md"],
  "constraints": ["Never restart the production server."],
  "lanes": {
    "claude": { "effort": "high", "fallback": "host" },
    "codex": { "effort": "high" }
  },
  "budget": {
    "maxAgents": 8, "maxParallel": 2, "agentMinutes": 30, "totalMinutes": 150,
    "pools": { "claude": { "maxAgents": 4, "maxMinutes": 90 } }
  }
}
```

## License

[Apache-2.0](../LICENSE).
