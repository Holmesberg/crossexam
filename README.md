<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/banner-dark.svg">
  <img src="benchmarks/banner.svg" alt="CrossExam · Agent evaluation" width="100%">
</picture>

# Your agent said it was done. What did it miss?

CrossExam lets **Claude and Codex** investigate the same code independently, challenge a proposed fix and test what actually changed. It saves the original answers before either model sees the other’s work.

The models choose how to investigate. You decide what the software should do. CrossExam keeps the evidence, disagreements and cost visible.

[Try it offline](#five-minutes-to-a-first-result) · [Field study](benchmarks/README.md) · [Replay a repair](benchmarks/repair.md) · [Fix one bug](docs/fix.md) · [CLI reference](docs/reference.md)

## The repair that passed 199 tests and still failed

CrossExam didn’t recognize one form of the message for a five-hour subscription limit. It would have reported an ordinary failure instead of pausing. One model repaired that. The repair passed its three new tests and all **199 existing tests**.

Then a fresh agent, which had not written the repair, tried to break it. It fed the run an ordinary build timeout. The repaired code mistook that for a subscription limit too, and would have paused a run that had simply failed.

A second repair fixed that case. The next challenge found that wall-clock and per-job deadlines still caused the same mistake. A repair can fix the reported bug, keep every old test green and still introduce a new one.

This is why CrossExam runs a fresh challenge after the tests pass. It is **one bug, not a success rate**. A challenge can also miss things: when the models swapped roles, the attacker found nothing in a repair that earlier counterexamples still broke. [Read what each version let through](docs/loop.md#replaying-the-original-quota-trial).

## One bug, two models, six executable checks

A room is booked until three. The next booking starts at three. The calendar reports a conflict, even though its entire test suite passes.

In a live synthetic trial, **Codex** supplied four examples. **Claude** saw one of them and repaired the endpoint comparisons. A fresh Codex session found no counterexample. CrossExam ran all six tests in local Docker and created a branch for human review.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/repair-dark.svg">
  <img src="benchmarks/repair.svg" alt="For adjacent bookings the end is excluded. On a separate check of 18,496 ordered pairs, false conflicts fell from 1,360 to zero." width="100%">
</picture>

After the run, we independently compared occupied time slots for every pair in the grid. You can repeat that check against the captured source. With a local `node:22-alpine` Docker image, run the following command without signing in to either provider.

```sh
npm run replay:fix
```

The completed run used **3,679 reported tokens** and took **45.5 seconds**. An earlier proof stopped on an account event before final usage arrived. One repair shows feasibility. It cannot tell us whether the second opinion was worth its cost.

[Inspect the six cases and usage](benchmarks/repair.md) · [Read the actual files](examples/fix-demo/record.json) · [Preview your own repair](docs/fix.md) · [Known limitations](docs/fix.md#known-limitations)

## How CrossExam works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/process-dark.svg">
  <img src="benchmarks/process.svg" alt="A frozen input produces raw claims. Optional critique or collaboration follows. Independent checks establish the evidence." width="100%">
</picture>

| Question | Where to start |
|---|---|
| Does another agent find different defects? | [Whole-target discovery](docs/hunt.md) and [blind grading](docs/evaluation.md) |
| Can sharing evidence recover a shared miss? | [Paired reinvestigation and the private control](docs/paired-fork.md) |
| Can the agents repair one specific bug? | [Preview the request](docs/fix.md) and [see what sends a repair back](docs/loop.md#challenge-a-repair) |
| Did a rewrite break existing behavior? | [Freeze and rerun the baseline tests](docs/reference.md#preserve) |
| Can a user break the app in a browser? | [Seeded browser journeys](docs/dogfood.md) |
| Does a revision preserve the request? | [Free-form tasks](docs/task.md) and [approval gates](docs/reference.md#how-it-works) |

## Two agents can miss the same bug

Across five investigations of three targets, agents reported **45 distinct verified failure mechanisms**. Two pairs also examined a snapshot containing eight known historical behaviors. One pair rediscovered one. The other found that same behavior and one more.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/field-study-dark.svg">
  <img src="benchmarks/field-study.svg" alt="B1 found control 2. B2 found 2 and 4. The union was 2 of 8. Across three targets, 110 reports yielded 84 verified reports and 45 distinct mechanisms." width="100%">
</picture>

**Where were the six lost?** None appeared in the initial reports. A reviewer restricted to those reports could never recover them. Some historical fixes also changed what the product promised, so overall bug recall remains unknown. [Read the investigation](benchmarks/README.md#what-the-hunters-missed).

**What did review buy?** In the one completed critique run, 18 reviews took eight extra minutes and disputed one uncertain claim. No independently refuted claim reached review. We still need a controlled comparison against another independent attempt.

[Explore the five trials locally](benchmarks/index.html) · [Inspect the anonymous labels](benchmarks/pilot.json) · [Check the arithmetic](benchmarks/pilot.mjs)

## Five minutes to a first result

Use Node.js 20 or newer. After cloning, both commands work offline without installing packages, signing in or starting containers.

```sh
git clone --branch codex/verified-fix https://github.com/Holmesberg/crossexam.git
cd crossexam
npm run benchmark
npm run demo:eval
```

`benchmark` recalculates the study from saved labels. `demo:eval` runs a small pagination example with simulated replies, real fixture checks and twelve scored trials.

Open **`benchmarks/index.html`** locally to filter the study or **`benchmarks/repair.html`** to explore a real model response on a synthetic bug. Both pages work offline.

```console
$ npm run demo:eval
# Selected rows · simulated replies and tokens
sample          recall   precision   lost   recallIfVetoed
independent-2        1         0.5      0             null
critique-2           1         0.5      0                0
scripted-2           0        null      1                0
```

In `critique-2`, the reviewer disputes a real bug. A veto would lose it. In `scripted-2`, a real finding actually gets dropped. [Inspect the fixture and scoring code](examples/eval-demo/demo.mjs).

## Run your own comparison

[Configure the CLIs](docs/reference.md#five-minute-quick-start) first. These commands spend subscription allowance. Use a disposable copy of your target. Keep grading keys, prior results and private files outside the agents’ accessible environment.

```sh
node bin/crossexam.mjs run hunt --strategy independent --cwd app --state results --snapshot
node bin/crossexam.mjs run hunt --strategy critique --cwd app --state results --snapshot
```

Each command starts a fresh pair. To isolate review, compare the second pair’s **own** initial reports with the subset its reviewers supported. The default 12-call budget covers two readers and ten reviews. [Set budgets](docs/reference.md#profile) before larger runs.

A snapshot fingerprint detects changes to covered inputs. It cannot isolate a model from files it can read. [Review the safety limits](docs/reference.md#what-it-doesnt-guarantee) and [study methods](benchmarks/README.md) before drawing conclusions.

[Apache 2.0](LICENSE) · [Changelog](CHANGELOG.md)
