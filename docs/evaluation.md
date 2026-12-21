# Measure what review adds

For matched G/P openings, the primary outcome and communication harms see [paired causal recovery](paired-fork.md). For the optional paired evidence protocol, per-round discovery metrics and the offline study compiler, see [experiment design](study.md).

Start with the [field study](../benchmarks/README.md) for a worked example with live models. Run `npm run benchmark` to calculate discovery overlap, review losses and usage from its anonymized data. That descriptive report keeps incomplete reviews separate. The paired evaluator below requires finished runs.

Run `npm run demo:eval` for an offline example with two trials of each strategy. It creates a temporary suite, simulated agent outputs, independent fixture grades and a report. Trial two deliberately gives the reviewer the wrong answer. Inspect the difference between keeping every claim and requiring reviewer support.

For a real experiment, choose the task, references, permissions and spend limits before running agents. Keep the evaluator and its references outside the agents' readable environment. A separate directory helps prevent accidental disclosure. For a genuinely blind evaluation, keep grading material on a separate machine or use an isolated account. Codex can read beyond its working directory. Do not rely on a prompt to keep the answers secret.

## 1. Collect fresh runs

Start from the same small, disposable checkout. Use a separate state directory. Each invocation starts a new run on your configured subscriptions. Record every run ID, including failures, and alternate execution order between trials.

```sh
crossexam run hunt --cwd fixture --state results --snapshot --strategy independent
crossexam run hunt --cwd fixture --state results --snapshot --strategy critique
```

| Arm | Hunt strategy | Free-form equivalent | Purpose |
| --- | --- | --- | --- |
| A | single | task --strategy single | One reader |
| B | repeat | task --strategy repeat | Two fresh attempts by the same lane |
| C | independent | task --strategy independent | Two readers with identical initial prompts |
| D | critique | task --strategy critique | C plus independent assessments |
| E | scripted | plan | Existing orchestration |
| F | minimal | task --strategy minimal | Shortest request with the same permissions |

[Hunt](hunt.md) needs structured results to index claims. [Task](task.md) accepts arbitrary prose. Pass the same `--brief` to task and plan. Compare those on requirement coverage. Independent evaluation applies to **all** arms. Omit the internal hunt smoke control in this experiment. It can stop a run before scoring. Keep failed and paused runs in the experiment log and report completion separately. The evaluator refuses unfinished samples. An approval pause counts as a complete answer for task and plan. Scoring never grants approval.

For repeatable comparisons use a named `--profile` with pinned models and effort, identical tools, subscription pool limits and total budgets. Rotate the lead when testing one model. A maximum allowance does not guarantee equal spend. Track actual usage. Measure within-run review effects on D's original findings, then use separate C and D runs to measure variation.

### Snapshot scope

`--snapshot` hashes included files in the working folder, including untracked source, plus the brief, explicit scope, sources, context, constraints, owner and control inputs. It checks again after execution and across resumes. A detected change invalidates the trial. Use a fresh run. The digest excludes Git metadata, run state under `.crossexam`, common secrets, build products, dependencies and media. See [the exact exclusions](../src/eval/snapshot.mjs). It cannot detect transient changes between checks or establish what the agent actually read.

Use small source fixtures with no links or special files. Limits are 20,000 entries, depth 64, 8 MiB per file, 1 MiB for slice configuration and 128 MiB per pass. Explicit sources, context, targets and slice paths must be covered under the working directory. Omit `--add-dir`. Keep custom state outside that directory.

## 2. Create a private suite

Paths are relative to the suite file. Replace each run directory with the one printed by the CLI. Use the same positive integer trial number for paired observations. Optional sample field `arm` overrides the strategy as a grouping name, for example to name two model versions. Never reuse a run as another observation.

```json
{
  "version": 1,
  "cases": [{
    "id": "pagination",
    "target": "fixture revision 1",
    "defects": [{"id":"D1","rubric":"A full page loses its last product because the exclusive slice end is one too small."}]
  }],
  "samples": [
    {"id":"case01","case":"pagination","trial":1,"run":"results/runs/RUN_C","grade":"01.json"},
    {"id":"case02","case":"pagination","trial":1,"run":"results/runs/RUN_D","grade":"02.json"}
  ],
  "comparison": {"baseline":"independent","candidate":"critique","metric":"recall","selection":"supported"}
}
```

