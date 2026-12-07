# Adjudicate findings

A reviewer, bot or person, sees one failure at a time and prescribes one mechanism for it. After a few rounds, those mechanisms add up to machinery nobody designed. This reference keeps each repair tied to a consequence that matters, and stops the loop when repairs stop paying.

Before touching code, try to disprove each finding with a run, a measurement or a source read.

## Treatment and consequence

Record each finding as the reviewer published it before you judge it. The reviewer's severity is a claim, not a class.

Then class each confirmed finding by its demonstrated consequence, checking material failure first. Record the class with `pr-watch.mjs dispose` before any repair starts.

| Class              | Meaning                                                                                                                                                    | Allowed actions              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `verdict-changing` | A violated required outcome or material harm: a wrong decision, missing required behaviour, data loss or secret exposure, reachable in actual use.         | `fix`                        |
| `fails-loudly`     | An explicit refusal or crash with no material failure or harmful side effect.                                                                              | `rebut`, `waive`, `advisory` |
| `inert`            | A confirmed defect with no material consequence: an unused label, a no-op, an unchanged result.                                                            | `rebut`, `waive`, `advisory` |
| `unconfirmed`      | A claimed failure with no traced reachable path after one bounded investigation (a source read, a trace or a reproduction attempt).                        | `rebut`, `waive`, `advisory` |
| `pre-accepted`     | A confirmed failure whose trigger lies outside actual use, and whose consequence is not security, secret exposure, data loss, or gate or waiver integrity. | `rebut`, `waive`, `advisory` |

`pr-watch.mjs dispose` enforces the last column. An uncertain consequence stays `unconfirmed`; it is not a no. A preference with no concrete failure earns no push.

Never answer a `fails-loudly`, `inert` or `unconfirmed` finding with a new guard, validator or allowlist. Each such guard answers one finding and opens a class of them.

A repeated finding keeps its earlier disproof or class until new evidence defeats it.

## Reachability

Reachable means actual use triggers it. Name the concrete flow and the input your own producers really emit, established by a reproducible failure or a conclusive code or data-flow trace. Naming a push, a retry or a webhook is not a trace.

A trigger that needs absurd inputs, an operator off the documented procedure, hand-edited files, two independent failures at once, an external service outside its documented contract, or a timing window the system does not create is `pre-accepted`. Do not repair it. List it with its trigger in the round summary. If it occurs in production, it becomes a ticket fixed with a rule that ends the class.

Security, secret exposure, data loss, and gate or waiver integrity stay material whatever the trigger.

## Repair cost

A repair round costs the full review latency plus every reviewer's run, and a one-line fix costs the same round as a large one. Before the first repair on any head, group the confirmed findings by class and weigh the cost of three more rounds against the outcome the repair protects. A class whose fix would add a guard, a validator or a special case gets the rule or the deletion that ends the class, or it stays unrepaired as `pre-accepted`.

## Dispose

```sh
pr-watch.mjs dispose <n> --repo <owner/name> --thread <id> \
  --class <class> --action fix|rebut|waive|advisory --basis "<one line>" [<proof>]
```

A `verdict-changing` disposition carries exactly one proof:

- `--repro "<command>" --failing-output "<output>"`: the command or test and its failing output;
- `--trace "<steps>"`: the entry point on the first line and one step per line, each with `path:line` and a description;
- `--exempt security|secret|data-loss`: for a finding in one of those categories.

Other classes take no proof flags.

## Fix, rebut, waive

The ladder for a blocking finding is fix, rebut, waive.

- **Fix** a `verdict-changing` finding with the smallest change that removes the failure, starting from what to delete. Push it, then `resolve` the thread; the reply names the new head.
- **Rebut** a false claim with the code or execution fact that disproves it, at `path:line`. Intent, file location and reviewer identity are not disproofs. The reply carries the rebuttal; a bot that raises the finding again on a later head gets the same disposition until new evidence defeats it.
- **Waive** a finding classed `fails-loudly`, `inert`, `unconfirmed` or `pre-accepted` on the current head, instead of pushing a cosmetic fix. The reply states the class and the fact behind it. Verify every fact before you post it.

