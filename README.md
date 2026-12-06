# crossexam

**Claude and Codex cross-examine each other's plans and findings, on your own subscriptions.**

One model reviewing its own work tends to like it. crossexam gives the same task to Claude Code and the Codex CLI separately and has each critique the other's answer. One of them synthesizes a single result without knowing which draft was whose, and the other checks it for anything lost. Then the run stops for your approval. The plan is a program, not a chat: each step runs in a fresh context, results pass between steps as files on disk, and a run resumes where it stopped.

```text
             brief
        ┌──────┴──────┐
   Claude draft   Codex draft        independent, fresh contexts
        └──┐   ┌──┘
   each critiques the other's draft
           synthesis                 sees the drafts only as A and B
           loss check                the other model lists what was dropped
           revision                  only if something was lost
           ── your approval ──       nothing is implemented before it
```

## Quick start

You need Node 20 or newer and both command lines signed in with your plans: `claude auth login --claudeai` and `codex login`. crossexam removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY` and similar keys from every agent's environment, so a run never bills an API account by accident.

```sh
crossexam lanes                                   # are both signed in?
crossexam run plan --brief brief.md --cwd path/to/repo
crossexam status last                             # the run's report
crossexam approve <id> --note "Yes, but do step 3 first"
crossexam resume <id>
```

The synthesis, both drafts, both critiques and the loss check are kept under `.crossexam/runs/<id>/`.

## What it guarantees

- **A fresh context per step.** No agent sees another's reasoning, only its written result.
- **Blind synthesis.** The synthesizer and the loss checker see the drafts as A and B. Which model wrote which is added only after they finish.
- **Decisions you can answer with yes.** Each plan ends with numbered questions for you, and each comes with a recommended answer.
- **Resumable.** A step whose inputs are unchanged never runs twice. A crash, a budget pause or a gate only stops the run, and `resume` continues it. A changed input reruns every step that depends on it.
- **Budgets.** A profile caps the number of agents, how many run at once, the minutes per agent and the minutes in total. Reaching a cap pauses the run. The report shows the tokens each command line reported, with the cached share apart.
- **Read-only by default.** Claude gets only Read, Grep and Glob. Codex runs in its `read-only` sandbox. Dangerous bypass flags are never passed.
- **A human gate.** Approval is recorded with the approver's own words.
- **Host steps.** When a command line isn't signed in, its steps can fall back to `host`. crossexam writes the prompt to a file, and you or another agent answers it with `crossexam submit`. A submitted answer is kept even if that command line signs in before the run resumes.

## Profile

`crossexam.json` in the working folder, or `--profile <file>`:

```json
{
  "owner": "the project's owner",
  "context": ["AGENTS.md"],
  "constraints": ["Never touch the server on port 4320."],
  "lanes": {
    "claude": { "bin": "claude", "effort": "high", "fallback": "host" },
    "codex": { "bin": "codex", "effort": "high" }
  },
  "budget": { "maxAgents": 8, "maxParallel": 2, "agentMinutes": 30, "totalMinutes": 150 }
}
```

## Status

Version 0.1. The `plan` workflow works. Its tests use fake command lines, so they never spend your plan. Its first live run planned the remaining work of a real application.

Next:
- **`verify`:** tests, then an isolated copy of the running app in a real browser, through normal and adverse paths. Each check leaves a receipt with the command, its raw output and its input hashes.
- **`hunt`:** fresh hunters take slices of the app, alternating models. A skeptic from the other model tries to disprove each finding, and a finding survives only with a failing test or a reproduction. A planted defect is the control: a hunt that misses it fails.
- **Guards in code, for both models:** no writes outside the step's worktree, a scope check of every diff, and no `reset --hard`, `clean` or `branch -D`.
- **`implement`, `repair` and `ship`:** a failing test first and the smallest change, then a pull request built from the receipts.
- **An MCP adapter**, so that an agent can start runs and read reports without carrying the results in its context.

Run the tests with `npm test`.
