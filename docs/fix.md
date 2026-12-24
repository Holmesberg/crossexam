# Repair one bug with `crossexam fix`

[CrossExam](../README.md) / [Repair design](loop.md) / Single-item guide

Start with a committed Node.js example and a few statements of expected behavior. Preview what both providers will receive. Approve only if the promises and file list are correct. A successful run leaves a **local branch for review**. Your checkout, index and current branch stay in place.

## Preview a bug without model calls

From the CrossExam checkout, use Node.js 20 or newer and Git. Choose a **new** sibling directory for the calendar example. The first command creates a two-file Git repository and commits the example there.

```sh
node examples/fix-demo/setup.mjs ../cx-calendar
node bin/crossexam.mjs fix examples/fix-demo/request.json --repo ../cx-calendar --state ../cx-private --image node:22-alpine
```

The calendar should treat adjacent ranges such as `[1, 3)` and `[3, 5)` as separate. The existing tests cover shared time and a gap. They miss the shared endpoint.

The second command prints a JSON preview. It reads the committed tree and checks Git identity. It runs no target code, starts no containers and sends no prompts. Check the base commit, promises, role assignment, files, editable paths and image. The `approval` digest is specific to this preview.

To see a completed example without spending allowance, run `npm run replay:fix` with a local `node:22-alpine` Docker image. This rechecks the [recorded files](../examples/fix-demo/record.json) and compares both implementations against a separate slot-counting test.

## Write a request

Use the [calendar request](../examples/fix-demo/request.json) as a template. Keep the request and private state outside the target. Point `--repo` at the worktree root. Only committed `HEAD` content participates.

| JSON field | Meaning |
|---|---|
| `promises` | Required plain statements of observable behavior. Resolve conflicting requirements before approving. |
| `files` | Committed paths whose contents both providers may see. Include the relevant source and public tests. |
| `edit` | Existing source files in `files` that may change. Only non-test `.mjs` files are eligible. |
| `verifyOnly` | Optional remaining paths, available to the verifier and omitted from participant source packets. |
| `oldFailures` | Optional exact identities of existing failing tests this repair must turn green. Each string is the compact JSON encoding of `[file, ancestry, name, ordinal]`, with ordinals starting at one. |

List every tracked file exactly once across `files` and `verifyOnly`. Use regular UTF-8 files and repository-relative paths with forward slashes. Links, submodules, dependency trees, sensitive configuration directories and case collisions are unsupported. Limits are 256 KiB for shared files, 8 MiB for the full input tree and 512 KiB per assembled prompt.

Use a self-contained project with Node built-ins and `*.test.mjs` tests. The verifier invokes Node’s test runner directly. There is no dependency installation, database or application service. A Linux result cannot establish Windows-specific behavior.

## Before approving a live run

- Use a trusted local Linux Docker engine and a locally available Node image without declared volumes. CrossExam never pulls it. For an immutable choice, get the ID with `docker image inspect --format '{{.Id}}' node:22-alpine` and use that ID for `--image` in **both** commands. A tag is resolved when verification starts.
- The [participant adapters](../src/fix/participants.mjs) pin Codex CLI `0.180.0-alpha.5.1` with `gpt-6.3-astra` and Claude Code `2.1.350` with `claude-fable-5-2`. Both request high effort. Use the default local sign-ins and make both executables available on PATH.
- Codex must report ordinary ChatGPT subscription usage available and no credit fallback. Claude requires a first-party subscription with spending and extra usage off. Refresh `/usage` in Claude Code shortly before approval. The account-matched session, week and Fable readings must be less than 15 minutes old with time remaining.
- Check allowance headroom yourself. A normal item can use one proof call, up to three repairs and up to three fresh challenges. Each participant process has a five-minute limit. This is a call budget, without a fixed token price.

**Approval sends the promises and shared file contents to the two providers and permits subscription use.** Inspect actual committed files for secrets and private material. Keep sensitive data out of the entire example. Code under test can read files in the verifier, including `verifyOnly` files.

Repeat the preview command with the exact digest in place of `APPROVAL_DIGEST` when you authorize that work.

```sh
node bin/crossexam.mjs fix examples/fix-demo/request.json --repo ../cx-calendar --state ../cx-private --image node:22-alpine --approve APPROVAL_DIGEST
```

A changed request, revision, image argument, state location or item assignment requires a new preview. Each fifth item in the same state reverses the usual roles of Codex proving and challenging and Claude repairing.

## Read the evidence

