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

## Step 3: Mandatory 1-run inspection gate

Before fanning out the full case set, run one representative case across every newly measured arm (leave existing historical runs—such as a fixed baseline in prompt tuning or accumulation—untouched so they are never rerun):

1. Dispatch one `delegate_task` call per newly measured arm with `mode: "async"`, explicit `target` (`providerInstanceId`, `driverKind`, `model`, `options`), and a self-contained `task` containing only the prompt and case input. Skip any historical arm that already has a recorded receipt for that probe case in `runs/<arm>.jsonl`. Use `isolation: "shared"` for pure text/read-only prompts; use `isolation: "worktree"` whenever arms edit repository files.
2. Wait for T3 Code completion notifications without polling `task_status` or sleeping in a loop, and bound the wait with a one-shot `schedule_task` fallback timer (per `wait-right`). If a child stalls past the bound, check it once with `task_status`, cancel it with `task_cancel`, and record an `interrupted` receipt before applying the single overload retry rule.
3. After each completion wakes the thread, read its finished `childThreadId` once with `t3_thread_read` to capture `recentRuns[0].executedModel`, exact `wallMs` (`completedAt - startedAt`), `recentRuns[0].turnTokenUsage` (or `turnTokenUsage` from `task_status`), and `cost` when present. Store `turnTokenUsage` directly under `tokens` verbatim (`null` when an older T3 Code server omits `turnTokenUsage`). Set `costUsd` to `cost.amount` only when `cost.currency === "USD"`; otherwise set `costUsd: null` (never write `0` or fabricate `$0.00` for missing receipts).
4. On provider overload (`interrupted`), append the `interrupted` attempt row to `<eval-dir>/runs/<arm>.jsonl` (recording its `wallMs`, `tokens`, and `costUsd` so first-attempt spend is preserved), then run at most one explicit retry marked `"retried": true` with `"retryReason"`. Never retry silently, and never drop the first attempt's usage. If the retry also ends non-ok, record its actual terminal status (`failed` or `interrupted`—never force `interrupted` when a retry ends `failed`) and let the check surface it.
5. If `spec.judge.enabled` is `true`, dispatch the configured cross-family binary pass/fail judge for each `ok` probe output now and inspect its JSON verdict before writing the probe receipt. Attach `{ passed, reason, judgeModel, wallMs }`, or `{ passed: null, verdict: "unidentified" | "missing", reason }` when conflicting or missing.
6. Append each newly probed cell's terminal row (with `"retried": true` and `"retryReason"` if retried) to `<eval-dir>/runs/<arm>.jsonl` with untouched raw `output`, terminal `status`, `requestedModel`, `executedModel`, `providerInstanceId`, `options` (when configured), `wallMs`, `tokens`, `costUsd`, and `judge` (when enabled).
7. Run the probe-scoped check for the exact probe case ID (during accumulation or prompt tuning, add `--arms <new-arm,...>` to scope the check to newly measured arms so a frozen baseline's historical failure does not block them):

```sh
node <skill-dir>/scripts/eval-report.mjs check <eval-dir> --probe <probe-case-id> [--arms <new-arm,...>]
```

8. Inspect raw outputs, `executedModel` vs `requestedModel`, `providerInstanceId`, `options`, individual deterministic check pass/fail details, judge verdicts (when enabled), token receipts, and latency for every arm. If inspection reveals a harness, prompt-formatting, provider-routing, check, or judge-rubric defect, repair the setup, archive the defective probe file to `<eval-dir>/runs/archive/<arm>-<timestamp>.jsonl` before starting a fresh `runs/<arm>.jsonl`, re-run the clean Step 3 probe, and disclose the archived repair in the final handoff (`eval-report.mjs` automatically lists archived `*.jsonl` files from `runs/archive/` first under **Deviations from plan** in `report.html`). Reserve append-only retry rows strictly for runtime provider-overload retries (`interrupted`), never for pre-fan-out harness repairs.

**Done when**: `check <eval-dir> --probe <probe-case-id> [--arms <new-arm,...>]` completes cleanly on every newly probed arm and raw outputs (plus judge verdicts when enabled) confirm the harness, routing, and checks work as intended.

## Step 4: Fan out, score, and capture receipts

1. Dispatch the remaining unmeasured `(arm, case, rep)` cells in parallel via `delegate_task` (`mode: "async"`), staying within provider concurrency. Wait for T3 Code completion notifications without polling, and bound the wait with a one-shot `schedule_task` fallback timer (per `wait-right`); if a child stalls past the bound, check it once with `task_status`, cancel it with `task_cancel`, and record an `interrupted` receipt before applying the single overload retry rule.
2. After each completion wakes the thread, extract `executedModel`, `providerInstanceId`, exact `wallMs`, `options` (when configured), `turnTokenUsage` (stored verbatim under `tokens`, or `null` when omitted), and `costUsd` (`cost.amount` when `cost.currency === "USD"`, otherwise `null`).
3. On provider overload (`interrupted`), apply the same Step 3 retry rule: append the `interrupted` attempt row with its `wallMs`, `tokens`, and `costUsd` to `<eval-dir>/runs/<arm>.jsonl`, then run at most one explicit retry marked `"retried": true` with `"retryReason"`. Never retry silently or drop the first attempt's spend. If the retry ends non-ok, append its actual terminal status (`failed` or `interrupted`) and let the report surface it.
4. If `spec.judge.enabled` is `true`, dispatch the exact configured cross-family binary pass/fail judge from `spec.judge` (using the same provider, model, options, and rubric verified in Step 3) for each remaining `ok` cell before appending its terminal receipt to `<eval-dir>/runs/<arm>.jsonl`. Attach `{ passed, reason, judgeModel, wallMs }` (or `{ passed: null, verdict: "unidentified" | "missing", reason }` when conflicting or missing), then append the terminal row for each finished cell (with `"retried": true` and `"retryReason"` if retried) with explicit terminal `status` (`ok`, `failed`, `interrupted`, or `skipped`).
5. Run the full-matrix check before rendering:

```sh
node <skill-dir>/scripts/eval-report.mjs check <eval-dir>
```

**Done when**: Every expected `(arm, case, rep)` cell has a terminal receipt in `runs/<arm>.jsonl`, every judged `ok` cell has a recorded verdict or explicit missing/unidentified marker, and `check <eval-dir>` reports the full matrix cleanly.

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

1. Keep `<eval-dir>/cases.jsonl` and existing measured `runs/<arm>.jsonl` baseline files unchanged so cells remain paired and fixed baselines are never rerun.
2. Add the new arm to `spec.json`, then run Step 3 for only the new arm (verify with `check <eval-dir> --probe <probe-case-id> --arms <new-arm>`) and Step 4 for only the new arm's remaining cells.
3. Re-run `eval-report.mjs render <eval-dir>` to gather all preregistered arms into one comparison, or select specific arms and baseline explicitly:

```sh
node <skill-dir>/scripts/eval-report.mjs render <eval-dir> \
  --arms incumbent,prompt-v2,prompt-v3 \
  --baseline incumbent \
  --out <eval-dir>/published
```

`report.html` is a self-contained file ready to archive, attach to a PR, or share outside T3 Code.
