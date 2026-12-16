# Compare defect discovery and review

[Experimental exchanges](study.md) add `reinvestigate`, `collaborate` and `private-followup` for whole targets. These keep all original reports.

Use the same target for both agents to measure what a second reader adds. These commands start models on the configured subscriptions. Each invocation creates a new run.

```sh
crossexam run hunt --cwd path/to/repo --target src --strategy independent
crossexam run hunt --cwd path/to/repo --target src --strategy critique
```

| Strategy | Discovery per target | Review |
| --- | --- | --- |
| `single` | One read-only agent | None |
| `repeat` | Same lane twice in separate contexts | None |
| `independent` | Claude and Codex each inspect the same target | None |
| `critique` | Same discovery prompts and step IDs as `independent` | A fresh reviewer from the other lane assesses each claim. All real reports stay visible. |
| `scripted` (default) | Original file slices, alternating lanes | Original witness filter and skeptic veto |
| `minimal` | One read-only agent with the shorter request | None |

Use `--lead codex` or `--lead claude` (default) to select the single or repeated lane or the first lane in the independent pair. The scripted benchmark keeps its original assignment order. The engine's model, effort, permissions, budget, and pool settings still apply. A lane override can send both requests to the same family. Check `answeredBy` and the step records when comparing models. A host answer has no independently established model identity.

For all strategies except `scripted`, the default scope is the whole supplied target set, or the working directory. Agents choose how to explore it. A profile's automatic slice sizes only apply to `scripted`. To set explicit scopes, replace `--target` with `--slices scopes.json` using entries like `[{"name":"billing","paths":["src/ledger","test/ledger"]}]`. In a two-model discovery run both agents see every scope. Use distinct names after lowercasing and replacing punctuation with hyphens.

## Read the evidence

Each hunter's original reply is in its step folder. `raw-findings.json` collects the real claims after discovery and before review. A review that runs out of budget leaves this file intact. A paused run is incomplete. Check the final run state before scoring.

`findings.json` contains the following fields.

- `discovery` lists each requested and answering lane, including those with zero reports.
- `raw` preserves discoveries by ID, including duplicates across models. An ID names a report in that run. The same ordinal in a new run can refer to another defect.
- `classifications` links one assessment to each original ID. A reviewer can support or dispute a claim or leave it unresolved. Without a reviewer, the assessment is `unreviewed`. Missing review evidence or reasons mean `unresolved`. These are opinions.
- A witness is `missing` or `proposed`. Every classification has `executed: false`. Hunt never runs generated source. A correct claim with an invalid reproducer can still match a text control. Use trusted behavioral checks to establish what happened.
- `surviving` and `rejected` preserve the original scripted split. In open strategies `surviving` means retained, including disputed or uncertain claims. Exclude entries marked `planted` from both lists when assessing model discovery. `sameFamily` counts reviewed findings with the same family on both sides.
- The run's `output.findingsHash` records the SHA-256 of the completed report. A hash detects accidental edits when the run metadata is trusted.

To isolate the review effect, grade `raw` and the assessed claims from **one critique run** against identical hidden labels. Compare independent runs separately to estimate discovery variance. Keep reference answers and run state inaccessible to the agents. A fresh context and command log checks do not guarantee filesystem isolation.

## Scope of the smoke control

A control may contain `defects` with case-insensitive diagnosis phrases and an optional exact file scope. The example below uses both forms.

```json
{
  "defects": [
    { "id": "D1", "file": "pager.mjs", "anyOf": ["skips the last", "one fewer"] },
    { "id": "D2", "match": "duplicate charge" }
  ]
}
```

Use exactly one of `match` or `anyOf`. The match searches the title, claim and mechanism. The filename alone cannot satisfy the control. A single report matching multiple defects is ambiguous unless each has a separate unique match. Phrase matching can miss paraphrases and accept wrong diagnoses that use the right words. A passing control measures text matches only. Its report says `measure: "diagnosis-text"` and `witnesses: "unverified"`.

Optional `falseFindings` are complete scripted reports with an extra unique `id`. The reviewer receives them among the real claims. Acceptance fails the control. A reviewer must explicitly reject each false report with a reason and evidence. Unresolved or skipped probes and ambiguous matches produce an inconclusive result unless another check already failed. Both failures and inconclusive checks stop the run with exit code 1 and keep the report. For strategies without a reviewer, supply only positive controls. They never dispatch extra reviewers to satisfy a control.

For comparative benchmarks, omit `--control` and grade all runs against the same external reference. Selecting only runs that already passed a smoke control would bias the comparison. Run `node stress/hunt-controls.mjs` to check all 78,125 combinations in the smoke control stress test without starting models.
