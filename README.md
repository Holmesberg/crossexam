<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/banner-dark.svg">
  <img src="benchmarks/banner.svg" alt="CrossExam · Agent evaluation" width="100%">
</picture>

# Your agent said it was done. What did it miss?

Give coding agents the same code in fresh contexts. CrossExam saves each answer before the agents can influence one another. Compare their discoveries with executable checks, then measure what a second opinion changed.

[Try it offline](#five-minutes-to-a-first-result) · [Field study](benchmarks/README.md) · [Experiment design](docs/study.md) · [CLI reference](docs/reference.md)

## 45 verified failure mechanisms. Six historical behaviors still missed.

Two pairs of agents independently examined a snapshot with eight known historical behaviors. One pair rediscovered one. The other found that same behavior and one more. Some fixes changed the contract, so overall bug recall remains unknown.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/field-study-dark.svg">
  <img src="benchmarks/field-study.svg" alt="B1 found control 2. B2 found 2 and 4. The union was 2 of 8. Across three targets, 110 reports yielded 84 verified reports and 45 distinct mechanisms." width="100%">
</picture>

**Where were the six lost?** None appeared in the initial reports. A reviewer restricted to those reports could never recover them. Command logs from one model show relevant code was returned in both runs. The other model’s file access is unknown. Some historical fixes also changed what the product promised. [Read the limits of this result](benchmarks/README.md#what-the-hunters-missed).

**What did review buy?** In the one completed critique run, 18 reviews took eight extra minutes and disputed one uncertain claim. No independently refuted claim reached review. We still need a controlled comparison against another independent attempt.

[Explore the five trials locally](benchmarks/index.html) · [Inspect the anonymous labels](benchmarks/pilot.json) · [Check the arithmetic](benchmarks/pilot.mjs)

## Five minutes to a first result

Use Node.js 20 or newer. After cloning, both commands work offline without installing packages, signing in or starting containers.

```sh
git clone --branch feat/evaluation-lab https://github.com/Holmesberg/crossexam.git
cd crossexam
npm run benchmark
npm run demo:eval
```

The first command recalculates the study from saved labels. Open `benchmarks/index.html` in your browser to filter the data. The second runs a small pagination example with simulated replies, real fixture checks and twelve scored trials.

```console
$ npm run demo:eval
# Selected rows · simulated replies and tokens
sample          recall   precision   lost   recallIfVetoed
independent-2        1         0.5      0             null
critique-2           1         0.5      0                0
scripted-2           0        null      1                0
```

In `critique-2`, the reviewer disputes a real bug. A veto would lose it. In `scripted-2`, a real finding actually gets dropped. [Inspect the fixture and scoring code](examples/eval-demo/demo.mjs).

## How CrossExam works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="benchmarks/process-dark.svg">
  <img src="benchmarks/process.svg" alt="A frozen input produces raw claims. Optional critique or collaboration follows. Independent checks establish the evidence." width="100%">
</picture>

| Question | Where to start |
|---|---|
| Does another agent find different defects? | [Whole-target discovery](docs/hunt.md) and [blind grading](docs/evaluation.md) |
| Can sharing evidence recover a shared miss? | [Paired reinvestigation and the private control](docs/paired-fork.md) |
| Did a rewrite break existing behavior? | [Freeze and rerun the baseline tests](docs/reference.md#preserve) |
| Can a user break the app in a browser? | [Seeded browser journeys](docs/dogfood.md) |
| Does a revision preserve the request? | [Free-form tasks](docs/task.md) and [approval gates](docs/reference.md#how-it-works) |

## Run your own comparison

[Configure the CLIs](docs/reference.md#five-minute-quick-start) first. These commands spend subscription allowance. Use a disposable copy of your target. Keep grading keys, prior results and private files outside the agents’ accessible environment.

```sh
node bin/crossexam.mjs run hunt --strategy independent --cwd app --state results --snapshot
node bin/crossexam.mjs run hunt --strategy critique --cwd app --state results --snapshot
```

Each command starts a fresh pair. To isolate review, compare the second pair’s **own** initial reports with the subset its reviewers supported. The default 12-call budget covers two readers and ten reviews. [Set budgets](docs/reference.md#profile) before larger runs.

A snapshot fingerprint detects changes to covered inputs. It cannot isolate a model from files it can read. [Review the safety limits](docs/reference.md#what-it-doesnt-guarantee) and [study methods](benchmarks/README.md) before drawing conclusions.

[Apache 2.0](LICENSE) · [Changelog](CHANGELOG.md)
