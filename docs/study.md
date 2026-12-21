# Can communication recover missed defects?

[Overview](../README.md) · [Field study](../benchmarks/README.md) · [Hunt](hunt.md) · [Scoring](evaluation.md)

**Status · Proposed experiment.** Exchange modes and offline study tools are experimental. The historical field study contains no collaborative trials.

The original study shows why raw report counts are a poor success criterion. The hunters found many things outside the eight controls, and missed six controls before any reviewer saw a claim. A review restricted to checking existing claims cannot increase discovery recall. Its useful outcomes are better triage, improved evidence and fewer false alarms. Measure the cost of discarded true claims alongside those benefits.

## Design

The first comparison is the [paired G/P protocol](paired-fork.md). Seal a single pair of independent openings per target. Give each lane its own record in P and both records in G. Use four fresh follow-up processes in counterbalanced arm order. The two arms share their opening observations and costs. One failure plus its clean counterpart takes 12 calls if all stages complete.

```mermaid
flowchart LR
  X[One frozen target] --> A[Independent A]
  X --> B[Independent B]
  A --> R[Seal both answers]
  B --> R
  R --> P[Private follow-up]
  R --> G[Shared follow-up]
  G --> Q[Blind causal grading]
  P --> Q
  O[Separate probes and controls] --> Q
  Q --> H[Paired recovery and usage]
```

The broader matrix remains available for later studies. Ordinary strategy invocations have fresh openings. They cannot substitute for the paired fork. Give both models the complete, same byte-for-byte target and objective in A–H and P. Arm I retains the historical slicing, instruction and filtering bundle. It estimates the whole workflow's effect.

| Arm | Hunt strategy | What changes |
|---|---|---|
| A | `single --lead codex` | Model A alone |
| B | `single --lead claude` | Model B alone |
| C | `repeat --lead codex` | Two independent A contexts |
| D | `repeat --lead claude` | Two independent B contexts |
| E | `independent` | Independent A and B |
| F | `critique` | Fresh E, then one assessment per claim |
| G | `reinvestigate --rounds 1` | Full private passes, then a simultaneous second pass with both records |
| H | `collaborate --rounds 3` | Independent opening notes, then up to three alternating two-way exchanges |
| I | `scripted` | Original alternating slices, witness filter and skeptic |
| P | `private-followup --rounds 1` | Same number of opportunities as G, only one's own record visible |

**Primary outcome · G minus P in pre-registered causal recovery.** Divide each arm's gain in verified eligible controls by the same number missed by both opening records. Flag zero remaining opportunities and leave recovery undefined. Report absolute gains, final recall, independently verified additional discoveries and [communication harms](paired-fork.md#registered-secondary-outcomes) separately. Keep retrospective requirements and cases of unknown intent outside the primary denominator.

**Other contrasts.** Compare E with both C and D for diversity. Compare each repeated attempt with its single-model baseline. Pick the strongest single model on disjoint development cases, freeze the choice and publish results for both. For F measure veto and ranking effects on its own identical raw claims, including unresolved votes. Compare H with a duration- and turn-matched private sensitivity arm before attributing a change to communication. P with three rounds still lacks H's alternating order and shorter opening, so this sensitivity comparison is exploratory. A solo budget-matched baseline gets the same aggregate time ceiling as the team, in addition to natural-cost trials.

## Exchange protocol

`--strategy` is a hunt option. Add `--snapshot` and keep `--state` outside the target. Exchanges require the whole target. `--rounds` accepts 1–12. Existing defaults remain unchanged. Each follow-up is a fresh process with the target, original objective and permitted public record. H exchanges at turn boundaries. No in-process streaming or access to another agent's private reasoning is assumed.

The initial calls cannot receive peer text through the protocol. On completion each has its own step receipt. Both opening answers are saved before any exchange. G and P send a common round snapshot to the two fresh calls, restricted to the recipient's history for P. H gives the second speaker the first speaker's newest public observations. Counterbalance the opening speaker across repeated blocks. Either can propose new claims, challenge a cause, ask for an investigation or leave disagreement unresolved. Neither has to follow a prescribed reasoning sequence.

- `raw-findings.json` keeps all submitted claims with stable IDs. `communication.json` holds turn order, origin, notes, evidence references, decisions, pending verification requests and the stop reason. Completed findings also bind that history into the hash checked at grading.
- Each accepted step survives a pause in its own directory. Resume rebuilds the exchange from those answers. Repeated identical messages by one sender appear once in the shared record. The original step receipts preserve repetitions and attempts. After a failed simultaneous round, inspect individual step receipts for uncommitted replies.
- Both agents can signal done. A round limit ends discovery with a recorded cap. A budget or provider pause is incomplete. Check independent verification separately even after a completed exchange.
- Requests for verification are data in a pending queue. The runner never executes suggested code. A separate trusted operator supplies a controlled probe and grade. No automatic feedback or autonomous fixes. Never put private keys, reference answers or hidden traces in the conversation.

## Pre-registration and custody

Use the [paired compiler](../src/eval/fork.mjs) for the first comparison. The general compiler below intentionally retains the separate fresh-trial design. The [paired protocol](paired-fork.md) takes precedence for G/P.

