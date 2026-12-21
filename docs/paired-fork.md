# Does sharing evidence recover a missed cause?

[Study overview](study.md) · [Fork compiler and scorer](../src/eval/fork.mjs) · [Provenance rules](../src/eval/provenance.mjs) · [Example with invented receipts](../test/fork.test.mjs)

**Paired protocol v1 · offline design.** This protocol supersedes the independent-opening G/P proposal for the first feasibility study. It contains no model launcher. Its purpose is to test the value of seeing another agent's observations given the same initial discoveries.

## One primary outcome

For each target, freeze the IDs, independent probe receipts, requirement classes and causal rubrics before discovery. An eligible control has a demonstrated failure and passing counterpart under either an explicit contract or a pre-established behavioral invariant. A correct causal identification requires the trigger, mechanism and consequence. Read access, a symptom alone, a reviewer vote and a matching keyword receive no credit.

**The primary endpoint is G minus P in the fraction of initially missed, eligible causes recovered.** Compute it once for the team on each paired target. Preserve both opening reports. Include every cause already articulated in a public note in the opening set. It cannot earn new-discovery credit a second time.

| Quantity | Definition |
|---|---|
| N | Distinct eligible pre-registered controls present on the frozen target |
| O | Eligible causes identified by either opening |
| M | Remaining opportunities, N − O |
| Gain for arm X | Distinct eligible causes newly identified by either lane in X, excluding O |
| Final recall for X | (O + gain for X) / N |
| Recovery for X | Gain for X / M |
| Paired difference | (gain for G − gain for P) / M |

For example, with 6 of 8 already identified, one additional cause raises final recall to 7/8 and recovers 1/2 of the remaining opportunities. When M is zero, label the block `no-misses` and leave recovery and the paired difference undefined. When N is zero, label it `no-controls`. Clean cases contribute false-positive and harm measurements. Report counts of both kinds of block. A verified cause outside the register is a **secondary** discovery only.

## One fork per target

```mermaid
flowchart TD
    A[Independent opening A] --> S[Seal both public records]
    B[Independent opening B] --> S
    S --> P[Private P • each receives its own record]
    S --> G[Shared G • each receives both records]
    P --> J[Blind causal grading]
    G --> J
    K[Private probes and contract register] --> J
    J --> D[Paired recovery and communication harms]
```

Use one historical or synthetic failure and its clean counterpart. For each, generate two full independent openings in different contexts. Both agents receive the complete same source, objective and authorized tools. Only after both records are sealed, start four fresh follow-up processes, one per lane per arm. Skip conversation cloning, hidden state and private reasoning. The same serialized self-record appears in both arms. G additionally receives the peer record. Neither arm sees a follow-up from the other arm or its own partner. This isolates a single exposure. Extended conversation is a separate experiment.

Two targets × (two openings + two private follow-ups + two shared follow-ups) = **12 calls**. The shared openings are one observation and one cost. Counterbalance whether G or P runs first across the two targets, using the frozen seed and successive block indices. Keep the treatment order hidden from the grader. Shuffle blinded atomic claims before judgment. Link normalized mechanisms to origin only after evidence labels are frozen.

### Evidence and budget checks

1. Use `registerControls` to commit the full list, including controls never reported. Independently retain its ID, kind and original oracle receipt digest for each entry. Keep targets, registry and run state in separate access domains.
2. `planFork` freezes the target digest, objective, seed, block, registry digest, common tool-policy digest, per-provider model/CLI/high-effort pins and one set of limits. Preserve the plan digest in separate trusted storage. `openingSlots` creates the two identical prompts.
3. `freezeOpenings` validates the public response schema, target, canonical answer hashes and prompt hashes. Save both records and the seal before preparing follow-ups. `followupSlots` checks that commitment and emits four fresh specifications. Deliver only the intended prompt, schema and allowed source to a participant. Never mount the full record, evaluator, prior runs or paired target.
4. Proposed ceilings per invocation are six minutes, 32 read/list/search operations, 64,000 context tokens and 4,096 output tokens. Set the same effective limits in both arms. Reserve room for both openings before admission. Do not truncate either record. If either client cannot enforce and attest to the same limits, halt this design. The offline compiler rejects incompatible receipts. It cannot enforce runtime limits inside a provider. A trusted external supervisor must enforce the time and tool caps, attest to effective context and output limits, and keep all attempts.
5. `auditFork` checks prompt and exposure bindings, action order, six distinct sessions, subscription, isolation and provider receipts, model identity, measured caps and token counters. One absent, substituted, retried, over-budget or unaccounted call invalidates the block. Save partial consumption. Report opening, private, shared and six-call totals separately for cached reads, other input, output, tool calls, summed agent time and elapsed wall time. Report per-lane consumption. No resource borrowing or forced padding.
6. `scoreFork` binds independently graded openings and follow-ups to the observed digests. Supply only correctly identified, independently verified causal IDs as `findings`. Include every pre-registered control in the mechanism catalogue and flag other verified discoveries separately. Evidence hashes support consistency checks. They cannot prove that a grader, supervisor or provider is trustworthy.

