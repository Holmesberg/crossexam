# crossexam

**Claude and Codex cross-examine each other's plans and findings, on your own subscriptions.**

One model reviewing its own work tends to like it. crossexam gives the same task to Claude Code and the Codex CLI separately, has each critique the other's answer, and synthesizes one result. A second agent checks that result for anything lost, and then it stops for your approval. The plan is a program, not a chat: every step runs with a fresh context, results pass between steps as files on disk, and a run resumes where it stopped.

```text
             brief
        ┌──────┴──────┐
   Claude draft   Codex draft        independent, fresh contexts
        └──┐   ┌──┘
   Claude critiques Codex, Codex critiques Claude
           synthesis                 one lane merges, keeping disagreements visible
           loss check                the other lane lists what was dropped
           revision                  only if something was lost
           ── your approval ──       nothing is implemented before it
```

## Quick start

You need Node 20 or newer, and both command lines signed in with your plans: `claude auth login --claudeai` and `codex login`. crossexam removes `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `CODEX_API_KEY` from every agent's environment, so a run never bills an API account by accident.

```sh
crossexam lanes                                   # are both signed in?
crossexam run plan --brief brief.md --cwd path/to/repo
crossexam status last                             # the run's report
crossexam approve <id> --note "Yes, but do step 3 first"
crossexam resume <id>
```

The synthesis, both drafts, both critiques and the loss check are kept under `.crossexam/runs/<id>/`.

## What it guarantees

- **Fresh context per step.** No agent sees another's reasoning, only its written result.
- **Resumable.** A step whose inputs are unchanged is never run twice. A crash, a budget pause or a gate only stops the run, and `resume` continues it. A changed input reruns every step that depends on it.
- **Budgets.** A profile caps the number of agents, how many run at once, the minutes per agent and the minutes in total. Reaching a cap pauses the run.
- **Read-only by default.** Claude gets only Read, Grep and Glob. Codex runs in its `read-only` sandbox. Dangerous bypass flags are never passed.
- **A human gate.** Approval is recorded with the approver's own words.
- **Host steps.** When a command line isn't signed in, its steps can fall back to `host`. crossexam writes the prompt to a file, and you or another agent answers it with `crossexam submit`.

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

Version 0.1. The `plan` workflow works and is tested with fake command lines, so the tests never spend your plan. Planned:
- `verify`: tests, then the running app in a real browser, with receipts;
- `hunt`: fan-out bug hunting by fresh agents, with skeptics from the other model family;
- `repair` and `ship`: pull requests built from the evidence;
- an MCP adapter.

Run the tests with `npm test`.
