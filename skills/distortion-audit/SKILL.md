---
name: distortion-audit
description: Cross-family read-only audit of a diff for under-reaching distortion (arbitrary caps, timeouts, truncations, premature fail-closed branches, dropped parameters) and over-reaching distortion (speculative abstractions, knobs, redundant guards). Use on a local branch before opening a complex code PR, or to sweep merged PRs on demand, from Claude Code, Codex, T3 Code or Antigravity.
---

# Distortion audit

A distortion is a design choice in a diff that no requirement or real constraint forces. The code can pass every test and still carry one, so this audit hunts distortions, not defects. An under-reaching distortion narrows what the change does. An over-reaching distortion adds machinery the change does not need.

## Inputs

- The target: a local branch's diff `origin/<base>...HEAD`, or a set of merged PRs, each with its base and head commits.
- The acceptance source for each target: the ticket, spec or PR description that governs it.
- The builder's model family for each target, per PR in a sweep. When a target's builder is unknown, audit it with either auditor and mark its coverage as unknown-family in the report.

## Auditor

The auditor is a model from a different family from the builder, at high reasoning effort, so it does not share the builder's blind spots. When an Anthropic model built the change, use an OpenAI or Google model; when an OpenAI or Google model built it, use an Anthropic model. When the builder is unknown, use any strong model and mark the coverage as unknown-family in the report.

Run the auditor read-only. Its brief says it reads and reports, with no edits, commits, tickets or GitHub writes, and names the checkout, the base and the committed head SHA. Start it the way your harness runs a separate model:

- **Claude Code**: `timeout --kill-after=15 2400 claude -p --model <model> --effort high < prompt.md`, or for an OpenAI auditor `timeout --kill-after=15 2400 codex exec -m <model> -c model_reasoning_effort=high -s read-only - < prompt.md`, in the background.
- **Codex**: the same `codex exec` or `claude -p` command. Always redirect stdin, because `codex exec` waits on an open stdin.
- **T3 Code**: `delegate_task` with `role: "review"`, the provider whose driver serves the auditor's family, and the model and effort from `orchestrator_capabilities`.
- **Antigravity**: a separate agent session with the auditor's model selected, given the brief as its first message and told not to edit.

On macOS, `timeout` comes from GNU coreutils as `gtimeout`.

## Distortion classes

Under-reaching:

- an arbitrary numeric cap, ceiling, threshold, timeout or retry budget;
- an arbitrary slice or truncation limit;
- a fixed wall-clock delay standing in for a readiness signal;
- a premature fail-closed branch that rejects valid input;
- a single-case or prototype assumption hardcoded as a production rule;
- a dropped degree of freedom: a parameter or capability left out or unexposed.

Over-reaching:

- a speculative abstraction or a single-caller indirection layer;
- a config knob, flag or required environment variable that no caller needs;
- a defensive guard for a state that callers or types already rule out;
- other machinery that no acceptance criterion earns.

## Calibration

Before it flags anything, the auditor reads the acceptance criteria, the callers, the types and the real platform or physical invariants. A limit, guard or abstraction that the acceptance source requires or a real invariant forces is intentional. It stays out of the findings, and the report lists the notable ones under "Checked and excluded", each with what forces it.

Each finding gives:

- the exact code, quoted at `path:line` in the audited revision;
- its class, under-reaching or over-reaching, and its subtype from the lists above;
- its impact: high, medium or low;
- why no requirement or real constraint justifies it;
- a remedy that removes the arbitrary limit or derives it from measured data or geometry. A config knob for a cap is an over-reaching distortion of its own.

## Adjudication

The auditor's findings are candidates. The session that runs the audit verifies each one against the source and the acceptance criteria, records it as accepted or rejected with its reason, and marks each accepted finding as selected for repair or declined with its reason.

- Local branch before a PR: the findings selected for repair go to the builder in one fix pass, or the session makes them in one pass of its own edits. That fix pass ends the audit; the branch gets one audit.
- Sweep of merged PRs: the session returns the verified report, and the merged branches stay as they are.

The audit is done when each target's report names its builder family or unknown-family, its auditor, its verified findings with dispositions and its checked-and-excluded bounds, and a local branch's selected fixes are committed or none were selected.