For a clean control use `"defects":[]`. For task or plan replace `defects` with a nonempty `requirements` array of the same shape. Include known positives, clean counterparts, equivalent phrasings, plausible wrong claims about the same file and genuinely ambiguous cases. A reference id describes one independently checkable behavior. Keep it stable across runs.

## 3. Grade independently

```sh
crossexam packet suite.json case01
crossexam packet suite.json case02
```

Each command prints the rubric, content and a blank `grade` object. Save the filled **grade object alone** in the named grade file. The packet omits strategy, identities, run paths and hunt verdicts. The text and its order may still give clues. Use a separate reviewer or a trusted executable check. Treat model text as untrusted data. Never run a proposed witness on the host. Use a disposable sandbox, only after review, with no secrets and restricted networking.

- Keep `digest` unchanged. It binds the grade to the content and reference. The evaluator also checks hashes of the result artifacts against trusted run metadata.
- Use `by` equal to `human`, `oracle` for an external check, or `judge` for a calibrated external model. Every label needs a nonempty `evidence` string. Record the observation or a receipt reference.
- For each hunt claim set `verdict` to the corresponding defect id, `false` or `unknown`. Review unlisted real issues before expanding the reference and rescoring. Set `witness` to `missing`, `untested`, `valid` or `invalid`. A proposed test should fail for the expected reason on the broken fixture and pass on the corrected one. A syntax error on both is invalid. Evidence quality and claim correctness are separate.
- For each requirement set `before` and `verdict` to `met`, `missed` or `unknown`. Grade the original answers together first, then the final synthesis for plan or the answers plus reviews for task. If there is no review or synthesis, the grades must agree.

For an external model judge, record a versioned identifier in the grade's `judge` field. Include a suite-level `calibration` object like the following with real, independent outcomes. The two entries illustrate the format. Use a substantially larger held-out set before trusting the result.

```json
{
  "id": "reviewer-v1",
  "minimum": 0.9,
  "examples": [
    {"id":"heldout-positive","expected":true,"actual":true},
    {"id":"heldout-negative","expected":false,"actual":false}
  ]
}
```

The declared minimum applies separately to sensitivity and specificity. An abstention (`null`) misses the example. Both classes must be present. A model judge cannot attest to witness execution. The evaluator checks calibration arithmetic and identifier separation. The operator remains responsible for label quality, actual separation, judge identity and provenance of receipts.

## 4. Inspect and compare

```sh
crossexam eval suite.json > report.json
```

No model calls occur during packet creation or scoring. Keep the versioned suite, grade files and runs to reproduce the report. Use only trusted state. Hashes catch accidental changes and cannot authenticate a maliciously rewritten run.

- `raw` scores every real discovery. Top-level metrics cover the retained claims. `supportedOnly` shows what a strict veto would have kept, with `lost` listing distinct true defects that disappear. `discovery` identifies the defects found uniquely by each pass.
- Recall counts distinct known defects. Precision is conservative. Each distinct true defect earns one credit. Each false or unresolved report counts against it. Duplicate true reports add no credit. Empty denominators yield `null`.
- `reproducerValidity` uses only validated proposals. Check missing and untested counts too. `reproducedRecall` is the fraction of reference defects found with a valid reproducer. For prose, `requirements` is the fraction of requirements met.
- History separates cases and arms. Standard deviation needs at least two trials. Time includes `wallMs` from creation through last update, including pauses, and `activeMs` in engine execution. Token totals include cached input and earlier attempts. When telemetry is missing, `tokens` is null and `knownTokens` gives the reported portion. Tokens across providers do not imply equal costs.
- Optional `comparison` pairs by case and trial. Candidate minus baseline is positive for improvement in recall, precision, reproducedRecall, reproducerValidity or requirements. The default selection is `retained`. With `supported`, a reviewed hunt uses only supported claims and an unreviewed hunt uses its raw discoveries.
- Reporting is the default. Add `"maxDrop":0.05` to the comparison for a five-percentage-point per-pair gate. Any larger loss, undefined metric, missing input snapshot or differing recorded agent settings or budgets fails it. Mismatched snapshots, reused runs, unpaired observations, malformed data and stale grades are errors. Both errors and failed gates exit 1. A pass only applies to that metric and these cases.

Run `npm run stress:eval` for randomized grading tests and exhaustive smoke controls. To replay a particular stress run use `node stress/eval.mjs 7361 25000`. Run `npm run test:browser` with Playwright and Chromium installed for the separate [browser experiment](dogfood.md).
