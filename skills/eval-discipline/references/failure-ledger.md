# Failure ledger: what each rule cost before it was a rule

From four model-comparison evals of an agent code-review pipeline, run in September 2026. Each line is failure, cost, fix.

## Design

- All-or-nothing gate (3 of 3 bugs): a stochastic model that found 2 of 3 "failed"; the gate hid a real improvement. Fix: counts and ranks.
- Publication cap of six: the reader could not tell whether six was found or imposed. Fix: no arbitrary caps; report whether a bound bound.
- Proposal budget of 200 in a prompt hill-climb: 70 percent of proposals rejected mechanically before running; the loop had no gradient because scores were 0 or 1. Fix: measure live, one reflective revision at a time.
- "Escalate to the user" steps in plans: nobody line-by-lines bugs. Fix: adjudicate by root cause and report the verdict.
- A max-effort arm far slower than the next effort with no better result. Fix: drop it, record it, treat time as a result.
- Ten-unit judgments: too small for a ranking. Fix: a second data set before conclusions.
- Reviewer softening the plan with caps and narrower arms. Fix: three passes, take objections, reject conservative dilution.
- Judge effort: the highest effort did not beat the next one down. Fix: effort by measured gain.
- Labels were 100 percent model-marked. Fix: state label provenance in every report.

## Runtime

- A grep result of 3.9 MB overflowed the judge context and killed a run. Fix: per-result projection, raws retained.
- A judge shell command (package install) hung 15 minutes. Fix: command deadline with detached process-group kill.
- Zero cache hits on one route: a harness bug (routing headers), not a provider quirk. Fix before running.
- `execFile` ignored `detached`; deadline kills left children alive. Fix: spawn-based executor, groups killed on exit and signals.
- A ledger update erased fields via undefined keys; six cells repaired and re-judged; reported late, which was itself flagged. Fix: patch skips undefined; deviations lead the report; repaired successful cells need their judge, packet, and report artifacts archived by hand because the driver never overwrites.
- Expected-cell list derived from a launch flag, so a full launch expected the wrong cells. Fix: the manifest names every unit.
- Killing a run by process pattern also killed a healthy scorer. Fix: kill by pid.
- A stale start marker made a relaunch read as interrupted. Fix: clear markers before relaunch.
- "Basis is not an ancestor": shallow clone. Fix: unshallow the eval clone.
- An unquoted `->` in a case id became a shell redirect. Fix: quote ids.
- A CLI reported no token usage. Fix: say "no receipts" rather than guessing.
- Provider overload interrupted cells. Fix: chained retry on the host, re-judge, list retried cells first.
- Scorer converter called by relative path after `cd` failed silently for an hour, and lived only in a session scratchpad. Fix: vendor it, absolute paths, validate output and packet coverage, check error files rather than process exit.
- Silent watchers cost an hour twice; an unbounded background loop ran 13 hours once. Fix: failure signatures in every watcher, a timeout on every poll, stop watchers when producers exit.
- Host rebooted mid-run; one cell died. Fix: cell accounting plus retry, not a rerun of the arm.

## Process

- Pushing while the reviewer pipeline ran cancelled it every time. Fix: one push per paired verdict.
- Switching a model via env took the service down (no capacity entry). Fix: versioned config, capacity entry first, boot check.
- Stale build outputs across branch switches produced false test failures repeatedly. Fix: rebuild after every checkout.
- Credential rows printed raw tokens (nested field dodged redaction). Fix: never print credential rows; rotate on exposure.
- Results delivered only in chat were lost at context compaction. Fix: analysis folder, decisions log, issue comment, same turn.