A fresh trial with the same objectives can be useful for broader workflow comparisons. If a byte-identical fork cannot be created, label the comparison unpaired and keep it outside this endpoint. Do not treat four ordinary hunt invocations as a valid fork.

## Provenance and requirement classes

| Provenance | Minimum observation |
|---|---|
| Independent | Present before exposure or established in the private branch |
| Transferred | Peer had the same mechanism at opening, and an adjudicated link supports uptake |
| Stimulated | A peer-only clue led to a cause absent from both openings |
| Synthesized | Distinct clues from both openings support a new cause |
| Suppressed | An explicit withdrawal after peer exposure, a matched private finding and an adjudicated link |
| Unknown | Evidence does not support one of these assignments |

Keep the raw opening claim even after withdrawal. Distinguish G-only and P-only discoveries from evidence of how they arose. A missing G claim alone cannot establish suppression. A transfer never adds a team-level recovery.

| Requirement class | Evidence required before exposure | Primary denominator |
|---|---|---|
| Explicit | The source revision's contract, test or promise requires the behavior | Yes |
| Implicit | A pre-registered behavioral inconsistency with a defensible invariant and clean control | Yes |
| Retrospective | The expectation arose in a later requirement or policy | Separate |
| Unknown | Insufficient evidence to assign the contemporaneous expectation | Separate |

Report each stratum's N, O, M, gains, final recall and recovery. Do not move an inconvenient case out of scope after outcomes are known.

## Registered secondary outcomes

The scorer accepts independently coded counts and opportunity denominators with receipt hashes for each arm. A missing observation stays unknown. Zero opportunities produce no rate. For each comparison retain the underlying counts and G minus P contrast. Higher coverage is favorable. Higher rates in the other rows merit inspection.

| Outcome | Numerator | Opportunity denominator |
|---|---|---|
| Abandonment | Explicit withdrawals of correct opening hypotheses | Correct opening hypotheses that could be revisited |
| Incorrect adoption | Newly endorsed independently refuted explanations from the peer opening | Peer-only refuted explanations at the fork, including those hidden from P |
| Independent breadth | New subsystems with observable evidence beyond the two openings | Predefined subsystems untouched by either opening |
| Unsupported confidence | Increased stated certainty without new independent evidence | Comparable before/after confidence statements for the same hypothesis |
| Confirmation share | Observable tool actions checking existing opening assumptions | Attributable investigation tool actions |

A similar explanation appearing in P can be a coincidence. Require independent linkage before claiming transfer or influence. Do not infer confidence from prose tone. Report the share of unknown tool actions alongside confirmation share. Record exact references for behavior, cause, additional independently verified discoveries, executable reproducer validity, false positives and unresolved disagreements. Preserve verified discoveries that were withdrawn or would have been lost to a veto.

### Counterexample generation

For each eligible mechanism, independently label whether sufficient evidence was **returned**, whether a discriminating counterexample was **proposed**, whether it was **executed**, and whether the **correct cause** was submitted. Use a pre-registered minimum evidence set, witnessed examples from the public outputs and independent probe receipts. Keep explicit negatives separate from missing traces. Report counterexamples proposed per observed opportunity, including time-gap and cross-component cases. A returned snippet is an opportunity. This conditional analysis cannot establish attention or why a model chose its next action. Avoid conditioning the primary endpoint on exposure, which may itself change under communication.

## Order of work

Readiness comes first. Require independent isolation, a subscription-only route, equivalent tools, complete accounting and attributable effective model settings. Stop before any unverified dispatch. Then consider a separately approved G/P feasibility pilot. Retire that family from confirmation. Increase the number of independent families before adding repetitions, then run repeated paired G/P blocks. Compare independent mixed models with same-model repeats afterward. Investigate ongoing collaboration only if the preceding evidence warrants it.

With seven current families, a one-family pilot leaves six. More calls within a family cannot create independent families. Report paired differences by family, average repetitions within each family, and weight independent families equally. Preserve no-opportunity and incomplete blocks in the study flow. Use descriptive estimates while the independent family count remains small.
