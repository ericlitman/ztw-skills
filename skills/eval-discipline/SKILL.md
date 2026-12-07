---
name: eval-discipline
description: This skill should be used when the user asks to "run an eval", "build an eval", "spec an eval", "compare models", "compare prompts", "probe a prompt change", "run a holdout", or "test model X against model Y" in any repo. It sets the design, execution, and reporting rules for a measured comparison of models, prompts, or pipelines, independent of the harness used to run it.
---

# Eval discipline

An eval is a measured comparison of arms (model, effort, prompt, or pipeline variant) on fixed units with a fixed judge or scorer, reported with costs and deviations. Evals fail on process far more often than on the question. Consult `references/failure-ledger.md` when a rule below seems excessive; it lists what each one cost before it was a rule.

If the repo has its own eval skill or a mechanics reference for its driver (fixtures, commands, host pattern, scoring, how to read a cell, costs), read it before the first command. If it has none, write one with those sections before the first measured cell and commit it with the eval; the rules here are portable, the mechanics never are.

## Preregister before launching measured cells

Inspect the code, prior receipts, fixtures, and host readiness first; then write a plan file under the repo's analysis directory before any measured cell starts. It names:

- The question in one sentence and the decision it feeds.
- Units: which cases, how many repetitions, and who produced the labels ("100 percent model-labeled, no human marks").
- Arms: every model, effort, and prompt variant. Choose effort by measured gain, not by "more is safer". Do not add an arm nobody will act on. Prompt variants are separate immutable fixtures, never extra names inside one.
- Coverage and eligibility, derived from the decision being tested (for example: every unit covered after at most one retry). Do not import another experiment's eligibility rule by habit.
- Ranking: an ordered list of measures with tie-breaks, all counts or rates. Never an all-or-nothing gate. Models are stochastic; one miss on one unit is not a permanent miss, and finding everything is not the only sign of improvement. Rank measured gains and losses; do not discard an arm for one observed loss.
- The experiment commit and any prerequisite fixes it carries beyond the main branch. Apply shared fixes to every compared arm and disclose them.
- An estimate of cost and wall per arm and in total from comparable receipts. An estimate is not a spending gate.

Pass the plan through an adversarial reviewer from a different model family three times, with the checkout as its working directory. Fold in real objections. Do not let the reviewer soften the hypothesis or add caps "for safety"; conservative bias is a known reviewer failure. Record each pass beside the plan.

Ask of every plan element: does this fail in a way that only matters to the eval process and not to the goal? Remove it if so.

## Caps and limits

Do not set arbitrary limits. A publication cap, a turn cap, a candidate cap, or a token cap is a hypothesis about the model, and it silently becomes the result. Prefer live measures: record what the model did and report the distribution. Where a bound is unavoidable (a command deadline, a context envelope), set it from measured data, log every time it binds, and report the bindings with the results. Do not carry a cap into a new experiment because the incumbent fixture or driver has it; find the effective limits in the driver, ledger, harness, and prompt, and say which are in force. When a reader asks "are we at six because we capped it at six or because that is what was found," the report already answers.

Cost controls are prerequisites, not caps: fix known cost bugs (context bloat, zero cache hits, unbounded tool output) before the run and use the fix from the experiment commit. Do not wait for the fix to merge.

## Running

- Run arms in parallel unless they share a rate limit or a host resource.
- Inspect early. On the first two or three completed cells of every arm, and on the first judge cell, check: the model actually served, cache accounting, token receipts present, tool-result projections matching the declared bound with complete raw results retained, tool errors, candidates preserved, and judge dependency bindings. Repair execution defects before the run goes deep; kill and relaunch rather than let a broken run finish.
- Time is a result. An arm that runs far longer than its neighbours with no better output gets dropped, and the drop is recorded.
- Ten units is exploratory. Validate a general ranking on a second data set; use repetitions to measure variability on existing cases, not as a substitute.
- Every cell ends in a named terminal state (ok, failed, interrupted, skipped by dependency). Provider overload is `interrupted`: retry once with a chained job on the host, re-run dependent judge cells, and list retried cells first in the report. A successful retry restores coverage. If the retry is also non-ok, record the unit as uncovered for that arm and say so.
- Repairing a successful cell is not a retry: archive its dependent judge, run-status, packet, and report artifacts, re-judge, verify the new binding hashes, regenerate, and list the repair first.
- Bound every wait. Background polls are wrapped in a timeout with a terminal line. Watchers match failure signatures as well as success, count artifacts by cell id rather than log lines, and are stopped once producers have exited and every expected cell is reconciled as terminal or explicitly unexecuted. Never wait on a producer that is gone.
- Kill by pid, never by pattern. A pattern kill has taken out a healthy sibling run.
- Never push to a head while a reviewer pipeline is running on it. Never deploy over a live run.
- Never print credential rows or tokens. Nested fields dodge redaction.

## Reading results

- Compute the preregistered ranking per arm from the driver's per-unit output. If the driver also emits legacy aggregate decisions, keep them as diagnostics, never as the experiment's decision.
- Hits come from the report, never from raw judge cells; judge decisions usually include findings from other lanes, so eyeballing cells overcounts.
- A finding the model found, then refuted, that the judge independently confirms elsewhere is a miss, and is named as its own failure mode. Refuting a false candidate is not a miss.
- Cost is per arm and per unit from token receipts by type (uncached input, cache reads, cache creation, output) at the current price table, retries reported separately. Say plainly when a provider gives no receipts.
- Wall is per unit from the pass under test, separate from judge wall; say whether it is a mean or a median.
- Judge noise is reported separately from arm performance. Two valid conflicting scorer answers are unidentified; a missing or malformed answer is missing evidence.
- Compare against the incumbent arm on the same units and the same judge run, not against a remembered number.

## Reporting

Report in plain language. The order is fixed:

1. Deviations from the plan: interrupted cells, retries, repairs, re-judges, anything that changed mid-run. Burying a repair under a results table is the failure this rule exists for.
2. The ranking table per arm: hits, losses, refuted, dollars, wall per unit, with label provenance, unique cases, repetitions, and denominators.
3. The decision and what would change it.
4. Where everything was written.

Every result lands in three places in the same turn: the analysis folder (report plus the driver's own analysis copied beside it), the repo's decisions log, and a comment on the tracking issue. Results that exist only in chat are lost at the next compaction.

When reviewers disagree on whether a bug is real, answer "which model is right" by root cause and say so; the reader will not line-by-line the bug.

Durable follow-ups become tracked issues in the same message that names them.

## Configuration

Experiment configuration lives in versioned fixture files selected by the driver, never in env or host overrides. A new model route needs its capacity or price entry and a boot check in the experiment checkout before any run.

## Checklist before declaring a run done

- Plan file, three reviewer passes, and the run identifier are in the analysis folder.
- All expected cells accounted for; retried and uncovered cells listed.
- Report built from the driver; both scorers agreed, or disagreements listed as unidentified.
- Deviations paragraph is first in the message.
- Decisions-log row and issue comment posted.
- Monitors and background jobs stopped; nothing left running that nobody is waiting on.