[Study compiler](../src/eval/study.mjs) exports three offline functions. It cannot invoke a CLI.

1. `plan({seed, cases, repetitions, objective, models, armIds})` takes opaque case IDs and snapshot hashes, an objective digest and two pins (`id`, `cli`, `effort`). It orders case/repetition blocks and the arms within them by seeded hashes. H alternates lead. Change the pins to study other versions on these two adapters. The default is A–I plus P. Store the resulting digest outside the execution workspace.
2. `prepare(schedule, position, attestation)` requires equal verified tool-policy hashes, immutable isolated inputs, the frozen objective, subscription-only entitlement with overage disabled, exact model and CLI versions, supported effort, evidence hashes and resource caps. It returns one proposed spec. Map it to a clean source mount and separate state under a trusted supervisor. The ordinary hunt CLI is intentionally independent of the study compiler.
3. `auditTrial(schedule, position, run, receipts, attestation)` checks actual identity, prompt digest, tool and environment receipts, routing, settings, completion, retries and counters. Quarantine unverified rows. Record interruptions in the denominator of scheduled attempts. Never rerun a failed arm until it produces a favorable answer.

A manifest digest detects changes only when checked against the original trusted copy. The compiler checks supplied evidence fields. It cannot attest to a provider, file isolation or an account by itself. Prove those independently. In particular, the current Claude and Codex defaults grant different tools. Use a common read/list/search interface in a disposable environment or keep results in a separate native-tools stratum. Grant no host file access, shell, network tools, version history, memory, previous answers or grader mounts to a blind reader. Limit provider traffic to the authorized subscription transport. Use a disposable canary to check that sibling files, prior runs and answer keys are inaccessible. A read-only flag, fresh context or unchanged hash alone is insufficient.

## Independent scoring

Freeze contract version, trigger, expected outcome, causal rubric, probe hash and passing counterpart before exposing a target. Include clean twins, intentional anomalies, temporal boundaries, state recovery, identity and cross-component cases. Keep changes to product policy separate from contract violations. Report familiar controls in a separate regression track. Do not label synthetic examples or public historical fixes as guaranteed unseen.

Use [external evaluation](evaluation.md) with no answer file in the source tree. Normalize reports into atomic causal claims under blinded review. The scorer currently accepts one mechanism per claim. If a report bundles causes, split and freeze the mapping before grading or flag it for separate adjudication. Collapse repeated evidence for the same cause. Examine opening notes as well as opening findings before crediting novelty. A note that already described a cause precludes calling a later write-up a new discovery. The automated round counts describe submitted findings only.

For a strict hunt reference set `protocol` to `paired-v1`, `target` to the source snapshot digest and each defect's `probe` and `counterpart` to their frozen SHA-256 digests. Use a trusted human or oracle. Keep one evidence-bearing grade per claim.

| Grade field | Meaning |
|---|---|
| `verdict` | Frozen defect ID, `false`, `unknown`, or `additional` with a separate stable `mechanism` ID |
| `cause` | `correct`, `incorrect` or `unknown` for the causal explanation of a supported behavior |
| `reason` | `ambiguous` or `insufficient` for unresolved claims |
| `verified`, `proof`, `receipt` | Set verified true only with independent evidence. Receipt is SHA-256 of the stable JSON serialization of proof |
| `witness` | `valid`, `invalid`, `missing` or `untested` for the agent-proposed reproducer |

Proof binds the packet digest (`packet`), claim ID (`claim`), verdict, probe hash and `complete: true`. Supported behaviors need `before: "fail"`, `after: "pass"` and a different counterpart digest. Additional discoveries require the mechanism ID in proof and correct causal attribution. A refuted claim needs `before: "refuted"`. Executed witness results must also match the proof. Archive the actual outputs separately with a trusted verifier. These consistency checks cannot authenticate self-authored evidence. If an appropriate clean counterpart is unavailable, keep the claim unresolved in the strict analysis.

Report distinct verified discoveries, held-out behavior recall, causal recall, causal accuracy among assessed diagnoses, new verified recoveries, verified losses, false reports on clean cases and ambiguous versus insufficient claims. Unseen additional mechanisms never increase held-out recall. Report reproducer validity among executed witnesses, with missing and untested counts alongside it. Keep any judge on a separate development set with predeclared minimum sensitivity and specificity and blinded human adjudication of disagreements. A model vote cannot certify an execution.

Record per-lane exclusives, overlap, shared incorrect diagnoses, retained disagreements and changes in subsystem coverage. Use observable returned file spans and label unavailable traces unknown. Compare convergence after the first shared message with the private follow-up control. Repetition by a peer after exposure is no independent corroboration. Time to first verified report uses the end of the earliest subsequently supported step. Report verification latency separately. Compare cached reads, remaining input including writes, output, wall time and total agent time separately. Equal token counts across providers do not imply equivalent compute.

Use matched case/repetition differences, report natural-cost results separately and cluster intervals by independent case family. Clean twins and repetitions are correlated. Treat small panels as descriptive. Publish incomplete counts, cap hits and sensitivity bounds alongside complete pairs. No model ranking or default workflow change on a pilot.