Each participant receives text in a fresh session without tools. The controller checks client identity and account evidence. Docker runs the proposed code and tests with read-only inputs, isolated networking and resource limits. The models receive no checkout or command line.

1. **Proof.** A visible example, hidden example and reserve must fail by assertion on the original. A neighboring case must pass. Each runs three times. An invalid proof stops the repair.
2. **Repair.** The repairer sees the visible example. CrossExam checks the proposed source against the original tests and all four examples. Unrelated existing failures must keep their original signatures. Missing edits, altered test populations and incomplete runs cannot yield a branch.
3. **Challenge.** A fresh investigator may return up to four counterexamples. CrossExam runs them before and after the repair, repeats them on every later repair and records unresolved objections. A required counterexample must pass before review. A failed assertion demonstrates a defect, and so does a crash in a test that passed on the original. If a test ran on some version and now stops or disappears in any other way, the result is `unreliable`. For an approved promise, or a documented one the original kept, that blocks the branch without calling the repair defective. If nothing else is left after the last attempt, the run ends with a question to you. The final check parses each changed module and runs the combined suite. Passing these checks cannot guarantee that the examples fully express your intent.

The command prints the run ID and directory under `STATE/fixes/ID`. Start with `report.md` for the review and `report.json` for individual attempts, claims and test receipts. Numbered step directories hold participant metadata, redacted event logs and completed exchanges. **Keep this directory private.** Prompts, responses, source and hidden tests can appear in plain text.

| Status | Exit | Next action |
|---|---:|---|
| `preview` | 0 | Review the proposed scope. No model ran. |
| `review` | 0 | Inspect the branch, adopted tests and objections. Decide whether to take the change. |
| `question` | 3 | Resolve the ambiguity, refusal, disputed test, inconclusive proof or unreliable challenge. Preview the revised request. |
| `set-aside` | 3 | Inspect the failed attempts. A limited disclosure may be available. |
| `stopped` | 1 | Inspect the failure and available receipts before authorizing more work. Input errors can also exit before a run exists. |

For `review`, inspect the exact commit with `git -C ../cx-calendar show COMMIT`, substituting the returned commit hash. The local `codex/` branch includes the repair, all four proof tests and required challenges. The hidden examples become visible there. CrossExam does not merge, publish or schedule another item.

## When the hidden case keeps failing

The first failure tells the next repairer which promise failed. The second adds the case category. If all three attempts fail the hidden case and the item is set aside, you may preview one extra attempt.

```sh
node bin/crossexam.mjs fix examples/fix-demo/request.json --repo ../cx-calendar --state ../cx-private --image node:22-alpine --disclose ORIGINAL_FIX_ID
```

Review the original evidence first. Repeat that command with the **new** `--approve` digest to reveal the hidden test to the repairer. The reserve source stays private. The original request, base and resolved image must match. This one-time authorization is consumed when the extra run starts, even if it stops early.

## Known limitations

**Failure messages that change by themselves.** An existing failing test must keep its exact failure signature. A random folder, a time or a line number in its message looks like a changed failure, and CrossExam rejects the repair. This currently rules out CrossExam's own source, because eight of its tests fail in the container with a random temporary folder in the message. Make such tests pass or stabilize their messages first.

**Exact CLI versions.** `fix` accepts only the two versions listed under [Before approving a live run](#before-approving-a-live-run). After an update of either CLI, the run stops at its identity check, before the first prompt. The pin has to be reviewed and changed in the source. There is no compatible range, because account evidence and output formats were checked for these versions only.

**Broken counterexamples.** A typo behind the assertion that failed, or an assertion nobody awaits, can hold back a correct repair and cost all three attempts. The run ends with a question. An approved example with such a mistake ends as `set-aside`.

**What is only noted.** These cases do not block the branch, so read the recorded objections:

- A counterexample that stops on every version, including one that misses its `t.plan`. It never showed anything.
- A counterexample marked `todo` or skipped on every version.
- A promise number returned as text, such as `"0"`. The counterexample counts as previous behavior only.

**Other limits.** A comparison of values containing functions arrives without its assertion and counts as stopped. A test that loops forever or keeps a server or timer open ends the run without a branch. So does code that exits the process early beside tests that have already finished. A repair meant to set the process exit code is sent back unless the counterexample resets it.

**What was tested on which version.** The recorded live calendar run and the quota trial used earlier revisions. The current rules for counterexamples were checked with scripted model answers in real Docker and Git, not with another live run.
