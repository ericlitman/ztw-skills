# Receipt schema reference

An eval directory holds three artifact types: `spec.json`, `cases.jsonl`, and `runs/<arm.id>.jsonl`. `eval-report.mjs` reads them as regular files without mutating raw model output and refuses symlinks on `spec.json`, `cases.jsonl`, `runs/`, any `runs/*.jsonl` entry, and `report.html`. `render` emits `report.html` only.

## `spec.json`

Defines the preregistered question, authoritative arms, default checks, and optional binary judge.

````json
{
  "title": "Structured extraction comparison",
  "question": "Does the candidate model match or beat the incumbent on invoice JSON extraction?",
  "decision": "Switch the default extraction arm if candidate pass rate matches or beats incumbent at lower latency.",
  "baseline": "incumbent",
  "repetitions": 1,
  "labelProvenance": "deterministic code checks and cross-family binary judge",
  "arms": [
    {
      "id": "incumbent",
      "label": "Incumbent (medium)",
      "providerInstanceId": "provider-a",
      "driverKind": "codex",
      "model": "incumbent-model",
      "options": { "reasoningEffort": "medium" },
      "promptFile": "prompts/v1.md"
    },
    {
      "id": "candidate",
      "label": "Candidate (medium)",
      "providerInstanceId": "provider-b",
      "driverKind": "claudeAgent",
      "model": "candidate-model",
      "options": { "effort": "medium" },
      "promptFile": "prompts/v1.md"
    }
  ],
  "codeChecks": {
    "json": true,
    "forbids": ["```"],
    "maxLatencyMs": 15000
  },
  "judge": {
    "enabled": false,
    "providerInstanceId": "provider-c",
    "driverKind": "antigravity",
    "model": "judge-model",
    "options": { "thought_level": "high" },
    "rubric": "Pass only if every extracted field matches the source text with no fabricated values."
  },
  "whatWouldChangeDecision": "A regression on malformed-date fixtures or p95 latency above 12s."
}
````

### Fields

- `title` (string, optional): Report title. Defaults to the eval directory name.
- `question` (string, required): One-sentence question the eval answers.
- `decision` (string, optional): Action gated by the result.
- `baseline` (string, optional): Baseline `arm.id` for regression/fix diffs. When omitted, `render` defaults to the first selected arm. When set and `--arms` excludes it without an explicit `--baseline`, `render` omits baseline diffs instead of promoting another arm.
- `repetitions` (integer >= 1, optional): Expected repetitions per `(arm, case)`. Defaults to `1`.
- `labelProvenance` (string, optional): How verdicts were produced (for example, `deterministic code checks only` or `100% model-judged, no human marks`).
- `arms` (array, required, non-empty): Authoritative arm definitions. Each item requires `id` as a strict single path segment (non-empty string, no leading or trailing whitespace, not `.` or `..`, no `/`, `\`, or `\0`, and no duplicates), plus optional `label`, `providerInstanceId`, `driverKind`, `model`, `options`, `promptFile`, `promptVariant`. `eval-report.mjs` loads receipts only from `runs/<arm.id>.jsonl` for arms declared here (optionally filtered with `--arms id1,id2`).
- `codeChecks` (object, optional): Default deterministic checks applied to every case and merged with per-case `codeChecks`.
- `judge` (object, optional): Strict boolean `enabled` flag. Set `enabled: true` when a cross-family binary judge is required for `ok` cells. When `spec.judge` is omitted or `enabled` is not `true`, all attached `judge` fields on receipts are ignored uniformly across every arm. When `enabled: true` and `judge.model` is set, every `pass`/`fail` verdict's trimmed `judgeModel` must match `spec.judge.model`; mismatches emit a `judge-mismatch` error deviation, clear `overallPass`, and exclude the cell from `judgePassCount` and baseline pairing while keeping `okCount`, `codePassCount`, and `wallMs` intact.
- `whatWouldChangeDecision` (string, optional): Condition that would overturn the current call.

### Ranking order

Arms always rank in fixed canonical order:

1. `passRate` (higher wins)
2. `codePassRate` (higher wins)
3. `judgePassRate` (higher wins; `null` sorts after numbers)
4. `medianWallMs` (lower wins; incomplete/partial latency sorts after complete latency)
5. `costUsd` (lower wins; incomplete/partial or unreported cost sorts after complete cost)
6. Declaration order in `spec.arms`, then `arm.id`

## `cases.jsonl`

One JSON object per line. Keep `cases.jsonl` immutable across runs so comparisons stay paired.

````json
{
  "id": "inv-01",
  "label": "Standard invoice",
  "input": "Extract JSON with vendor and total: Acme billed $42.",
  "expected": "{\"vendor\":\"Acme\",\"total\":42}",
  "tags": ["json"],
  "codeChecks": {
    "json": true,
    "requiredKeys": ["vendor", "total"],
    "contains": ["Acme"],
    "forbids": ["```"],
    "regex": ["\"total\"\\s*:\\s*42"],
    "maxLatencyMs": 10000
  }
}
````

### Fields

- `id` (string, required): Stable unique non-empty case identifier containing no `\0`.
- `label` (string, optional): Short human-readable title. Defaults to `id`.
- `input` (string, required): Exact prompt or task input sent to every arm.
- `expected` (string, optional): Reference output shown beside actual outputs in the inspector.
- `tags` (string[], optional): Category tags.
- `codeChecks` (object, optional): Deterministic checks merged with `spec.codeChecks` and always evaluated against raw `output`:
  - `json` (boolean): Output (trimmed) parses cleanly with `JSON.parse`.
  - `requiredKeys` (string[]): Parsed JSON is a plain object containing each key.
  - `contains` (string[]): Raw output includes each literal substring.
  - `forbids` (string[]): Raw output includes none of these literal substrings.
  - `regex` (array of string or `{ pattern, flags?, name? }`): Raw output matches each regular expression.
  - `maxLatencyMs` (number): Reported `wallMs` is finite and `<= maxLatencyMs`.

