# The calendar that rejected an empty room

[CrossExam](../README.md) / Repair 01 · 24 December 2026 · [Interactive example](repair.html) · [Recorded files](../examples/fix-demo/record.json)

A room is booked from 1 to 3. Someone wants it from 3 to 5. The calendar refuses. Its two existing tests pass, because one checks a real overlap and the other checks a gap. Neither booking in those tests starts exactly when the other ends.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="repair-dark.svg">
  <img src="repair.svg" alt="The two bookings meet at 3. Across 18,496 ordered pairs, the original produced 1,360 false conflicts. The repair produced none." width="100%">
</picture>

## What the agents saw

The [approved behavior](../examples/fix-demo/request.json) covered nonempty half-open intervals with finite integer endpoints, in either order. Both models got the same two committed files. Each turn used a fresh text-only context at high effort. CrossExam observed no participant tool attempts in the completed run.

**Codex** proposed four tests. Before any repair, the controller ran each three times in local Linux Docker. All three observations agreed for each test. **Claude** received the visible reproducer and changed two comparisons.

```diff
- return startA <= endB && startB <= endA;
+ return startA < endB && startB < endA;
```

A **fresh Codex** saw the candidate and Claude’s explanation. It returned no counterexample. CrossExam reran the original suite and the proposed checks, then all six together. It created a local branch containing the checked source and tests without moving the checkout.

| Evidence | Bookings | Expected | Original | Repair |
|---|---|---|---|---|
| Existing | [2, 4) and [3, 6) | Overlap | Pass | Pass |
| Existing | [2, 4) and [5, 6) | Clear | Pass | Pass |
| Visible | [1, 3) and [3, 5) | Clear | Fail | Pass |
| Neighbor | [4, 7) and [6, 9) | Overlap | Pass | Pass |
| Hidden | [8, 11) and [5, 8) | Clear | Fail | Pass |
| Reserve | [−1, 0) and [0, 1) | Clear | Fail | Pass |

## An independent check after the run

We extracted the original and repaired files directly from the two Git revisions and checked the four test sources against the branch. The [replay](../examples/fix-demo/replay.mjs) lists each occupied unit of time and checks whether both bookings contain any of the same units. This gives an independent way to calculate the correct answer for integer endpoints.

There are 136 nonempty intervals with endpoints from −8 through 8. Testing both argument orders, including identical intervals, gives 136 × 136 = **18,496 pairs** for each implementation. The original returned 1,360 false positives. The repaired version returned zero. Both had zero false negatives. The hidden example ending at 11 sits outside this grid and runs separately.

You can check the count by hand. Pick any three distinct endpoints in order. The first two make one booking and the last two make the next. There are 680 ways to choose these endpoints and two orders for the bookings. Every one of those 1,360 pairs touches at a single point.

### Replay with no model calls

Use Node 20 or later and a local Linux Docker engine with the trusted `node:22-alpine` image already available. The command prints a local receipt directory, runs the checks in network-disabled containers and compares the observations to the recorded counts. It never pulls an image.

```sh
npm run replay:fix
```

To explore without Docker, open `benchmarks/repair.html` in a browser after cloning. It illustrates the two formulas and computes the grid locally. The Docker replay executes the saved files.

## What it cost

| Completed invocation | Model | Input | Output | Participant seconds |
|---|---|---:|---:|---:|
| Proof | `gpt-6.3-astra` | 551 | 484 | 11.523 |
| Repair | `claude-fable-5-2` | 1,368 | 432 | 6.838 |
| Challenge | `gpt-6.3-astra` | 765 | 79 | 6.292 |
| **Total** | **Three fresh sessions** | **2,684** | **995** | **24.653** |

The completed run took **45.523 seconds** including preflight, verification and branch creation. The 3,679 provider-reported tokens include 1,366 cache-write tokens in input and 208 reasoning tokens in output. They do not convert directly to a subscription percentage. The subsequent independent replay is separate.

**Interrupted invocation.** The initial proof stopped after 3.597 seconds on an unrecognized Codex account update. The prompt had been sent. No answer or terminal token count arrived, so total consumption across both invocations is unknown. The controller now accepts the routing-ready event only with matching ChatGPT authentication and plan. The owner authorized one fresh attempt.

## How far this goes

One synthetic bug established that the clients, verifier and Git handoff could work together. It cannot estimate the benefit of collaboration, hidden tests or the fresh challenge. The additional enumeration was designed after seeing the repair. The branch was ready for human review. Acceptance was outside the experiment.

The [published implementation](../docs/fix.md) includes further checks added after that run, including stricter stream validation, complete file inventory, unique regression filenames and syntax checks. The saved files were rechecked with the updated verifier. No further participant calls were made.

[Review the design](../docs/loop.md) · [Compare with the quota trial](../docs/loop.md#replaying-the-original-quota-trial) · [Discovery field study](README.md)
