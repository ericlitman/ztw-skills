# Receipt schema reference

An eval directory holds three artifact types: `spec.json`, `cases.jsonl`, and `runs/<arm>.jsonl`. `eval-report.mjs` reads them without mutating raw model output.

## `spec.json`

Defines the preregistered question, arms, default checks, optional judge, and ranking order.

````json
{
  "title": "Structured extraction comparison",
  "question": "Does the candidate model match or beat the incumbent on invoice JSON extraction?",
  "decision": "Switch the default extraction arm if candidate pass rate matches or beats incumbent at lower latency.",
  "baseline": "incumbent",
  "repetitions": 1,
  "labelProvenance": "deterministic code checks and cross-family binary judge",
  "ranking": ["passRate", "codePassRate", "judgePassRate", "medianWallMs", "costUsd"],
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
- `baseline` (string, optional): Baseline `arm.id` for regression/fix diffs. Defaults to the first arm.
- `repetitions` (integer >= 1, optional): Expected repetitions per `(arm, case)`. Defaults to `1`.
- `labelProvenance` (string, optional): How verdicts were produced (for example, `deterministic code checks only` or `100% model-judged, no human marks`).
- `ranking` (string[], optional): Ordered metrics with tie-breaks. Supported keys:
  - Higher wins: `passRate`, `codePassRate`, `judgePassRate`, `coverageRate`, `fixes`
  - Lower wins: `medianWallMs`, `p95WallMs`, `costUsd`, `regressions`, `totalTokens`
  - Default: `["passRate", "codePassRate", "judgePassRate", "medianWallMs", "costUsd"]`.
- `arms` (array, optional): Preregistered arm definitions. Each item has `id` (required), plus optional `label`, `providerInstanceId`, `driverKind`, `model`, `options`, `promptFile`, `promptVariant`. Additional arms found in `runs/*.jsonl` are included automatically.
- `codeChecks` (object, optional): Default deterministic checks applied to every case and merged with per-case `codeChecks`.
- `judge` (object, optional): Set `enabled: true` when a cross-family binary judge is required for `ok` cells. When `enabled: false`, any attached `judge` fields on receipts are ignored so all arms are scored under code-only rules.
- `whatWouldChangeDecision` (string, optional): Condition that would overturn the current call.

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

- `id` (string, required): Stable unique case identifier.
- `label` (string, optional): Short human-readable title. Defaults to `id`.
- `input` (string, required): Exact prompt or task input sent to every arm.
- `expected` (string, optional): Reference output shown beside actual outputs in the inspector.
- `tags` (string[], optional): Category tags.
- `codeChecks` (object, optional): Deterministic checks merged with `spec.codeChecks`:
  - `json` (boolean): Output (trimmed) parses cleanly with `JSON.parse`.
  - `requiredKeys` (string[]): Parsed JSON is a plain object containing each key.
  - `contains` (string[]): Raw output includes each literal substring.
  - `forbids` (string[]): Raw output includes none of these literal substrings.
  - `regex` (array of string or `{ pattern, flags?, name? }`): Raw output matches each regular expression.
  - `maxLatencyMs` (number): Reported `wallMs` is finite and `<= maxLatencyMs`.

## `runs/<arm>.jsonl`

One JSON object per cell execution. Append one line per finished cell (never overwrite raw output during an active run; resetting a newly created arm's probe file before fan-out is allowed only when repairing a Step 3 harness or setup defect). If an `interrupted` cell is retried once, append the `interrupted` attempt row (with its `wallMs`, `tokens`, and `costUsd`) and then append a second line with the same `(armId, caseId, rep)`, `"retried": true`, and `"retryReason"` so full spend and token usage across both attempts are preserved. `eval-report.mjs` sums tokens and cost across all rows for the cell, uses the latest row per `(armId, caseId, rep)` as the terminal result, and flags any retried cell in **Deviations from plan**.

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
    "input": 92,
    "output": 24,
    "cacheRead": 0,
    "cacheCreate": 0,
    "reasoning": 0,
    "total": 116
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

- `armId` (string, optional): Arm ID. Defaults to the `.jsonl` filename stem.
- `caseId` (string, required): Matches `id` in `cases.jsonl`.
- `rep` (integer >= 1, optional): Repetition index. Omitted `rep` defaults to `1`; invalid explicit values (such as `0` or non-integers) are flagged as `invalid-rep` errors and never overwrite repetition 1.
- `status` (`"ok" | "failed" | "interrupted" | "skipped"`, required): Explicit terminal state.
- `retried` (boolean, optional): `true` if this cell was retried after an interruption.
- `retryReason` (string, optional): Why the retry occurred (for example, `provider overload`).
- `error` (string, optional): Failure or interruption message when `status !== "ok"`.
- `requestedModel` (string, optional): Model requested in `delegate_task`. Falls back to `spec.arms[].model`. Any mismatch against `spec.arms[].model` surfaces as `model-mismatch` in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, or latency rankings.
- `executedModel` (string, optional): Model actually served. Any difference from `spec.arms[].model` or `requestedModel` surfaces in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, or latency rankings.
- `providerInstanceId` (string, optional): Enabled provider instance that ran the cell. Any mismatch against `spec.arms[].providerInstanceId` surfaces as `provider-mismatch` in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, or latency rankings.
- `options` (object, optional): Exact `target.options` passed to `delegate_task`. Any exact-object mismatch against `spec.arms[].options` (including extra keys or non-empty options when `{}` was planned) surfaces in **Deviations from plan** and prevents the cell from passing or counting toward coverage, pass, or latency rankings.
- `wallMs` (number | null, optional): Wall time in milliseconds for the arm pass (excluding judge wall time).
- `tokens` (object | null, optional): Token receipt object, or `null` when unavailable (including on older T3 Code servers that omit `turnTokenUsage`). `eval-report.mjs` accepts both shapes:
  - Normalized short keys: `{ input, output, cacheRead, cacheCreate, reasoning, usageStatus?, total? }`.
  - Direct T3 Code `TurnTokenUsage` camelCase keys (from `t3_thread_read`'s `recentRuns[0].turnTokenUsage` or `task_status`'s `turnTokenUsage`): `{ inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens, reasoningTokens, usageStatus?, usageScope? }`.
  - T3 Code mapping: `inputTokens` → `input`, `outputTokens` → `output`, `cachedInputTokens` → `cacheRead`, `cacheCreationTokens` → `cacheCreate`, `reasoningTokens` → `reasoning`, `usageStatus` → `usageStatus` (optional), and `total` = `inputTokens + outputTokens`.
  - Total calculation rule: when `total` is explicitly provided and finite, `eval-report.mjs` uses `total` as-is. Otherwise, `total = input + output` (using `input`/`inputTokens` and `output`/`outputTokens`). `cacheRead`/`cachedInputTokens`, `cacheCreate`/`cacheCreationTokens`, and `reasoning`/`reasoningTokens` are not added on top of `input + output`, because T3 Code's `TurnTokenUsage` contract defines `inputTokens` as already including cache reads and writes, and `outputTokens` as already including reasoning tokens. If only cache or reasoning counts are present with no `input`, `output`, or `total`, `total` falls back to their sum; if no finite numeric field is present, the row is treated as unreported (`null`).
- `costUsd` (number | null, optional): Verified USD cost from token receipts (`cost.amount` when `cost.currency === "USD"`). Set `null` or omit when `cost` is absent or non-USD; `eval-report.mjs` prints `Unreported` and never fabricates `$0.00`.
- `output` (string, optional): Untouched raw output returned by the arm.
- `codeChecks` (array | object, optional): Pre-computed checks (`[{ name, passed, detail }]` or `{ passed, checks }`). When omitted, `eval-report.mjs` evaluates all configured `spec` + `case` code checks deterministically.
- `judge` (object, optional): Binary verdict from a cross-family judge:
  - Standard verdict: `{ "passed": true | false, "reason": "...", "judgeModel": "...", "wallMs": 950 }`.
  - Disagreement or missing evidence: `{ "passed": null, "verdict": "unidentified" | "missing", "reason": "...", "verdicts": [...] }`.
- `taskId` / `childThreadId` / `timestamp` (string, optional): Traceability metadata.
