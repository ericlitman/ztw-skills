---
name: t3-eval
description: Run measured interactive evals inside T3 Code using native orchestrator_capabilities, delegate_task, html_preview, and html_render. Use when the user asks to compare models across T3 subscriptions, sweep reasoning or thought effort levels, or iterate on prompts and outputs across multiple runs with deterministic code checks, optional cross-family judging, and inline HTML reports.
---

# T3 eval

Run honest, reproducible evals directly inside T3 Code using the user's configured provider subscriptions, deterministic JSONL receipts, and verified inline HTML reports. Enforce `eval-discipline` throughout: preregister before fanning out, inspect one cell per arm first, keep raw outputs intact, avoid arbitrary caps, and put deviations ahead of rankings.

**Default pipeline (always automatic):** Every eval runs the **1-run inspection gate first**, then **fans out the remaining cells in parallel**, scores deterministic checks (plus any configured cross-family binary judge), and **renders the verified inline HTML report** via `html_preview` and `html_render`. The user never needs to ask for the 1-run gate, fan-out, or inline HTML report—run all of them automatically unless the user explicitly asks to stop after the probe or skip a step.

Consult [`references/receipt-schema.md`](references/receipt-schema.md) for the exact schemas of `spec.json`, `cases.jsonl`, and `runs/<arm>.jsonl`.

## Supported workflows

1. **Model comparison**: Compare a candidate model against an incumbent model across enabled T3 providers on identical cases.
2. **Reasoning-effort sweep**: Hold the model and prompt fixed while varying its reasoning or thought-level option discovered from `orchestrator_capabilities`.
3. **Prompt or output tuning loop**: Hold `cases.jsonl` and baseline receipts fixed while adding new arms to `spec.json` and writing their `runs/<arm>.jsonl` iterations to measure gains and catch regressions.

## Step 1: Discover live providers and options

Call `orchestrator_capabilities` once before proposing or launching any arm. Read only enabled providers (`canRunChildTask: true` and empty `constraints`), their `providerInstanceId`, `driverKind`, available model IDs, and each model's effort or thought option ID and allowed values (for example `reasoningEffort`, `effort`, or `thought_level`).

Match every model to a `driverKind` of its own family. Never guess option keys or assume a model exists without checking `orchestrator_capabilities`.

**Done when**: Every planned arm (and optional judge) maps to a live enabled `providerInstanceId`, `driverKind`, model ID, and valid `target.options`.

## Step 2: Preregister the eval

If the user has not already supplied the full plan, ask concise questions until the plan is complete, covering:

1. The one-sentence question, the decision it feeds, and which workflow applies (model comparison, effort sweep, or prompt tuning loop).
2. The arms to compare (with baseline arm named) and the test cases (existing fixtures, sample prompts, or tasks to capture in `cases.jsonl`).
3. Scoring: deterministic code checks (`json`, `requiredKeys`, `contains`, `forbids`, `regex`, `maxLatencyMs`) and whether to add a cross-family binary pass/fail judge rubric. Arms rank in fixed canonical order: `passRate` → `codePassRate` → `judgePassRate` → `medianWallMs` → `costUsd`.