A `verdict-changing` finding is never waived. A material risk you will not repair is the repository owner's decision: ask them with the finding, its consequence and what undoes the choice, and wait.

## Failing required checks

A required check that fails because of the PR's own diff blocks the merge, whatever the reviewers say. A failure is traced to the diff when a run log, a trace or a reproduction shows the change causes it. A failing line that merely sits in changed code is not a trace.

Rerun a failed check once only when you have not traced it to the diff. A traced failure gets the fix, never a rerun; a passing rerun does not clear it. The fix goes in the next push, and the stop rule never keeps it off the PR.

## Repair dispatch record

Before any repair, record:

- the required outcome the repair serves (a quoted acceptance criterion) or the demonstrated harm it prevents;
- any guarantee the repair adds that no requirement names;
- what fails without the repair.

Hand the implementer that record with the reproduction and the strongest counterexample, and paste the run-tickets skill's `references/lane-principles.md` in full at the top of the brief. The record names the guard from the first step of this ladder that fits:

1. a static lint rule or a type constraint;
2. a runtime invariant or an existing boundary assertion;
3. one shrunk counterexample row in an existing table or property suite that already covers the decision;
4. otherwise, a live run, with no standalone unit test.

A repair that can cite neither a required outcome nor a demonstrated harm gets no dispatch. Ask the owner about it like a material risk.

Untrusted text that a model writes onto a GitHub surface starts from deny-by-default: escape or code-span anything that could autolink or mention, then allow.

## Head count and step-back

Count reviewed heads from the first implementation, across rebases and replacement PRs. A same-head rerun does not count. After the review of heads 3, 6 and 9, run the step-back before another repair. A merge-ready head needs no step-back; it merges. Reopen the step-back early when the same failure survives a claimed fix, or a repair restores behaviour an earlier round removed.

The step-back is a design review, not a fourth reviewer. Give a read-only advisor from a different model family from the builder the ticket's acceptance criteria, the repository's standards files, and the diff against the base and against head 1. Withhold the PR body and the ledger until it has answered these questions:

1. Which outcomes must survive, and which acceptance criteria establish them?
2. For each proposed deletion, which consumer loses what behaviour, and what evidence shows that loss matters?
3. Which guarantees lack a demonstrated requirement, and which mechanisms would disappear with them?
4. Which assumptions carry the design, and which missing observation could change it?
5. What is the simplest complete implementation of the required outcome?
6. Which remaining complexity answers an evidenced failure, and what deletion would answer it instead?

Then rebut each proposal with the strongest scenario that breaks without the behaviour, or concede and name the fact that changed the decision. The advisor closes with revised proposals. Record the decision, the numbers behind it and the condition that would reopen it in the ledger and the PR body. Ask the owner only for a product decision or acceptance of a material risk.

### Special-case variants

When two consecutive review rounds each raise a new `verdict-changing` failure in the same special case (one predicate or exception the PR adds), run the step-back at once. Weigh the original defect's frequency and cost, the rounds spent so far, and whether removing the special case and accepting the base behaviour meets the ticket. Make the call yourself: remove it, narrow it, or continue. A decision whose diff removes more lines than it adds is exempt from the stop rule.

## Stop rule

Check after every completed review round, before any repair. A merge-ready head merges. Otherwise, completing the second step-back, or two consecutive review rounds with no `verdict-changing` finding, stops repair dispatch. Count across replacement PRs.

When the rule fires, class every open finding:

- If none is `verdict-changing`, waive them all on this head and merge. A repair that looks like three lines is still a repair.
- If one is, and deleting the code it lives in still meets the ticket's acceptance criteria, that deletion is your one push.
- Otherwise, record on the ticket the finding, its class and what the ticket still lacks, and convert the PR to draft.

## Reread after merge

When a merge changes a skill you are following, reread its merged version before the next adjudication.
