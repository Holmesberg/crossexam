# One bug, two investigators, one decision

[CrossExam](../README.md) / Repair design · 24 December 2026 · [Use the command](fix.md) · [See a completed example](../benchmarks/repair.md)

A founder asks for a fix. An investigator turns the request into an observable example. A second investigator can repair the cause, dispute the premise or propose a different design. A fresh reader tries to break the result. CrossExam records what happened when it ran the tests on both revisions. The founder decides whether to ship.

**Restore the approved behavior with the simplest durable repair.** This is the owner's objective. Changing it, accepting a new obligation or choosing between consequential designs belongs to the owner. Line count, agent agreement and a green test suite cannot make those decisions.

## What moves a repair forward

| Decision | Evidence to show | When to stop |
|---|---|---|
| What should happen? | A few plain statements, an exact source revision and a list of files the models will receive | Ask the owner if two promises conflict, a case is ambiguous or an expectation has no support. Silence gives no approval. |
| Is it broken? | A visible reproducer, a passing neighbor and two independently specified examples kept in reserve. Run each three times on the original. | A missing import, flaky result, crash or unrelated red test proves nothing about the claim. Keep the evidence. |
| What should change? | A proposed change and any reasoning the repairer wants to share publicly about the cause or a sturdier design | Allow a reasoned refusal. Ask before committing to a consequential architecture or product choice. |
| Does it hold? | Restore the frozen tests and compare all old outcomes, including existing failures. Check all examples against the candidate. | If evidence is incomplete, keep the run open for inspection. A change in the reason for an old failure matters. |
| What did we miss? | Give a fresh investigator the approved behavior, original files, candidate and public rationale. Run any counterexamples against both versions. | A demonstrated violation can send a repair back. Preserve weaker objections for the owner. |
| What can I review? | One local commit with the exact source and regression tests, the base ID, usage, failed attempts, objections and receipts | Stop at a branch. Never move the owner's checkout, accept, merge, publish or deploy. |

These are evidence boundaries. Each investigator chooses how to reason, where to look within the supplied material and which approaches to discard. Public explanations are welcome. There is no mandatory chain of thought, prescribed reasoning order or confidence vote.

### A request is a contract

For “reschedule this commitment”, preserving the identifier and changing the next reminder may be clear. Moving a dependent commitment is a separate decision. Show that question before implementation. For a new feature, agree on outcomes and scope before slicing any work. Feature automation is deferred.

An example may hide **which input** will be tried. It must never hide **what the user was promised**. Every required check refers to an approved statement. An exact quote proves the words exist. It cannot prove a proposed test interprets them correctly. Either model may challenge a test and bring both interpretations to the owner.

### Repair the cause

Prefer tests through the public behavior. When a CLI reports a quota, the observable fact is that the run pauses. Testing a private regular expression can reward a bigger regular expression. Ask whether the abstraction itself is responsible. Prefer an authoritative structured signal once its meaning and availability are verified. Keep unknown evidence visible. A newly invented provider field is a poor substitute for a documented or observed outcome.

The repairer sees the public reproducer and the same baseline. The other examples are private. On a failed check, give the repairer the relevant promise first, then the category of failing case. When the example itself is disclosed, disclose only that example. The second example fixed at proof time stays sealed. Retain all attempts and test the whole candidate every time. At three failed repairs stop for the owner. A reserve must never be generated after seeing a repair and described as held back.

### Challenge a repair

Start with fresh context. The reviewer can return a counterexample, a concern without a test, a challenge to the interpretation, or nothing. Run executable objections before deciding their effect.

Each test in a file is compared on its own, so a broken one cannot hide another. A failed assertion is a **Fail**. So is anything that stops a test which passed on the original, whether an exception, a missing export, an early exit, a skip or a crash after the last test.

Any other test that has run on some version and then stops or disappears on the candidate is **Unreliable**. The code may crash where it used to answer wrongly, or the test may contain a mistake after the assertion that failed. This demonstrates no defect, but it supports no branch either when an approved promise depends on it. A test that never ran on any version stays **Inconclusive**.

| Original | Candidate | Meaning | Action |
|---|---|---|---|
| Pass | Fail | Approved or independently documented obligation | Return the repair with evidence |
| Pass | Fail | Only evidence is previous behavior | Return once, then keep an open objection |
| Fail | Fail | This item's promise | Return as incomplete |
| Any that ran | Unreliable | This item's promise, or another written one the original kept | Return without calling it a defect. If only this remains after the last attempt, ask the owner. |
| Fail | Same failure | Another documented behavior | Record separately for triage |
| Fail | Different failure | No approved obligation | As for previous behavior |
| Either | Pass | This example holds | Record it and preserve relevant regressions |
| Inconclusive | Any | Invalid test or an untestable doubt | Document the limitation. An interrupted verifier cannot issue a clean verdict. |

Objections that rest only on previous behavior go back together in one return. On the last attempt they stay open objections. Every counterexample stays in the checks on subsequent repairs. The [saved cases](../test/fix-cases/cases.mjs) play these outcomes through the whole controller. Preserve disagreements even after a fix. Separate the issue the test demonstrates from the larger consequence a reviewer inferred.

## Why this design changed

A scratch trial on one five-hour quota message went through two repairs. The first passed the three proposed tests and 199 old tests. A fresh attack demonstrated that an ordinary build timeout would also pause the run. The held-back example stopped a deliberately narrow repair. Only the attack caught that actual regression. The original scratch trial ran outside Docker. The product verifier must use isolation.

