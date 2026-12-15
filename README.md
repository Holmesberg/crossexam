# crossexam

**Your AI's refactor passes its own tests. crossexam shows you what it broke.**

![A refactor that passes both of its own tests is judged by the tests from before it: one behavior preserved, one regressed, stopped for approval.](docs/preserve-demo.svg)

An agent that changes code often changes the tests with it. Here a "simplified" ledger lost the rule that a retried payment is charged once, and the test that guarded the rule was rewritten to match. Every check was green. `preserve` ran both versions against the tests from *before* the change, named the broken promise and stopped.

Try it yourself. It needs Docker, starts no agents and uses none of your subscription:

```sh
node examples/preserve-demo/demo.mjs
```

The refactor in the demo is scripted to show the failure; it isn't a recording of a model. The comparison is the real workflow in real containers.

## What it catches

| Before you | Run | What stops you |
|---|---|---|
| merge a refactor | [`preserve`](#preserve) | A behavior the old tests promised that the new code no longer keeps |
| act on one model's plan | [`plan`](#five-minute-quick-start) | Holes the other model finds, and points lost when two drafts become one |
| fix a reported bug | [`hunt`](#hunt) | A finding the other model family could disprove |
| ship a user journey | [`verify`](#verify) | A journey whose tests fail in a sealed copy of the app |

crossexam runs the Claude Code and Codex command lines you already have, on the plans you already pay for. It has no dependencies.

## How it works

One model reviewing its own work tends to like it. `plan` gives the same task to both, separately, and makes each attack the other's answer.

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

The plan is a program, not a chat. Each step runs in a fresh context, results pass between steps as files on disk, and a stopped run resumes where it was.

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

You need Node 20 or newer, and both command lines signed in with your Claude and ChatGPT plans. No configuration file is needed.

```sh
git clone https://github.com/Holmesberg/crossexam.git
cd crossexam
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

**What it may spend.** crossexam removes API keys, custom endpoints and Bedrock or Vertex switches from every agent's environment, along with GitHub tokens. A command line signed in with anything but a Claude or ChatGPT plan is refused, because its use may be billed.

## Results

Measured on 14 December 2026. Each row names the command that produced it.

### The machinery, with fake agents and planted faults

These runs test crossexam itself. They say nothing about how good the models' answers are.

| What | Command | Result |
|---|---|---|
| Unit and workflow tests | `npm test` | Every test passes on Windows (Node 20) and Alpine Linux (Node 20, 22 and 24) |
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
| `hunt` with real models | | **Not run yet** |
| Are two models better than one? | | **Not measured yet** |

There is no benchmark yet that shows cross-examination beats one model working twice as long. Until there is, treat it as a second opinion, not a proven improvement.

## What it guarantees

- **A fresh context per step.** No agent sees another's reasoning, only its written result.
- **Blind synthesis, checked.** The synthesizer, the loss checker and the reviser get the drafts and critiques as A and B. Which model wrote which is added only after they finish. Agents can still read the disk, so crossexam searches each Codex step's command log for the run's folder and the authored step names, and the report says whether it looked. Claude's command line doesn't log its reads yet, so its steps are reported as not checked.
- **Decisions you can answer with yes.** Each plan ends with numbered questions for you, and each comes with a recommended answer.
- **Resumable.** A step reruns only if it failed or its prompt, schema, lane settings or folders changed. Editing a file an agent read doesn't rerun it yet. A crash, a budget pause or a gate only stops the run, and `resume` continues it. At a gate, `resume` reruns only the changed steps and stops there again. Earlier attempts keep their files, and their tokens count in the totals.
- **Budgets.** A profile caps the number of agents, how many run at once, the minutes per agent and the minutes in total. Reaching a cap pauses the run. The report shows the tokens each command line reported, with the cached share apart.
- **Pools.** A pool is one account's allowance, by default one per lane; give lanes the same `pool` name to share one. `budget.pools.<name>` can set `maxAgents`, `maxMinutes` (reserved before a step starts, at `agentMinutes` each) and `maxTokens`. Only one agent per pool is active at a time (`poolActive`, or `maxActive` per pool). The checks run before dispatch, for host steps too, and the report lists each pool's agents, time and tokens. If a command line reports a usage limit, the run pauses as `paused_limit`, steps queued on that pool never launch, and `resume` continues after the limit resets, reusing finished steps. Usage-limit messages are recognised by their wording, so a new wording would show as an ordinary failure.
- **Read-only is only partly confined.** No agent can change anything. Claude reads only the working folder and the folders you add with `--add-dir`. Codex's read-only sandbox can still open any file your account can read, and what an agent quotes goes into the next step's prompt for the other model. Don't point crossexam at a repository you don't trust while secrets sit in readable files.
- **Read-only by default.** Claude reads and searches files and can't write, run commands or fetch pages. Codex runs in its `read-only` sandbox. Dangerous bypass flags are never passed, and a profile can't add one. Claude loads only your own settings, so a target repository's hooks and project settings (its `CLAUDE.md` included) don't apply; list files agents should read under `context`.
- **Only what agents need.** A command line gets a short list of environment variables, such as `PATH` and its own configuration folder. Other variables, including `DATABASE_URL`, stay behind unless you name them in `passEnv`; API keys never pass. Text that looks like a secret is removed from the logs kept for each step. An agent's answer is kept as written.
- **A human gate.** Approval records the approver's own words and the SHA-256 of every gate file. If a file changes, status names it and the run needs fresh approval. An approval from an earlier version that recorded no hashes must be given again.
- **Host steps.** When a command line isn't signed in, its steps can fall back to `host`. crossexam writes the prompt to a file, and you or another agent answers it with `crossexam submit`. An answer that doesn't fit the format its prompt gives is refused with the reasons, and a submitted answer can be replaced until the run uses it. It is kept even if that command line signs in before the run resumes.
- **One change at a time.** `resume`, `submit` and `approve` lock the run first, so two of them can't overwrite each other.
- **Exit codes for scripts.** `run` and `resume` exit 0 only when the run is done: 1 means it failed, 3 that it waits for approval, 4 that it waits for a host, and 5 that a budget or usage limit paused it.

## What it doesn't guarantee

- **Preserve catches accidents, not cheating.** See its [threat model](#threat-model).
- **Preserve knows only what the old tests check.** A behavior that no test covered can break without a word.
- **Two models can be wrong together.** Agreement isn't proof, and a finding whose evidence was faulty isn't thereby false: `hunt` rejects it, but the defect may still be real.
- **Hunt doesn't run its witnesses.** A skeptic reads the failing test; nothing executes it yet.
- **Verify doesn't prove that a browser ran.** It checks that the journey's tests pass and that the screenshots are valid images.
- **A killed `verify` or `preserve` run leaves its containers.** Nothing is removed behind your back, so `resume` refuses to continue and prints the commands that clear them.
- **Codex can read your whole disk.** Its read-only sandbox opens any file your account can. Claude reads only the working folder and the folders you add.

## Status

Version 0.1 plus the unreleased changes in the [changelog](CHANGELOG.md).

Next:
- **A benchmark that can show crossexam isn't worth it:** one model, the same model twice, two models, with and without critique, with and without running the witness.
- **Running `hunt`'s witnesses**, and judging the evidence apart from the claim: a faulty witness sends a finding back for a better one instead of refuting it.
- **A verdict on every finding in `plan`:** each critic answers each of the other draft's findings, so that silence can't pass for agreement.
- **The files an agent read in the cache key**, so that editing them reruns the steps that read them.
- **Real browser evidence for `verify`.**

`npm test` runs the tests, `npm run stress` the fault, fuzz and crash suites, and `npm run test:docker` the container checks.

## Verify

```sh
crossexam run verify --state ./verification-state --profile ./example.verify.json \
  --repo ../example-app --candidate 0a1b2c3 --journey review
crossexam resume <id> --state ./verification-state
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

```sh
crossexam run hunt --target src --control control.json --cwd path/to/repo
crossexam status <id>        # then read .crossexam/runs/<id>/findings.json
```

`hunt` splits the target into slices of at most `hunt.sliceFiles` files (default 10) or `hunt.sliceBytes` bytes (default 120 000), in path order. Pass your own `--slices slices.json` (`[{"name": "billing", "paths": ["src/billing"]}]`) to choose them. A fresh read-only hunter takes each slice, alternating Claude and Codex. A hunter cannot write files, so it returns its findings in its final message. Each finding is a claim, the file and lines, the mechanism in the code and a witness: the source of a failing test, or exact browser steps. A finding with no witness is rejected without spending a skeptic on it.

Each remaining finding goes to a fresh skeptic from the other model family, whose job is to disprove it. Only findings the skeptic confirms survive. If you route one command line to the other, the same family ends up on both sides; such findings are marked `sameFamily` and counted in the summary. `findings.json` lists the surviving and rejected findings, each with the skeptic's reason. Hunt never runs a witness; running it is the next step.

The control file proves the hunt can find something and can refuse something:

```json
{
  "defects": [{ "id": "D1", "match": "off-by-one" }],
  "falseFindings": [{ "id": "F1", "title": "…", "claim": "…", "file": "…", "lines": "1", "mechanism": "…", "severity": "important",
                      "witness": { "kind": "failing-test", "content": "…" } }]
}
```

You plant each `defects` entry in the target yourself. It counts as found when a surviving finding contains its `match` text. Each `falseFindings` entry goes to a skeptic mixed in with the real findings; if a skeptic confirms it, or no survivor matches a planted defect, the run fails and `findings.json` says which. Without `--control` the run finishes but records the control as "not run", and nothing shows that it can find a known defect.

To try it on two small files with one real defect, run this from the repository folder. It starts up to six low-effort agents on your subscriptions:

```sh
node bin/crossexam.mjs run hunt --cwd examples/hunt-smoke/target --target examples/hunt-smoke/target --control examples/hunt-smoke/control.json --profile examples/hunt-smoke/profile.json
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

`crossexam.json` in the working folder, or `--profile <file>`. A file that crossexam merely finds in the folder can't choose what runs or who pays: `bin`, `binArgs`, `allowedTools`, `passEnv` and `anySignIn` work only when you name the file with `--profile`, on `resume` too. `verify` and `preserve` always need `--profile`, because the profile picks their Docker images and protected resources. `resume`, `submit` and `approve` trust the state folder, so don't continue a run that arrived with someone else's repository. `anySignIn: true` accepts a sign-in that isn't a Claude or ChatGPT plan, such as an API key, whose use may be billed.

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

[Apache-2.0](LICENSE).
