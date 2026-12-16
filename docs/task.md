# Compare ways of answering the same brief

Use `task` for questions, investigations and proposals where the agent should choose its approach and response format. Every attempt starts in a fresh context with read-only access. A run stores its answers and stops for human approval. It does not apply a change.

```sh
crossexam run task --brief request.md --cwd app --state results --strategy independent
crossexam run task --brief request.md --cwd app --state results --strategy critique
```

Each command starts a new run. Record both run IDs. To see the effect of review on **exactly the same answers**, compare the two raw answers in a single `critique` run with the material available after review in that run. Across runs, even identical prompts can produce different answers.

| Strategy | Fresh calls | What each call sees |
| --- | ---: | --- |
| `single` (default) | 1 | The lead gets the brief with a reminder to check facts and flag uncertainty. |
| `repeat` | 2 | The same lane gets the same request twice. Neither prompt contains the other answer. |
| `independent` | 2 | The lead and the other lane each get the entire request. |
| `critique` | 4 | Both lanes answer independently first. Each then gets a fresh context with the original request and the other answer to assess. |
| `minimal` | 1 | The lead gets the verbatim brief with only the access rules, profile constraints and supplied references. |

`--lead claude` is the default. Use `--lead codex` to switch. The first four strategies use the same initial prompt. Pool and parallelism limits can serialize the calls. To measure differences between models, keep model versions, effort, inputs, tool access and budget allocation comparable. A lane override can route two calls through the same model, and CrossExam cannot independently identify a host responder.

## What the gate covers

- `task.md` shows the request, all answers and any reviews.
- `task.json` contains `strategy`, `lead`, `answers` and `reviews`. Each record includes its step `id`, requested lane `wanted`, actual `lane` and response `text`. A review names its subject in `answerId`. Reviewers cannot suppress a finding or select a winner.
- The engine writes `steps/<id>/output.md` for each completed call before moving on. If the budget stops a run before the reviews, those answers are still available. Resume the same run to continue. Start a new run for a fresh trial.

After reading both gate files, use the run ID in place of `RUN_ID`.

```sh
crossexam approve RUN_ID --state results --note "I reviewed the answers and recorded the open questions."
crossexam resume RUN_ID --state results
```

A human approval records acceptance of those files. Score correctness separately. Keep answer keys and other agents' work outside the evaluated environment. Independent prompts do not provide filesystem isolation. Codex can read files accessible to its account, and the command log checks cover only recorded activity.

## Compare with scripted planning

To benchmark the original planning sequence, use `crossexam run plan --brief request.md --cwd app --state results`. It still makes six calls, or seven when a revision is required. Both the checker and the reviser now get the original brief, even when both drafts omitted a requirement. Read `synthesis.md` and `loss-check.md` together. The latter includes the original brief so that changing the request invalidates approval on a rerun even if all generated answers stay identical.

Add `--recheck-revision` when starting a plan to spend one additional call only if a revision occurs. A fresh checker gets the revised plan, the original brief, the drafts and their critiques. Its prompt excludes the first checker's verdict. Both assessments stay available and any remaining gaps go to the owner. There is no automatic revision loop. Without this flag the report marks a revision as unchecked.