## `runs/<arm.id>.jsonl`

One JSON object per cell execution. Append one line per finished cell (never overwrite raw output during an active run; if Step 3 inspection reveals a pre-fan-out harness or setup defect, archive the defective probe file to `runs/archive/<arm.id>-<timestamp>.jsonl` before starting a fresh `runs/<arm.id>.jsonl` and disclose the repair). If an `interrupted` cell is retried once, append the `interrupted` attempt row (with its `wallMs`, `tokens`, and `costUsd`) and then append a second line with the same `(armId, caseId, rep)`, `"retried": true`, `"retryReason"`, and its actual terminal `status` (`ok`, `failed`, or `interrupted`). `eval-report.mjs` sums tokens and cost across all rows for the cell, tracks retry-attempt spend separately, uses the latest row per `(armId, caseId, rep)` as the terminal result, and flags any retried cell in **Deviations from plan**.

```json
{
  "armId": "candidate",
  "caseId": "inv-01",
  "rep": 1,
  "status": "ok",
  "retried": false,
  "requestedModel": "candidate-model",
  "executedModel": "candidate-model",
  "providerInstanceId": "provider-b",
  "options": { "effort": "medium" },
  "wallMs": 1840,
  "tokens": {
    "inputTokens": 92,
    "outputTokens": 24,
    "cachedInputTokens": 0,
    "cacheCreationTokens": 0,
    "reasoningTokens": 0,
    "usageStatus": "complete"
  },
  "costUsd": null,
  "output": "{\"vendor\":\"Acme\",\"total\":42}",
  "judge": {
    "passed": true,
    "reason": "Matches vendor and numeric total exactly.",
    "judgeModel": "judge-model"
  }
}
```

### Fields

- `armId` (string, optional): Defaults to the file's `arm.id`. If present and different from the file's `arm.id`, `eval-report.mjs` rejects the file.
- `caseId` (string, required): Matches `id` in `cases.jsonl`.
- `rep` (integer >= 1, optional): Repetition index. Omitted `rep` defaults to `1`; invalid explicit values (such as `0` or non-integers) are flagged as `invalid-rep` errors and never overwrite repetition 1.
- `status` (`"ok" | "failed" | "interrupted" | "skipped"`, required): Explicit terminal state. Only `ok` cells with valid routing (and a valid `pass`/`fail` judge verdict when judging is enabled) and non-retried `failed` cells with valid routing are eligible for paired baseline fix/regression counting; all other cells (including failed overload retries) count as `unpaired`.
- `retried` (boolean, optional): `true` if this cell was retried after an interruption.
- `retryReason` (string, optional): Why the retry occurred (for example, `provider overload`).
- `error` (string, optional): Failure or interruption message when `status !== "ok"`.
- `requestedModel` (string, optional): Model requested in `delegate_task`. Falls back to `spec.arms[].model`. Any mismatch against `spec.arms[].model` surfaces as `model-mismatch` in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, latency, or baseline pairing.
- `executedModel` (string, optional): Model actually served. Any difference from `spec.arms[].model` or `requestedModel` surfaces in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, latency, or baseline pairing.
- `providerInstanceId` (string, optional): Enabled provider instance that ran the cell. Any mismatch against `spec.arms[].providerInstanceId` surfaces as `provider-mismatch` in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, latency, or baseline pairing.
- `options` (object, optional): Exact `target.options` passed to `delegate_task`. Any exact-object mismatch against `spec.arms[].options` (including extra keys or non-empty options when `{}` was planned) surfaces in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, latency, or baseline pairing.
- `wallMs` (number | null, optional): Wall time in milliseconds for the arm pass (excluding judge wall time).
- `tokens` (object | null, optional): Raw T3 Code `TurnTokenUsage` verbatim (`{ inputTokens, outputTokens, cachedInputTokens?, cacheCreationTokens?, reasoningTokens?, usageStatus? }`), or `null` when unavailable (including on older T3 Code servers that omit `turnTokenUsage`).
  - Total calculation: `inputTokens + outputTokens` (do not add cache or reasoning counts again, because T3 Code's `TurnTokenUsage` contract defines `inputTokens` as already including cache reads and writes and `outputTokens` as already including reasoning tokens).
  - Any `usageStatus` other than `"complete"` (such as `"partial"` or `"unavailable"`), missing row usage, or missing/misrouted/skipped/interrupted cells mark the arm's token total as `Partial`.
- `costUsd` (number | null, optional): Verified USD cost from token receipts (`cost.amount` when `cost.currency === "USD"`). Set `null` or omit when `cost` is absent or non-USD; `eval-report.mjs` prints `Unreported` and never fabricates `$0.00`.
- `output` (string, optional): Untouched raw output returned by the arm. Deterministic checks always run on this raw string.
- `judge` (object, optional): Binary verdict from a cross-family judge (ignored unless `spec.judge.enabled === true`):
  - Standard verdict: `{ "passed": true | false, "reason": "...", "judgeModel": "...", "wallMs": 950 }`.
  - Unidentified or missing verdict: `{ "passed": null, "verdict": "unidentified" | "missing", "reason": "..." }`.
- `taskId` / `childThreadId` / `timestamp` (string, optional): Traceability metadata.