Choose an eval directory (for example under the project's analysis folder or scratch directory) and write `spec.json` and `cases.jsonl` before launching any measured cell. Record `labelProvenance` accurately (for example, `deterministic code checks only` or `code checks plus cross-family binary judge`).

Keep prompt variants in separate immutable files referenced by `arm.promptFile` rather than mutating one prompt file mid-run. Avoid arbitrary turn, token, or candidate caps; record live behavior instead.

**Done when**: `spec.json` and `cases.jsonl` are written on disk and match [`references/receipt-schema.md`](references/receipt-schema.md).

## Cell execution protocol

Steps 3 and 4 share one execution loop for every batch of `(arm, case, rep)` cells:

1. Dispatch each cell via `delegate_task` (`mode: "async"`), explicit `target` (`providerInstanceId`, `driverKind`, `model`, `options`), and a self-contained `task` containing only the prompt and case input, staying within provider concurrency. Use `isolation: "shared"` for pure text/read-only prompts and `isolation: "worktree"` whenever arms edit repository files.
2. Wait on T3 Code async notifications without polling `task_status` or sleeping in a loop. Arm one recurring `schedule_task` fallback per `wait-right` across the whole step covering initial arms, overload retries, and cross-family judges. On each wakeup, inspect live `task_status`, act on completions, and cancel only confirmed stalled or dead children with `task_cancel` (recording `interrupted` for arms or `{ passed: null, verdict: "missing", reason }` for judges—never apply an arbitrary fixed kill cap to live work). Delete the recurring `schedule_task` once every pending arm, retry, and judge child in the step has settled.
3. Read each finished arm child once via `t3_thread_read` to capture `recentRuns[0].executedModel`, exact `wallMs` (`completedAt - startedAt`), verbatim `recentRuns[0].turnTokenUsage` (stored directly under `tokens`, or `null` when omitted), and `costUsd` (`cost.amount` only when `cost.currency === "USD"`, otherwise `null`—never write `0` or fabricate `$0.00`).
4. On provider overload (`interrupted`), append the `interrupted` attempt-1 row (with its `wallMs`, `tokens`, and `costUsd` so first-attempt spend is preserved) to `<eval-dir>/runs/<arm>.jsonl`, then run at most one explicit retry marked `"retried": true` with `"retryReason"` (covered by the recurring fallback). Never retry silently or drop first-attempt usage, and record the retry's actual terminal status (`ok`, `failed`, or `interrupted`—never force `interrupted` when a retry ends `failed`).
5. If `spec.judge.enabled` is `true`, dispatch the exact configured cross-family binary judge from `spec.judge` (same provider, model, options, and rubric) for each `ok` cell (covered by the recurring fallback), attaching `{ passed, reason, judgeModel, wallMs }` or `{ passed: null, verdict: "unidentified" | "missing", reason }`.
6. Unconditionally append each finished cell's terminal row (the single attempt if unretried, or the retry's terminal attempt with `"retried": true` and `"retryReason"` if retried) to `<eval-dir>/runs/<arm>.jsonl` with untouched raw `output`, explicit terminal `status` (`ok`, `failed`, `interrupted`, or `skipped`), routing metadata (`requestedModel`, `executedModel`, `providerInstanceId`, and `options` when configured), `wallMs`, `tokens`, `costUsd`, and `judge` (when `spec.judge.enabled` is `true` and `status === "ok"`).

## Step 3: Mandatory 1-run inspection gate

Before fanning out the full case set, run one representative case (`rep: 1`) across every newly measured arm (leave existing historical runs untouched and skip any arm that already has a receipt for that probe case in `runs/<arm>.jsonl`):

