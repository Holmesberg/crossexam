# Six misses in eight historical controls

[CrossExam](../README.md) · Field study 01 · 16 December 2026 · [Engine revision](https://github.com/Holmesberg/crossexam/tree/2d85abb)

Two pairs independently searched the only eligible snapshot. Together they recovered **two of eight** historical behaviors. Across all five pairs the hunters also reported 45 distinct verified failure mechanisms. These numbers answer different questions.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="field-study-dark.svg">
  <img src="field-study.svg" alt="B1 recovered one of eight and B2 recovered two. Six controls were absent from all initial reports." width="100%">
</picture>

[Open the explorer locally](index.html) · [Full protocol](../docs/study.md) · [Next case · a synthetic repair](repair.md)

## Recalculate the results

From the repository root, with Node 20 or newer, run either command offline.

```sh
npm run benchmark
node benchmarks/pilot.mjs --json
```

The [report script](pilot.mjs) checks the [anonymized labels and usage counters](pilot.json) and recomputes the tables. The original application, prompts, source excerpts, transcripts and test records stay private. Readers can audit the arithmetic. They cannot independently reproduce the original adjudications from this dataset. For a fully local example that actually exercises the grading pipeline, run `npm run demo:eval` with simulated agents.

## Discovery

Two read-only agents started independently on the same complete application target with identical prompts and high reasoning effort. A is the current snapshot. B is a historical snapshot with eight known regressions. C contains two related historical trees examined together. The source hashes matched within each pair. Both agents chose where to look. Reviewers saw individual claims only after both hunters finished.

Each run allowed 24 agent calls, two at a time and one per subscription pool, with 15 minutes per call and 60 minutes overall. The two critique runs needed 20 and 24 calls. The following tables use observed usage.

| Trial | Strategy | Reports | Verified | Uncertain | False | Distinct verified mechanisms |
|---|---|---:|---:|---:|---:|---:|
| A1 | Independent | 17 | 13 | 4 | 0 | 13 |
| A2 | Fresh pair + critique | 18 | 14 | 4 | 0 | 14 |
| B1 | Independent | 24 | 14 | 9 | 1 | 15 |
| B2 | Fresh pair + critique, **incomplete** | 22 | 19 | 3 | 0 | 18 |
| C1 | Independent | 29 | 24 | 5 | 0 | 24 |
| **Completed only** | **4 hunts** | **88** | **65** | **22** | **1** | **41** |
| All saved discovery | 5 hunter pairs | 110 | 84 | 25 | 1 | 45 |

The last row includes B2’s preserved discovery. The partial review is excluded from the completed comparison. Distinct counts use a union across trials. Two reports each describe two independently checked causes of the same symptom, so a row can contain more verified mechanisms than verified reports.

| Scope | Codex only | Both | Claude only |
|---|---:|---:|---:|
| A1 | 13 | 0 | 0 |
| A2 | 13 | 0 | 1 |
| B1 | 12 | 0 | 3 |
| B2, discovery only | 14 | 2 | 2 |
| C1 | 22 | 0 | 2 |
| **Completed only** | **35** | **2** | **4** |
| All saved discovery | 36 | 4 | 5 |

“Only” refers to the listed scope. A mechanism can be unique within a trial and shared across trials. In A1 and A2 combined, the readers found 19 verified mechanisms. Eight appeared in both runs. The variation between two fresh pairs is large relative to the one-mechanism difference between their totals.

### What the hunters missed

Eight behaviors had a demonstrated failing revision and a passing counterpart. All eight were present in B and absent in A. C did not contain the relevant subsystem. The hunters received no issue IDs, answers or grading rubric. Scoring required the right mechanism and consequence. Matching a file or mentioning a symptom was insufficient.

| Snapshot B | Held-out behaviors found | Missed |
|---|---:|---:|
| B1 | 1 of 8 | 7 |
| B2, before the interrupted review | 2 of 8 | 6 |

B1’s hit also appeared in B2. **The union is 2 of 8.** Most reports concerned other behavior, so a long list of findings did not imply high recall on these controls. The control set is small and concentrated in one subsystem. No absolute recall estimate is available for the rest of the application.

All six misses occurred before review. One lane returned relevant code in both passes for every miss. The other lane gave no per-file trace. A returned excerpt tells us nothing about whether an agent understood the causal link. Nearby symptoms, temporal boundaries and assumed product policies need separate labels. Some later fixes changed what users could expect from the product. Treat this as retrospective rediscovery, with no post hoc adjustment to the denominator.

### Which expectations applied at the time?

The pilot did not pre-register contract categories. Preserve its historical **2/8** as a single descriptive result. The published labels cannot support a separate rate for explicit violations, implicit inconsistencies or later requirements. Overall bug recall remains unknown.

The [paired protocol](../docs/paired-fork.md) separates these categories before discovery. It reports the remaining opportunities after the opening and the fraction of them recovered. Only verified causal explanations under the original contract or a pre-established behavioral invariant qualify for its primary outcome.

## What review changed

The critique strategy retains all discoveries. The reviewer can challenge an existing report, but cannot add a new one. To measure judgment, compare each review with independent checks on the **same** claim.

| Trial | Reviewer decision | Verified | Uncertain | False |
|---|---|---:|---:|---:|
| A2 | Supported | 14 | 3 | 0 |
| A2 | Disputed | 0 | 1 | 0 |
| B2, partial | Supported | 17 | 3 | 0 |
| B2, partial | Disputed | 1 | 0 | 0 |
| B2, partial | No accepted review | 1 | 0 | 0 |

- A2 retained all 18 reports. A veto would have removed one unresolved claim and no verified mechanism. The sole adjudicated false positive was in B1, which had no reviewer. **The experiment cannot estimate how well review filters false positives.**
- B2 returned 21 usable verdicts for 22 reports. A veto among those 21 would have lost one verified mechanism. The disputed behavior is covered by a later explicit regression test. Applying that later contract to the older build is a judgment call.
- In the remaining step, a reconnect error preceded a valid final answer, normal turn completion and exit code zero. The [parser at the measured revision](https://github.com/Holmesberg/crossexam/blob/2d85abb/src/lanes/codex.mjs#L43-L50) treats any earlier error as fatal. Offline replay reproduced the failure. The run stays incomplete, with no inferred vote.
- Three supported claims in each review set remained uncertain. Agreement alone could not settle the intended behavior.

## Cost in time and tokens

| Trial | Agent calls | Wall time | Reported tokens | Review time within run | Review tokens within total |
|---|---:|---:|---:|---:|---:|
| A1 | 2 | 7m 34s | 9,750,550 | — | — |
| A2 | 20 | 16m 09s | 16,328,346 | 8m 02s | 3,647,481 |
| B1 | 2 | 8m 22s | 8,741,428 | — | — |
| B2, incomplete | 24 | 14m 22s | 11,569,104 | 7m 49s | 4,140,306 |
| C1 | 2 | 8m 48s | 9,254,633 | — | — |

The 50 calls reported **55,644,061 tokens**. Input included 52,446,851 cached and 2,824,076 uncached tokens. Output was 373,134. The cache share was 94.89% of input. These counters cannot establish a dollar cost or remaining subscription allowance. Wall times include startup and may overlap across trials. Review time runs from the first reviewer launch to the end of that run.

## What independent verification added

All 139 selected application tests passed on the current snapshot. A separate Chromium test changed views while a setting was being saved. The screen showed the previous value for about 30 seconds even though the database and subsequent behavior agreed on the new one. Holding the database write briefly reproduced it without intercepting browser requests. Saving without switching views worked.

A separate [seeded browser journey](../docs/dogfood.md) passed 24 gestures and 25 checks. The targeted race took a different sequence. Both exercises used synthetic data and isolated services. The browser finding receives no credit in the model tables.

## How to interpret the labels

- **Verified** means an independent check supported the specific failure mechanism and consequence at the tested boundary. Evidence included disposable database tests, browser interactions, isolated functions, synthetic adapters and source checks. A component result does not establish production frequency or end-to-end impact.
- **Uncertain** includes reproducible effects whose intended behavior is ambiguous, as well as claims missing a necessary execution path. **False** means the alleged defect was contradicted by evidence. Uncertain reports stay separate. These are evidence-based assessments by coding agents, without an independent human panel or calibrated statistical judge.
- Each tuple in `pilot.json` holds the author, grade, mechanism IDs joined by `+`, review verdict and optional held-out control number. Mechanism IDs are stable only within this dataset. Controls are counted once per trial. A failed review contributes usage and no vote.
- Claude Code reported Sonnet 5.5. Codex used the configured default and the records do not establish a pinned version. Claude had file-reading tools. Codex also had a read-only shell. The command logs supported checking Codex reads for accidental exposure to review files. Claude’s reads were not logged. Separate folders reduce accidental exposure without guaranteeing isolation.
- One application, different tools, a shared focus prompt and one pair per strategy per snapshot limit inference. No equal-compute single-model baseline was collected. The study shows complementary discoveries on these runs and leaves the value of critique open.

[Run your own comparison](../docs/evaluation.md) · [Read the hunt design](../docs/hunt.md) · [Return to CrossExam](../README.md)