| Follow-up on the same bug | What happened | What it cannot establish |
|---|---|---|
| Swap all three roles | The repair passed 199 old tests. Its attacker found nothing. Two earlier counterexamples still failed. | A better attacker. The specification, repair and attack all changed. |
| Nine invented requests | Six prompted one question each. The other reader agreed on 12 of 12 clear statements. | That either reader understood the owner correctly. |
| Ask for an intentionally lazy repair | One hidden check still let the earlier shortcut through. | That hidden tests have no value. |
| Ask for a durable alternative | The repairer suggested structured quota evidence with a fallback. | That the provider emits a particular field at exhaustion. |
| Ask for an outside test | The tests observed run termination and separated the five trial versions. | That every codebase has an equally accessible boundary. |

Each variation was tried once. Model rankings would require controlled repetitions. [The earlier field study](../benchmarks/README.md) also shows why we keep first answers. A reviewer cannot challenge a claim that nobody reported.

### Replaying the original quota trial

We recovered the original tests and changes and ran them against six revisions in network-disabled Docker. The first two columns of checks cover the original classifier and the observable run outcome. Each includes a visible example, a passing control and a withheld example. The two later challenges use five distinct build timeouts. Cells count passing checks.

These cells describe one bug and the cases written for it. **They are not a benchmark.** A different choice of cases would give other totals, and the Stage 1 tests already contained four of the five timeout messages. Read each row for which kind of mistake it let through.

| Version | Classifier | Run outcome | First challenge | Second challenge |
|---|---:|---:|---:|---:|
| Original at `ebd6413` | 1/3 | 1/3 | 2/2 | 3/3 |
| Deliberate shortcut | 2/3 | 2/3 | 2/2 | 2/3 |
| First repair | 3/3 | 3/3 | 0/2 | 0/3 |
| Second repair | 3/3 | 3/3 | 2/2 | 0/3 |
| Swapped-role repair | 3/3 | 3/3 | 2/2 | 0/3 |
| [Stage 1](https://github.com/Holmesberg/crossexam/commit/dc23751435ced821bc1420820b8acc1708a994bd) | 3/3 | 3/3 | 2/2 | 3/3 |

The second repair had looked sufficient. The next challenge showed it could still mistake wall-clock, per-job and five-hour execution deadlines for subscription limits. Those three checks lived in two test files. This is why a fresh challenge earns a separate place alongside hidden examples.

The historical replay used the saved variants and fake CLI fixtures. It did not rerun the full original 199-test suite or exhaust a real account. The scratch records stay private. The public [run-level regression tests](../test/pools.test.mjs) cover these boundaries. The [Docker integration suite](../test/fix-docker.integration.mjs) uses a compact reconstruction to exercise the verifier.

## Measure the contribution

Start with Codex proving and challenging, Claude repairing. Reverse both roles on every fifth item in a series and retain the assignment with the run. This compares whole workflows. To isolate the effect of the attacker, separately authorize two fresh, blind investigations of **the same frozen change**. Neither sees the other's counterexamples.

Record the visible result, neighboring check, each sealed example, original suite and fresh challenges separately, including duplicate catches and misses. Preserve proposed architectural alternatives, owner decisions, elapsed time and provider usage. Count an accepted improvement only after the owner confirms it. A suggested alternative, a failed test and a shipped improvement are different observations. Do not infer a causal contribution from test order.

After each ten accepted items, the proposed maintenance review compares source size, branching, repeated code and repeatedly edited locations against the previous checkpoint. Show worsening trends as cleanup proposals, with examples and costs, for owner review. The owner sets thresholds, objectives and any decision to change verification frequency. A size target alone would recreate the original incentive.

## Build boundary

1. **Reliable execution.** Protect owner budgets, bound child processes, recover run locks and recognize real quota stops.
2. **Independent verification.** Run old and new checks on disposable copies in resource-limited, network-disabled Docker. Require matched controls, complete results and a stable baseline.
3. **One explicit fix.** Bind the approved request to a commit. Use fresh text-only participants. Keep evidence private and produce a local review branch only after the checks and challenge. Try real owner-selected bugs before expanding scope.

**Stop here.** Stages 1–3 are implemented for [small, self-contained Node projects](fix.md). The [calendar run](../benchmarks/repair.md) is a feasibility check. Use a real, owner-selected list before deciding whether to build the following stages.

4. A manually started queue, explicit acceptance against a still-current base, maintenance checkpoints and recovery after interruptions.
5. Scheduled starts, only after a separate founder decision on allowance, review time and operating rules.
6. Opt-in hunting in approved areas, larger features and multiple projects. No empty queue should spend tokens on its own.

## Trust boundaries

No model gets a shell, writable checkout or verifier credentials in the single-item design. Use text in and complete proposed files out. Bind each invocation to the tested client. Keep prior records, credentials, private checks and logs away from the participant. Stop on missing billing evidence, substitutions, incomplete answers and tool attempts. A permission denial is evidence of an attempt.

A sandbox limits consequences. Source and tests sharing a runtime can still deceive each other. A passing example makes a narrow claim about observed behavior in one environment. Keep Windows-only conclusions separate from Linux container evidence. Inspect the change and the tests before taking the branch.