1. Execute those probe cells using the **Cell execution protocol**.
2. Run the probe-scoped check for the exact probe case ID (during accumulation or prompt tuning, add `--arms <new-arm,...>` to scope the check to newly measured arms so a frozen baseline's historical failure does not block them):

```sh
node <skill-dir>/scripts/eval-report.mjs check <eval-dir> --probe <probe-case-id> [--arms <new-arm,...>]
```

3. Inspect raw outputs, `executedModel` vs `requestedModel`, `providerInstanceId`, `options`, individual deterministic check pass/fail details, judge verdicts (when enabled), token receipts, and latency for every arm.
4. Repair rules:
   - On a fresh eval with no historical arm receipts yet, if inspection reveals a harness, prompt-formatting, provider-routing, check, or judge-rubric defect, repair the setup, archive the defective probe file to `<eval-dir>/runs/archive/<arm>-<timestamp>.jsonl` before starting a fresh `runs/<arm>.jsonl`, re-run the clean Step 3 probe, and disclose the archived repair in the final handoff (`eval-report.mjs` lists archived `*.jsonl` files from `runs/archive/` first under **Deviations from plan**). Reserve append-only retry rows strictly for runtime provider-overload retries (`interrupted`), never for pre-fan-out harness repairs.
   - Whenever historical arm receipts already exist in `runs/<arm>.jsonl`, `cases.jsonl`, `spec.codeChecks`, and `spec.judge` (provider, model, options, and rubric) are frozen. If Step 3 discovers a defect in any frozen artifact during accumulation, do not edit it while leaving historical verdicts untouched: start a new eval directory, or—for a `spec.judge` change (including `spec.judge.rubric`)—archive the old `runs/<arm>.jsonl` files to `runs/archive/` and re-judge every arm's untouched raw outputs uniformly under the revised judge.

**Done when**: `check <eval-dir> --probe <probe-case-id> [--arms <new-arm,...>]` completes cleanly on every newly probed arm, raw outputs (plus judge verdicts when enabled) confirm the harness, routing, and checks work as intended, and the step's recurring `schedule_task` has been deleted.

## Step 4: Fan out, score, and capture receipts

1. Run the remaining unmeasured `(arm, case, rep)` cells in parallel using the **Cell execution protocol**.
2. Run the full-matrix check before rendering:

```sh
node <skill-dir>/scripts/eval-report.mjs check <eval-dir>
```

**Done when**: Every expected `(arm, case, rep)` cell has a terminal receipt in `runs/<arm>.jsonl`, every judged `ok` cell has a recorded verdict or explicit missing/unidentified marker, the step's recurring `schedule_task` has been deleted, and `check <eval-dir>` reports the full matrix cleanly.

## Step 5: Render and verify the inline HTML report

1. Generate the self-contained HTML report (`report.html`):

```sh
node <skill-dir>/scripts/eval-report.mjs render <eval-dir>
```

2. Run `html_preview` on `<eval-dir>/report.html` at both `width: 728` and `width: 390`. Open both PNGs and verify:
   - Nothing clips or overflows horizontally at either width.
   - Deviations appear above the arm ranking table.
   - Console output is empty.
3. Call `html_render` with `path: "<eval-dir>/report.html"`, a concise title, and `height` set to the `contentHeight` returned by the `728` preview.
4. Below the rendered page, reply in concise Markdown with:
   - Clickable absolute paths to `report.html`, `spec.json`, `cases.jsonl`, and `runs/` (plus any `runs/archive/` probe-repair files if created).
   - The direct decision question or next step (for example, adopting the winner, tuning a failing case, or adding a new arm).

**Done when**: Both `728` and `390` previews pass visual inspection, `html_render` displays the report inline, and the Markdown handoff links every artifact.

## Multi-run accumulation and publishing

To iterate on prompts, adjust effort levels, or test a newly released model later:

1. Keep `<eval-dir>/cases.jsonl`, `spec.codeChecks`, `spec.judge` (provider, model, options, and rubric), and existing measured `runs/<arm>.jsonl` files frozen whenever historical arm receipts exist, so cells remain paired and fixed baselines are never rerun. If a defect is discovered in any frozen artifact, start a new eval directory, or—for a `spec.judge` change (including `spec.judge.rubric`)—archive the old `runs/<arm>.jsonl` files to `runs/archive/` and re-judge every arm's untouched raw outputs uniformly under the revised judge.
2. Add the new arm to `spec.json`, then run Step 3 for only the new arm (verify with `check <eval-dir> --probe <probe-case-id> --arms <new-arm>`) and Step 4 for only the new arm's remaining cells.
3. Re-run `eval-report.mjs render <eval-dir>` to write `<eval-dir>/report.html` for all preregistered arms, or select specific arms and baseline explicitly:

```sh
node <skill-dir>/scripts/eval-report.mjs render <eval-dir> \
  --arms incumbent,prompt-v2,prompt-v3 \
  --baseline incumbent
```

`render` always writes `<eval-dir>/report.html`, a self-contained file ready to archive, attach to a PR, or share outside T3 Code.
