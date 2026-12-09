#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const RANKING = ['passRate', 'codePassRate', 'judgePassRate', 'medianWallMs', 'costUsd'];
const VALID_STATUSES = new Set(['ok', 'failed', 'interrupted', 'skipped']);

const USAGE = `usage:
  eval-report.mjs check <eval-dir> [--probe <caseId>] [--arms a,b] [--baseline <armId>]
  eval-report.mjs render <eval-dir> [--out <dir>] [--arms a,b] [--baseline <armId>] [--title <text>]`;

function assertRegularFile(filePath, options = {}) {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (options.optional) return false;
      throw new Error(options.missingMessage ?? `missing file: ${filePath}`, { cause: error });
    }
    throw new Error(`cannot stat ${filePath}: ${error.message}`, { cause: error });
  }
  if (!stat.isFile()) {
    throw new Error(`refusing non-regular file: ${filePath}`);
  }
  return true;
}

function readJsonlFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error.message}`, { cause: error });
  }
  const rows = [];
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`invalid JSONL at ${path}:${index + 1}: ${error.message}`, { cause: error });
    }
  }
  return rows;
}

function selectArms(specArms, armsOption) {
  if (!Array.isArray(specArms) || specArms.length === 0) {
    throw new Error('spec.arms must be a non-empty array');
  }
  if (armsOption === undefined || armsOption === null) {
    return specArms;
  }
  const rawList = Array.isArray(armsOption) ? armsOption : String(armsOption).split(',');
  if (rawList.length === 0) {
    throw new Error('--arms requires at least one arm id');
  }
  const byId = new Map(specArms.map((arm) => [arm.id, arm]));
  const available = specArms.map((arm) => arm.id).join(', ');
  const seen = new Set();
  const selected = [];
  for (const segment of rawList) {
    if (typeof segment !== 'string' || segment.length === 0) {
      throw new Error('--arms contains an empty arm id');
    }
    if (!byId.has(segment)) {
      throw new Error(`unknown arm id "${segment}" in --arms (available arms: ${available})`);
    }
    if (seen.has(segment)) continue;
    seen.add(segment);
    selected.push(byId.get(segment));
  }
  return selected;
}

export function loadEval(evalDir, options = {}) {
  const root = resolve(evalDir);
  const specPath = join(root, 'spec.json');
  const casesPath = join(root, 'cases.jsonl');
  assertRegularFile(specPath, { missingMessage: `missing spec.json in ${root}` });
  assertRegularFile(casesPath, { missingMessage: `missing cases.jsonl in ${root}` });

  let rawSpec;
  try {
    rawSpec = readFileSync(specPath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${specPath}: ${error.message}`, { cause: error });
  }
  let spec;
  try {
    spec = JSON.parse(rawSpec);
  } catch (error) {
    throw new Error(`invalid JSON in ${specPath}: ${error.message}`, { cause: error });
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error(`spec.json in ${root} must be a JSON object`);
  }
  if (!Array.isArray(spec.arms) || spec.arms.length === 0) {
    throw new Error(`spec.json in ${root} must define a non-empty arms array`);
  }

  const seenArmIds = new Set();
  for (let index = 0; index < spec.arms.length; index += 1) {
    const arm = spec.arms[index];
    const id = arm?.id;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      id !== id.trim() ||
      id === '.' ||
      id === '..' ||
      /[/\\\0]/.test(id)
    ) {
      throw new Error(`invalid arm id ${JSON.stringify(id)} in ${specPath} (entry ${index + 1})`);
    }
    if (seenArmIds.has(id)) {
      throw new Error(`duplicate arm id "${id}" in ${specPath} (entry ${index + 1})`);
    }
    seenArmIds.add(id);
  }

  const cases = readJsonlFile(casesPath);
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`cases.jsonl in ${root} must contain at least one case`);
  }
  const seenCaseIds = new Set();
  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    if (!item || typeof item.id !== 'string' || !item.id.trim() || item.id.includes('\0')) {
      throw new Error(`every case in ${casesPath} requires a valid non-empty string id`);
    }
    if (seenCaseIds.has(item.id)) {
      throw new Error(`duplicate case id "${item.id}" in ${casesPath} (entry ${index + 1})`);
    }
    seenCaseIds.add(item.id);
  }

  const selectedArms = selectArms(spec.arms, options.arms);
  const runsDir = join(root, 'runs');
  let runsDirStat = null;
  try {
    runsDirStat = lstatSync(runsDir);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new Error(`cannot stat ${runsDir}: ${error.message}`, { cause: error });
    }
  }
  const archivedRepairs = [];
  if (runsDirStat !== null) {
    if (!runsDirStat.isDirectory()) {
      throw new Error(`refusing non-directory runs path: ${runsDir}`);
    }
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.name.endsWith('.jsonl') && entry.isSymbolicLink()) {
        throw new Error(`refusing symlink in runs directory: ${join(runsDir, entry.name)}`);
      }
    }
    const archiveDir = join(runsDir, 'archive');
    let archiveStat = null;
    try {
      archiveStat = lstatSync(archiveDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new Error(`cannot stat ${archiveDir}: ${error.message}`, { cause: error });
      }
    }
    if (archiveStat !== null && archiveStat.isDirectory()) {
      for (const entry of readdirSync(archiveDir, { withFileTypes: true })) {
        if (entry.name.endsWith('.jsonl') && entry.isFile()) {
          archivedRepairs.push(`runs/archive/${entry.name}`);
        }
      }
      archivedRepairs.sort();
    }
  }

  const runPaths = [];
  const receipts = [];
  for (const arm of selectedArms) {
    const runPath = join(runsDir, `${arm.id}.jsonl`);
    if (!assertRegularFile(runPath, { optional: true })) continue;
    runPaths.push(runPath);
    const rows = readJsonlFile(runPath);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`invalid receipt object at ${runPath}:${index + 1}`);
      }
      if (row.armId !== undefined && row.armId !== arm.id) {
        throw new Error(
          `receipt armId ${JSON.stringify(row.armId)} does not match file arm "${arm.id}" at ${runPath}:${index + 1}`,
        );
      }
      receipts.push({
        ...row,
        armId: arm.id,
        _sourceFile: runPath,
      });
    }
  }

  return {
    evalDir: root,
    specPath,
    casesPath,
    runPaths,
    archivedRepairs,
    selectedArmIds: selectedArms.map((arm) => arm.id),
    spec,
    cases,
    receipts,
  };
}

function uniqueStrings(a = [], b = []) {
  return [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];
}

export function mergeCodeChecks(specChecks = {}, caseChecks = {}) {
  const s = specChecks && typeof specChecks === 'object' ? specChecks : {};
  const c = caseChecks && typeof caseChecks === 'object' ? caseChecks : {};
  return {
    json: c.json !== undefined ? Boolean(c.json) : Boolean(s.json),
    requiredKeys: uniqueStrings(s.requiredKeys, c.requiredKeys),
    contains: uniqueStrings(s.contains, c.contains),
    forbids: uniqueStrings(s.forbids, c.forbids),
    regex: [...(Array.isArray(s.regex) ? s.regex : []), ...(Array.isArray(c.regex) ? c.regex : [])],
    maxLatencyMs: c.maxLatencyMs !== undefined ? c.maxLatencyMs : s.maxLatencyMs,
  };
}

export function evaluateCodeChecks(output, checksConfig, wallMs = null) {
  const raw = typeof output === 'string' ? output : '';
  const cfg = mergeCodeChecks({}, checksConfig);
  const results = [];
  const needsJson = cfg.json || cfg.requiredKeys.length > 0;
  let parsed = null;
  let jsonValid = false;
  let jsonError = null;

  if (needsJson) {
    try {
      parsed = JSON.parse(raw.trim());
      jsonValid = true;
    } catch (error) {
      jsonError = error.message;
    }
  }

  if (cfg.json) {
    results.push({
      name: 'valid JSON',
      passed: jsonValid,
      detail: jsonValid ? 'Parsed cleanly' : jsonError,
    });
  }

  if (cfg.requiredKeys.length > 0) {
    const isObject =
      jsonValid && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    const missing = isObject
      ? cfg.requiredKeys.filter((key) => !Object.hasOwn(parsed, key))
      : cfg.requiredKeys;
    results.push({
      name: `required keys (${cfg.requiredKeys.join(', ')})`,
      passed: isObject && missing.length === 0,
      detail: !jsonValid
        ? `Not valid JSON: ${jsonError}`
        : !isObject
          ? 'Parsed JSON is not an object'
          : missing.length === 0
            ? 'All required keys present'
            : `Missing: ${missing.join(', ')}`,
    });
  }

  for (const needle of cfg.contains) {
    const passed = raw.includes(needle);
    results.push({
      name: `contains "${needle}"`,
      passed,
      detail: passed ? 'Found in output' : 'Not found in output',
    });
  }

  for (const needle of cfg.forbids) {
    const passed = !raw.includes(needle);
    results.push({
      name: `forbids "${needle}"`,
      passed,
      detail: passed ? 'Absent from output' : 'Forbidden substring found',
    });
  }

  for (const entry of cfg.regex) {
    const pattern = typeof entry === 'string' ? entry : entry.pattern;
    const flags = typeof entry === 'string' ? '' : (entry.flags ?? '');
    const label =
      typeof entry === 'string'
        ? `regex /${pattern}/`
        : (entry.name ?? `regex /${pattern}/${flags}`);
    let passed = false;
    let detail = '';
    try {
      const re = new RegExp(pattern, flags);
      passed = re.test(raw);
      detail = passed ? 'Matched' : 'Did not match';
    } catch (error) {
      detail = `Invalid regex: ${error.message}`;
    }
    results.push({ name: label, passed, detail });
  }

  if (typeof cfg.maxLatencyMs === 'number' && Number.isFinite(cfg.maxLatencyMs)) {
    const reported = typeof wallMs === 'number' && Number.isFinite(wallMs);
    const passed = reported && wallMs <= cfg.maxLatencyMs;
    results.push({
      name: `latency <= ${cfg.maxLatencyMs} ms`,
      passed,
      detail: !reported
        ? 'Wall time unreported'
        : passed
          ? `${Math.round(wallMs)} ms`
          : `${Math.round(wallMs)} ms exceeds ${cfg.maxLatencyMs} ms`,
    });
  }

  return {
    passed: results.every((item) => item.passed),
    checks: results,
  };
}

function normalizeJudge(judge, judgeEnabled) {
  if (!judgeEnabled) {
    return { state: 'none', passed: null, reason: null, judgeModel: null, wallMs: null };
  }
  if (!judge || typeof judge !== 'object') {
    return {
      state: 'missing',
      passed: null,
      reason: 'Judge verdict missing',
      judgeModel: null,
      wallMs: null,
    };
  }
  const judgeModel =
    typeof judge.judgeModel === 'string' && judge.judgeModel.trim()
      ? judge.judgeModel.trim()
      : null;
  const wallMs =
    typeof judge.wallMs === 'number' && Number.isFinite(judge.wallMs) ? judge.wallMs : null;
  const reason = typeof judge.reason === 'string' ? judge.reason : '';
  if (typeof judge.passed === 'boolean') {
    return {
      state: judge.passed ? 'pass' : 'fail',
      passed: judge.passed,
      reason,
      judgeModel,
      wallMs,
    };
  }
  if (judge.passed === null && (judge.verdict === 'unidentified' || judge.verdict === 'missing')) {
    const isUnidentified = judge.verdict === 'unidentified';
    return {
      state: isUnidentified ? 'disagreement' : 'missing',
      passed: null,
      reason: reason || (isUnidentified ? 'Judge verdict unidentified' : 'Judge verdict missing'),
      judgeModel,
      wallMs,
    };
  }
  return {
    state: 'missing',
    passed: null,
    reason: reason || 'Malformed judge verdict',
    judgeModel,
    wallMs,
  };
}

export function sumTokensFromRow(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const num = (key) =>
    typeof tokens[key] === 'number' && Number.isFinite(tokens[key]) ? tokens[key] : null;
  const inputRaw = num('inputTokens');
  const outputRaw = num('outputTokens');
  const cacheReadRaw = num('cachedInputTokens');
  const cacheCreateRaw = num('cacheCreationTokens');
  const reasoningRaw = num('reasoningTokens');

  if (
    inputRaw === null &&
    outputRaw === null &&
    cacheReadRaw === null &&
    cacheCreateRaw === null &&
    reasoningRaw === null
  ) {
    return null;
  }

  const input = inputRaw ?? 0;
  const output = outputRaw ?? 0;
  const cacheRead = cacheReadRaw ?? 0;
  const cacheCreate = cacheCreateRaw ?? 0;
  const total =
    inputRaw !== null || outputRaw !== null
      ? input + output
      : cacheRead + cacheCreate + (reasoningRaw ?? 0);
  const usageStatus =
    typeof tokens.usageStatus === 'string' && tokens.usageStatus.trim()
      ? tokens.usageStatus.trim()
      : null;

  const normalized = { input, output, cacheRead, cacheCreate, total, usageStatus };
  if (reasoningRaw !== null) {
    normalized.reasoning = reasoningRaw;
  }
  return normalized;
}

export function analyzeEval(data, options = {}) {
  const {
    spec,
    cases,
    receipts,
    evalDir = '',
    specPath = '',
    casesPath = '',
    runPaths = [],
    archivedRepairs = [],
    selectedArmIds = null,
  } = data;

  const totalRepetitions =
    Number.isInteger(spec.repetitions) && spec.repetitions > 0 ? spec.repetitions : 1;
  const title = options.title ?? spec.title ?? (evalDir ? basename(evalDir) : 'Eval report');
  const judgeEnabled = spec.judge?.enabled === true;
  const plannedJudgeModel =
    judgeEnabled && typeof spec.judge?.model === 'string' && spec.judge.model.trim()
      ? spec.judge.model.trim()
      : null;

  const selectedSpecArms = selectArms(spec.arms, options.arms ?? selectedArmIds);
  const armMap = new Map();
  let order = 0;
  for (const armSpec of selectedSpecArms) {
    armMap.set(armSpec.id, {
      id: armSpec.id,
      label: armSpec.label ?? armSpec.id,
      providerInstanceId: armSpec.providerInstanceId ?? null,
      driverKind: armSpec.driverKind ?? null,
      model: armSpec.model ?? null,
      options: armSpec.options ?? null,
      promptFile: armSpec.promptFile ?? null,
      order: order++,
    });
  }
  const arms = [...armMap.values()];

  const explicitBaseline = options.baseline ?? spec.baseline ?? null;
  if (explicitBaseline !== null && !armMap.has(explicitBaseline)) {
    const available = arms.length > 0 ? arms.map((arm) => arm.id).join(', ') : 'none';
    throw new Error(`unknown baseline "${explicitBaseline}" (available arms: ${available})`);
  }
  const baselineId = explicitBaseline ?? arms[0]?.id ?? null;

  const allCasesById = new Map(cases.map((item) => [item.id, item]));
  const probeCaseId = options.probe !== undefined && options.probe !== null ? options.probe : null;
  if (probeCaseId !== null) {
    if (typeof probeCaseId !== 'string' || !allCasesById.has(probeCaseId)) {
      throw new Error(`unknown probe case id ${JSON.stringify(probeCaseId)}`);
    }
  }
  const probe = probeCaseId !== null;
  const activeCases = probe ? [allCasesById.get(probeCaseId)] : cases;
  const repetitions = probe ? 1 : totalRepetitions;

  const caseById = new Map(activeCases.map((item) => [item.id, item]));
  const grouped = new Map();
  const extraReceipts = [];
  const invalidRepReceipts = [];

  for (const row of receipts) {
    if (!armMap.has(row.armId)) continue;
    if (row.rep !== undefined && !(Number.isInteger(row.rep) && row.rep >= 1)) {
      invalidRepReceipts.push(row);
      continue;
    }
    const rep = row.rep ?? 1;
    if (!allCasesById.has(row.caseId) || rep > totalRepetitions) {
      extraReceipts.push(row);
      continue;
    }
    if (!caseById.has(row.caseId) || rep > repetitions) {
      continue;
    }
    const key = `${row.armId}\0${row.caseId}\0${rep}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }

  const deviations = [];
  for (const file of archivedRepairs) {
    deviations.push({
      kind: 'archived-repair',
      severity: 'info',
      message: `Archived pre-fan-out probe repair: ${file}.`,
    });
  }
  const cellIndex = new Map();

  for (const arm of arms) {
    for (const item of activeCases) {
      for (let rep = 1; rep <= repetitions; rep += 1) {
        const key = `${arm.id}\0${item.id}\0${rep}`;
        const rows = grouped.get(key) ?? [];
        const cellRef = repetitions > 1 ? `${arm.id}/${item.id}#${rep}` : `${arm.id}/${item.id}`;

        if (rows.length === 0) {
          deviations.push({
            kind: 'missing',
            severity: 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Uncovered cell ${cellRef}: no receipt recorded.`,
          });
          cellIndex.set(key, {
            armId: arm.id,
            caseId: item.id,
            rep,
            missing: true,
            status: 'missing',
            retried: false,
            retryReason: null,
            retryTokens: null,
            retryCostUsd: null,
            error: 'No receipt recorded',
            requestedModel: arm.model,
            executedModel: null,
            providerInstanceId: null,
            modelMismatch: false,
            providerMismatch: false,
            optionsMismatch: false,
            routeValid: false,
            judgeMismatch: false,
            comparable: false,
            wallMs: null,
            tokens: null,
            costUsd: null,
            output: '',
            codeChecks: { passed: false, checks: [] },
            judge: normalizeJudge(null, judgeEnabled),
            codePass: false,
            judgePass: null,
            overallPass: false,
            rows: [],
          });
          continue;
        }

        const terminal = rows.at(-1);
        const status = VALID_STATUSES.has(terminal.status) ? terminal.status : 'failed';
        const retried = Boolean(terminal.retried) || rows.length > 1;
        const retryReason =
          terminal.retryReason ?? (rows.length > 1 ? 'retried after prior attempt' : null);
        const plannedModel =
          typeof arm.model === 'string' && arm.model.trim() ? arm.model.trim() : null;
        const requestedModel =
          typeof terminal.requestedModel === 'string' && terminal.requestedModel.trim()
            ? terminal.requestedModel.trim()
            : plannedModel;
        const executedModel =
          typeof terminal.executedModel === 'string' && terminal.executedModel.trim()
            ? terminal.executedModel.trim()
            : null;
        const modelMismatch = Boolean(
          (plannedModel && requestedModel && plannedModel !== requestedModel) ||
          (plannedModel && executedModel && plannedModel !== executedModel) ||
          (requestedModel && executedModel && requestedModel !== executedModel),
        );
        const plannedProvider =
          typeof arm.providerInstanceId === 'string' && arm.providerInstanceId.trim()
            ? arm.providerInstanceId.trim()
            : null;
        const providerInstanceId =
          typeof terminal.providerInstanceId === 'string' && terminal.providerInstanceId.trim()
            ? terminal.providerInstanceId.trim()
            : null;
        const providerMismatch = Boolean(
          plannedProvider && providerInstanceId && plannedProvider !== providerInstanceId,
        );
        const expectedOptions =
          arm.options && typeof arm.options === 'object' && !Array.isArray(arm.options)
            ? arm.options
            : null;
        const optionsMismatch = Boolean(
          expectedOptions !== null &&
          terminal.options !== undefined &&
          terminal.options !== null &&
          !isDeepStrictEqual(terminal.options, expectedOptions),
        );
        const wallMs =
          typeof terminal.wallMs === 'number' && Number.isFinite(terminal.wallMs)
            ? terminal.wallMs
            : null;
        const output = typeof terminal.output === 'string' ? terminal.output : '';

        if (status !== 'ok') {
          deviations.push({
            kind: 'non-ok',
            severity: status === 'skipped' ? 'warning' : 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Cell ${cellRef} ended ${status}${terminal.error ? `: ${terminal.error}` : ''}.`,
          });
        }

        if (retried) {
          deviations.push({
            kind: 'retried',
            severity: 'warning',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Cell ${cellRef} was retried${retryReason ? ` (${retryReason})` : ''}.`,
          });
        }

        if (modelMismatch) {
          const modelDetail =
            plannedModel && plannedModel !== requestedModel
              ? `planned ${plannedModel}, requested ${requestedModel ?? 'unreported'}, served ${executedModel ?? 'unreported'}`
              : `requested ${requestedModel ?? 'unreported'}, served ${executedModel ?? 'unreported'}`;
          deviations.push({
            kind: 'model-mismatch',
            severity: 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Model mismatch on ${cellRef}: ${modelDetail}.`,
          });
        }

        if (providerMismatch) {
          deviations.push({
            kind: 'provider-mismatch',
            severity: 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Provider mismatch on ${cellRef}: planned ${plannedProvider}, got ${providerInstanceId}.`,
          });
        }

        if (optionsMismatch) {
          deviations.push({
            kind: 'options-mismatch',
            severity: 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Options mismatch on ${cellRef}: expected ${JSON.stringify(expectedOptions)}, got ${JSON.stringify(terminal.options)}.`,
          });
        }

        const mergedChecks = mergeCodeChecks(spec.codeChecks, item.codeChecks);
        const codeChecks =
          status === 'ok'
            ? evaluateCodeChecks(output, mergedChecks, wallMs)
            : { passed: false, checks: [] };

        const judge =
          status === 'ok' && judgeEnabled
            ? normalizeJudge(terminal.judge, true)
            : normalizeJudge(null, false);

        const judgeMismatch = Boolean(
          judgeEnabled &&
          status === 'ok' &&
          plannedJudgeModel !== null &&
          (judge.state === 'pass' || judge.state === 'fail') &&
          judge.judgeModel !== plannedJudgeModel,
        );

        if (judgeMismatch) {
          deviations.push({
            kind: 'judge-mismatch',
            severity: 'error',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Judge model mismatch on ${cellRef}: planned ${plannedJudgeModel}, got ${judge.judgeModel ?? 'unreported'}.`,
          });
        } else if (status === 'ok' && judge.state === 'disagreement') {
          deviations.push({
            kind: 'judge-disagreement',
            severity: 'warning',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Judge disagreement on ${cellRef}: ${judge.reason}.`,
          });
        } else if (status === 'ok' && judge.state === 'missing') {
          deviations.push({
            kind: 'judge-missing',
            severity: 'warning',
            armId: arm.id,
            caseId: item.id,
            rep,
            message: `Missing judge verdict on ${cellRef}: ${judge.reason}.`,
          });
        }

        let cellTokensSum = 0;
        let hasCellTokens = false;
        let cellCostSum = 0;
        let hasCellCost = false;
        let retryTokensSum = 0;
        let hasRetryTokens = false;
        let retryCostSum = 0;
        let hasRetryCost = false;
        for (let index = 0; index < rows.length; index += 1) {
          const row = rows[index];
          const rowTokens = sumTokensFromRow(row.tokens);
          if (rowTokens) {
            hasCellTokens = true;
            cellTokensSum += rowTokens.total;
            if (index > 0) {
              hasRetryTokens = true;
              retryTokensSum += rowTokens.total;
            }
          }
          if (typeof row.costUsd === 'number' && Number.isFinite(row.costUsd)) {
            hasCellCost = true;
            cellCostSum += row.costUsd;
            if (index > 0) {
              hasRetryCost = true;
              retryCostSum += row.costUsd;
            }
          }
        }

        const routeValid = !modelMismatch && !providerMismatch && !optionsMismatch;
        const codePass = status === 'ok' && routeValid && codeChecks.passed;
        const judgePass = judgeMismatch ? null : judge.passed;
        const overallPass =
          status === 'ok' &&
          routeValid &&
          codePass &&
          (!judgeEnabled || (!judgeMismatch && judgePass === true));
        const comparable =
          (status === 'ok' || status === 'failed') &&
          routeValid &&
          !(retried && status !== 'ok') &&
          (!judgeEnabled ||
            status !== 'ok' ||
            (!judgeMismatch && (judge.state === 'pass' || judge.state === 'fail')));

        cellIndex.set(key, {
          armId: arm.id,
          caseId: item.id,
          rep,
          missing: false,
          status,
          retried,
          retryReason,
          retryTokens: hasRetryTokens ? retryTokensSum : null,
          retryCostUsd: hasRetryCost ? retryCostSum : null,
          error: terminal.error ?? null,
          requestedModel,
          executedModel,
          providerInstanceId,
          modelMismatch,
          providerMismatch,
          optionsMismatch,
          routeValid,
          judgeMismatch,
          comparable,
          wallMs,
          tokens: hasCellTokens ? { total: cellTokensSum } : null,
          costUsd: hasCellCost ? cellCostSum : null,
          output,
          codeChecks,
          judge,
          codePass,
          judgePass,
          overallPass,
          rows,
        });
      }
    }
  }

  for (const row of invalidRepReceipts) {
    deviations.push({
      kind: 'invalid-rep',
      severity: 'error',
      armId: row.armId,
      caseId: row.caseId ?? 'unknown',
      rep: row.rep,
      message: `Invalid repetition ${JSON.stringify(row.rep)} on ${row.armId}/${row.caseId ?? 'unknown'}: rep must be a positive integer.`,
    });
  }

  for (const row of extraReceipts) {
    deviations.push({
      kind: 'extra-receipt',
      severity: 'warning',
      armId: row.armId,
      caseId: row.caseId ?? 'unknown',
      rep: row.rep ?? 1,
      message: `Receipt for ${row.armId}/${row.caseId ?? 'unknown'} does not match any expected case/repetition.`,
    });
  }

  const expectedCells = activeCases.length * repetitions;
  const armSummaries = [];
  const unreportedCostArms = [];

  for (const arm of arms) {
    const cells = [];
    const wallTimes = [];
    let okCount = 0;
    let passCount = 0;
    let codePassCount = 0;
    let judgePassCount = 0;
    let missingCount = 0;
    let failedCount = 0;
    let interruptedCount = 0;
    let skippedCount = 0;
    let retriedCount = 0;
    let mismatchCount = 0;
    let regressions = 0;
    let fixes = 0;
    let unpairedCount = 0;
    let baselineMissing = 0;
    let candidateMissing = 0;

    let tokenRowsReported = 0;
    let hasPartialUsageStatus = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreateTokens = 0;
    let reasoningTokens = 0;
    let hasReasoningTokens = false;
    let totalTokensSum = 0;

    let costRowsReported = 0;
    let costUsdSum = 0;
    let receiptRowsCount = 0;

    let retryTokensSum = 0;
    let hasRetryTokens = false;
    let retryCostSum = 0;
    let hasRetryCost = false;

    for (const item of activeCases) {
      for (let rep = 1; rep <= repetitions; rep += 1) {
        const key = `${arm.id}\0${item.id}\0${rep}`;
        const cell = cellIndex.get(key);
        cells.push(cell);
        if (cell.missing) {
          missingCount += 1;
        } else {
          if (cell.status === 'ok' && cell.routeValid) okCount += 1;
          else if (cell.status === 'failed') failedCount += 1;
          else if (cell.status === 'interrupted') interruptedCount += 1;
          else if (cell.status === 'skipped') skippedCount += 1;
          if (cell.retried) retriedCount += 1;
          if (!cell.routeValid) mismatchCount += 1;
          if (cell.codePass) codePassCount += 1;
          if (
            cell.status === 'ok' &&
            cell.routeValid &&
            !cell.judgeMismatch &&
            cell.judgePass === true
          ) {
            judgePassCount += 1;
          }
          if (cell.overallPass) passCount += 1;
          if (cell.status === 'ok' && cell.routeValid && cell.wallMs !== null) {
            wallTimes.push(cell.wallMs);
          }
          if (cell.retryTokens !== null) {
            hasRetryTokens = true;
            retryTokensSum += cell.retryTokens;
          }
          if (cell.retryCostUsd !== null) {
            hasRetryCost = true;
            retryCostSum += cell.retryCostUsd;
          }

          for (const row of cell.rows) {
            receiptRowsCount += 1;
            const t = sumTokensFromRow(row.tokens);
            if (t) {
              tokenRowsReported += 1;
              if (t.usageStatus && t.usageStatus !== 'complete') {
                hasPartialUsageStatus = true;
              }
              inputTokens += t.input;
              outputTokens += t.output;
              cacheReadTokens += t.cacheRead;
              cacheCreateTokens += t.cacheCreate;
              if (t.reasoning !== undefined) {
                hasReasoningTokens = true;
                reasoningTokens += t.reasoning;
              }
              totalTokensSum += t.total;
            }
            if (typeof row.costUsd === 'number' && Number.isFinite(row.costUsd)) {
              costRowsReported += 1;
              costUsdSum += row.costUsd;
            }
          }
        }

        if (baselineId && arm.id !== baselineId) {
          const baseCell = cellIndex.get(`${baselineId}\0${item.id}\0${rep}`);
          if (!baseCell || !baseCell.comparable || !cell.comparable) {
            unpairedCount += 1;
            if (!baseCell || baseCell.missing) baselineMissing += 1;
            else if (cell.missing) candidateMissing += 1;
          } else if (baseCell.overallPass && !cell.overallPass) {
            regressions += 1;
          } else if (!baseCell.overallPass && cell.overallPass) {
            fixes += 1;
          }
        }
      }
    }

    const totalTokens = tokenRowsReported > 0 ? totalTokensSum : null;
    const costUsd = costRowsReported > 0 ? costUsdSum : null;
    const wallPartial = wallTimes.length > 0 && wallTimes.length < expectedCells;
    const tokensPartial =
      tokenRowsReported > 0 &&
      (tokenRowsReported < receiptRowsCount ||
        hasPartialUsageStatus ||
        missingCount > 0 ||
        mismatchCount > 0 ||
        skippedCount > 0 ||
        interruptedCount > 0);
    const costPartial =
      costRowsReported > 0 &&
      (costRowsReported < receiptRowsCount ||
        missingCount > 0 ||
        mismatchCount > 0 ||
        skippedCount > 0 ||
        interruptedCount > 0);

    if (receiptRowsCount > 0 && costRowsReported === 0) {
      unreportedCostArms.push(arm.label);
    } else if (costPartial) {
      const reasons = [];
      if (costRowsReported < receiptRowsCount) reasons.push('remaining rows unreported');
      if (missingCount > 0) {
        reasons.push(`${missingCount} expected cell${missingCount === 1 ? '' : 's'} missing`);
      }
      if (mismatchCount > 0) reasons.push(`${mismatchCount} misrouted`);
      if (skippedCount > 0) reasons.push(`${skippedCount} skipped`);
      if (interruptedCount > 0) reasons.push(`${interruptedCount} interrupted`);
      deviations.push({
        kind: 'unreported-cost',
        severity: 'warning',
        armId: arm.id,
        message: `Cost receipts reported on ${costRowsReported}/${receiptRowsCount} rows for ${arm.label}; ${reasons.join(', ')}.`,
      });
    }

    const sortedWall = [...wallTimes].sort((a, b) => a - b);
    const midWall = Math.floor(sortedWall.length / 2);
    const medianWallMs =
      sortedWall.length === 0
        ? null
        : sortedWall.length % 2 === 1
          ? sortedWall[midWall]
          : (sortedWall[midWall - 1] + sortedWall[midWall]) / 2;
    const p95WallMs =
      sortedWall.length === 0
        ? null
        : sortedWall[Math.max(0, Math.ceil(0.95 * sortedWall.length) - 1)];

    const observedModels = [...new Set(cells.map((cell) => cell.executedModel).filter(Boolean))];

    armSummaries.push({
      ...arm,
      isBaseline: arm.id === baselineId,
      expectedCells,
      okCount,
      coverageRate: expectedCells > 0 ? okCount / expectedCells : 0,
      passCount,
      passRate: expectedCells > 0 ? passCount / expectedCells : 0,
      codePassCount,
      codePassRate: expectedCells > 0 ? codePassCount / expectedCells : 0,
      judgePassCount,
      judgePassRate: judgeEnabled && expectedCells > 0 ? judgePassCount / expectedCells : null,
      missingCount,
      failedCount,
      interruptedCount,
      skippedCount,
      retriedCount,
      mismatchCount,
      regressions,
      fixes,
      unpairedCount,
      baselineMissing,
      candidateMissing,
      medianWallMs,
      p95WallMs,
      wallPartial,
      totalTokens,
      tokensPartial,
      tokenBreakdown:
        tokenRowsReported > 0
          ? {
              input: inputTokens,
              output: outputTokens,
              cacheRead: cacheReadTokens,
              cacheCreate: cacheCreateTokens,
              ...(hasReasoningTokens ? { reasoning: reasoningTokens } : {}),
              total: totalTokensSum,
            }
          : null,
      costUsd,
      costPartial,
      retryTokens: hasRetryTokens ? retryTokensSum : null,
      retryCostUsd: hasRetryCost ? retryCostSum : null,
      observedModels,
    });
  }

  if (unreportedCostArms.length > 0) {
    deviations.push({
      kind: 'unreported-cost',
      severity: 'info',
      message: `Cost receipts unreported by harness for ${unreportedCostArms.join(', ')} (shown as Unreported rather than $0.00).`,
    });
  }

  const rankedArms = [...armSummaries].sort((a, b) => {
    const cmp = (av, bv, desc) => {
      const aMissing = av === null || av === undefined || Number.isNaN(av);
      const bMissing = bv === null || bv === undefined || Number.isNaN(bv);
      if (aMissing && bMissing) return 0;
      if (aMissing) return 1;
      if (bMissing) return -1;
      if (av === bv) return 0;
      return desc ? bv - av : av - bv;
    };
    return (
      cmp(a.passRate, b.passRate, true) ||
      cmp(a.codePassRate, b.codePassRate, true) ||
      cmp(a.judgePassRate, b.judgePassRate, true) ||
      cmp(a.wallPartial ? null : a.medianWallMs, b.wallPartial ? null : b.medianWallMs, false) ||
      cmp(a.costPartial ? null : a.costUsd, b.costPartial ? null : b.costUsd, false) ||
      a.order - b.order ||
      a.id.localeCompare(b.id)
    );
  });

  const caseReceipts = [];
  for (const item of activeCases) {
    for (let rep = 1; rep <= repetitions; rep += 1) {
      const baseCell = baselineId ? cellIndex.get(`${baselineId}\0${item.id}\0${rep}`) : null;
      const armCells = rankedArms.map((arm) => {
        const cell = cellIndex.get(`${arm.id}\0${item.id}\0${rep}`);
        let vsBaseline = 'baseline';
        if (baselineId && arm.id !== baselineId) {
          if (!baseCell || !baseCell.comparable || !cell.comparable) vsBaseline = 'unpaired';
          else if (baseCell.overallPass && !cell.overallPass) vsBaseline = 'regression';
          else if (!baseCell.overallPass && cell.overallPass) vsBaseline = 'fix';
          else vsBaseline = cell.overallPass ? 'both-pass' : 'both-fail';
        }
        return { arm, cell, vsBaseline };
      });
      const hasRegression = armCells.some((entry) => entry.vsBaseline === 'regression');
      const hasFix = armCells.some((entry) => entry.vsBaseline === 'fix');
      const hasFailure = armCells.some((entry) => !entry.cell.overallPass);
      caseReceipts.push({
        case: item,
        rep,
        hasRegression,
        hasFix,
        hasFailure,
        armCells,
      });
    }
  }

  const executionDeviations = deviations.filter((item) => item.kind !== 'unreported-cost');

  return {
    title,
    question: spec.question ?? '',
    decision: spec.decision ?? '',
    whatWouldChangeDecision: spec.whatWouldChangeDecision ?? '',
    labelProvenance:
      spec.labelProvenance ??
      (judgeEnabled ? 'deterministic code checks and binary judge' : 'deterministic code checks'),
    probe,
    probeCaseId,
    repetitions,
    totalRepetitions,
    uniqueCases: activeCases.length,
    totalCases: cases.length,
    expectedCells,
    ranking: RANKING,
    baselineId,
    anyJudged: judgeEnabled,
    plannedJudgeModel,
    deviations,
    executionDeviations,
    rankedArms,
    caseReceipts,
    paths: {
      evalDir,
      specPath,
      casesPath,
      runPaths,
    },
  };
}

function formatPct(rate) {
  if (rate === null || rate === undefined) return '—';
  return `${Math.round(rate * 100)}%`;
}

function formatMs(ms, partial = false) {
  if (ms === null || ms === undefined) return 'Unreported';
  const formatted = ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
  return partial ? `Partial (${formatted})` : formatted;
}

function formatCompactCount(count) {
  if (count >= 999_950) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(count));
}

function formatCompactTokens(arm) {
  if (arm.totalTokens === null) return 'Unreported';
  const formatted = `${formatCompactCount(arm.totalTokens)} tok`;
  return arm.tokensPartial ? `Partial (${formatted})` : formatted;
}

function formatCost(arm) {
  if (arm.costUsd === null) return 'Unreported';
  const formatted = `$${arm.costUsd.toFixed(4)}`;
  return arm.costPartial ? `Partial (${formatted})` : formatted;
}

function formatRetrySpend(retryTokens, retryCostUsd) {
  const parts = [];
  if (retryCostUsd !== null) parts.push(`$${retryCostUsd.toFixed(4)}`);
  if (retryTokens !== null) parts.push(`${formatCompactCount(retryTokens)} tok`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function statusDotClass(kind) {
  if (kind === 'ok' || kind === 'pass' || kind === 'fix') return 'dot-ok';
  if (kind === 'warn' || kind === 'warning' || kind === 'info' || kind === 'skipped') {
    return 'dot-warn';
  }
  return 'dot-fail';
}

function renderStatusDot(kind, text) {
  return `<span class="status"><span class="dot ${statusDotClass(kind)}" aria-hidden="true"></span><span>${escapeHtml(text)}</span></span>`;
}

export function renderHtml(analysis, outputPaths = {}) {
  const top = analysis.rankedArms[0] ?? null;
  const anyRecorded = analysis.rankedArms.some((arm) => arm.missingCount < analysis.expectedCells);
  const leader = anyRecorded ? top : null;
  const baseline = analysis.rankedArms.find((arm) => arm.id === analysis.baselineId) ?? null;
  const totalCellsExpected = analysis.expectedCells * analysis.rankedArms.length;
  const totalCellsOk = analysis.rankedArms.reduce((sum, arm) => sum + arm.okCount, 0);
  const totalRegressions = analysis.rankedArms.reduce((sum, arm) => sum + arm.regressions, 0);
  const totalFixes = analysis.rankedArms.reduce((sum, arm) => sum + arm.fixes, 0);
  const nonBaselineArms = analysis.rankedArms.filter((arm) => !arm.isBaseline);
  const totalBaselineMissing = nonBaselineArms.reduce((sum, arm) => sum + arm.baselineMissing, 0);
  const totalCandidateMissing = nonBaselineArms.reduce((sum, arm) => sum + arm.candidateMissing, 0);
  const totalUnpairedCells = nonBaselineArms.reduce((sum, arm) => sum + arm.unpairedCount, 0);
  const totalPairedBaselineCells = nonBaselineArms.reduce(
    (sum, arm) => sum + Math.max(0, arm.expectedCells - arm.unpairedCount),
    0,
  );
  const unpairedReasons = [
    totalBaselineMissing > 0 ? 'baseline missing' : null,
    totalCandidateMissing > 0 ? 'candidate missing' : null,
  ].filter(Boolean);
  const unpairedSuffix = unpairedReasons.length > 0 ? ` (${unpairedReasons.join(', ')})` : '';
  const regressionCaseCount = analysis.caseReceipts.filter((entry) => entry.hasRegression).length;
  const failureCaseCount = analysis.caseReceipts.filter((entry) => entry.hasFailure).length;
  const allCaseCount = analysis.caseReceipts.length;

  const anyCostReported = analysis.rankedArms.some((arm) => arm.costUsd !== null);
  const anyTokensReported = analysis.rankedArms.some((arm) => arm.totalTokens !== null);
  const costSummary = !anyCostReported
    ? 'Unreported'
    : analysis.rankedArms.some((arm) => arm.costUsd === null || arm.costPartial)
      ? 'Partial'
      : `$${analysis.rankedArms.reduce((sum, arm) => sum + (arm.costUsd ?? 0), 0).toFixed(4)}`;
  const allTokensComplete =
    anyTokensReported &&
    analysis.rankedArms.every((arm) => arm.totalTokens !== null && !arm.tokensPartial);
  const totalTokensAll = analysis.rankedArms.reduce((sum, arm) => sum + (arm.totalTokens ?? 0), 0);
  const spendMetric = anyCostReported
    ? {
        label: 'Reported cost',
        value: costSummary,
        sub:
          analysis.executionDeviations.length === 0
            ? 'No execution deviations'
            : `${analysis.executionDeviations.length} deviation(s)`,
      }
    : anyTokensReported
      ? {
          label: 'Reported tokens',
          value: allTokensComplete
            ? `${formatCompactCount(totalTokensAll)} tok`
            : `Partial (${formatCompactCount(totalTokensAll)} tok)`,
          sub:
            analysis.executionDeviations.length === 0
              ? 'Cost unreported'
              : `Cost unreported · ${analysis.executionDeviations.length} dev.`,
        }
      : {
          label: 'Reported cost',
          value: 'Unreported',
          sub:
            analysis.executionDeviations.length === 0
              ? 'No execution deviations'
              : `${analysis.executionDeviations.length} deviation(s)`,
        };

  const summaryItems = [
    {
      label: 'Leading arm',
      value: leader ? leader.label : 'None',
      sub: leader
        ? `${leader.passCount}/${analysis.expectedCells} (${formatPct(leader.passRate)})`
        : 'No receipts recorded',
    },
    {
      label: 'Cell coverage',
      value: `${totalCellsOk}/${totalCellsExpected}`,
      sub: `${analysis.uniqueCases} cases × ${analysis.repetitions} rep`,
    },
    {
      label: 'Vs baseline',
      value: !baseline
        ? 'Single arm'
        : nonBaselineArms.length === 0
          ? 'Single arm'
          : totalPairedBaselineCells === 0 && totalUnpairedCells > 0
            ? 'Unpaired'
            : `+${totalFixes} / -${totalRegressions}`,
      sub: !baseline
        ? 'No baseline diff'
        : nonBaselineArms.length === 0
          ? `Baseline: ${baseline.label}`
          : totalUnpairedCells > 0
            ? `${totalUnpairedCells} unpaired${unpairedSuffix}`
            : `Baseline: ${baseline.label}`,
    },
    {
      label: 'Median latency',
      value: leader ? formatMs(leader.medianWallMs, leader.wallPartial) : '—',
      sub:
        leader && leader.p95WallMs !== null
          ? `p95 ${formatMs(leader.p95WallMs, leader.wallPartial)}`
          : 'Wall time',
    },
    spendMetric,
  ];

  const deviationsHtml =
    analysis.deviations.length === 0
      ? `<p class="prose">${renderStatusDot('ok', 'None — all expected cells completed cleanly.')}</p>`
      : `${
          analysis.executionDeviations.length === 0
            ? `<p class="prose">${renderStatusDot('ok', 'All expected cells completed cleanly. Receipt notes below.')}</p>`
            : ''
        }<ul class="deviation-list">${analysis.deviations
          .map((item) => `<li>${renderStatusDot(item.severity, item.message)}</li>`)
          .join('')}</ul>`;

  const tableRows = analysis.rankedArms
    .map((arm) => {
      const passSubParts = [
        `Code ${arm.codePassCount}/${arm.expectedCells} (${formatPct(arm.codePassRate)})`,
      ];
      if (analysis.anyJudged && arm.judgePassRate !== null) {
        passSubParts.push(
          `Judge ${arm.judgePassCount}/${arm.expectedCells} (${formatPct(arm.judgePassRate)})`,
        );
      }
      const coverageKind =
        arm.okCount === arm.expectedCells && arm.mismatchCount === 0 && arm.retriedCount === 0
          ? 'ok'
          : arm.okCount === arm.expectedCells
            ? 'warn'
            : 'fail';
      const wallSub =
        arm.p95WallMs !== null
          ? `p95 ${formatMs(arm.p95WallMs, arm.wallPartial)}`
          : 'p95 Unreported';

      let deltaText = 'Baseline';
      if (!arm.isBaseline) {
        const pairedCount = arm.expectedCells - arm.unpairedCount;
        const reasons = [];
        if (arm.baselineMissing > 0) reasons.push('baseline missing');
        if (arm.candidateMissing > 0) reasons.push('candidate missing');
        const reasonSuffix = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
        if (pairedCount <= 0 && arm.unpairedCount > 0) {
          deltaText = `Unpaired${reasonSuffix}`;
        } else {
          const parts = [];
          if (arm.fixes > 0) parts.push(`+${arm.fixes} fix${arm.fixes === 1 ? '' : 'es'}`);
          if (arm.regressions > 0) {
            parts.push(`-${arm.regressions} reg${arm.regressions === 1 ? '' : 's'}`);
          }
          if (arm.unpairedCount > 0) {
            parts.push(`${arm.unpairedCount} unpaired${reasonSuffix}`);
          }
          deltaText = parts.length > 0 ? parts.join(', ') : 'No change';
        }
      }

      let breakdown = '';
      if (arm.tokenBreakdown) {
        const b = arm.tokenBreakdown;
        if (b.input === 0 && b.output === 0) {
          const extras = [];
          if (typeof b.reasoning === 'number' && b.reasoning > 0) {
            extras.push(`${formatCompactCount(b.reasoning)} reas`);
          }
          if (b.cacheRead > 0) extras.push(`${formatCompactCount(b.cacheRead)} cached`);
          if (b.cacheCreate > 0) extras.push(`${formatCompactCount(b.cacheCreate)} cache-w`);
          breakdown = extras.join(' · ');
        } else {
          const inputPart =
            b.cacheRead > 0
              ? `${formatCompactCount(b.input)} in (${formatCompactCount(b.cacheRead)} cached)`
              : `${formatCompactCount(b.input)} in`;
          const outputPart =
            typeof b.reasoning === 'number' && b.reasoning > 0
              ? `${formatCompactCount(b.output)} out (${formatCompactCount(b.reasoning)} reas)`
              : `${formatCompactCount(b.output)} out`;
          breakdown = `${inputPart} · ${outputPart}`;
        }
      }

      const hasTokens = arm.totalTokens !== null;
      const hasCost = arm.costUsd !== null;
      const retryLine =
        arm.retriedCount > 0
          ? `<div class="meta-line">Retries: ${escapeHtml(formatRetrySpend(arm.retryTokens, arm.retryCostUsd) ?? 'Unreported')}</div>`
          : '';
      let tokensCostCell;
      if (!hasTokens && !hasCost) {
        tokensCostCell = retryLine
          ? `<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>Unreported</div>${retryLine}</div></td>`
          : '<td data-label="Tokens / cost" class="num">Unreported</td>';
      } else if (hasTokens && !hasCost) {
        const breakdownLine = breakdown
          ? `<div class="meta-line">${escapeHtml(breakdown)}</div>`
          : '';
        tokensCostCell = `<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>${escapeHtml(formatCompactTokens(arm))}</div>${breakdownLine}<div class="meta-line">Cost: Unreported</div>${retryLine}</div></td>`;
      } else if (!hasTokens && hasCost) {
        tokensCostCell = `<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>${escapeHtml(formatCost(arm))}</div><div class="meta-line">Tokens: Unreported</div>${retryLine}</div></td>`;
      } else {
        const tokenLine = breakdown
          ? `${formatCompactTokens(arm)} · ${breakdown}`
          : formatCompactTokens(arm);
        tokensCostCell = `<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>${escapeHtml(formatCost(arm))}</div><div class="meta-line">${escapeHtml(tokenLine)}</div>${retryLine}</div></td>`;
      }

      const cells = [
        `<td data-label="Arm"><div class="cell-stack"><div class="arm-name">${escapeHtml(arm.label)}</div>${
          arm.model ? `<div class="meta-line mono">${escapeHtml(arm.model)}</div>` : ''
        }</div></td>`,
        `<td data-label="Coverage" class="num">${renderStatusDot(coverageKind, `${arm.okCount}/${arm.expectedCells}`)}</td>`,
        `<td data-label="Pass rate" class="num"><div class="cell-stack"><div>${escapeHtml(formatPct(arm.passRate))} <span class="meta-inline">(${arm.passCount}/${arm.expectedCells})</span></div><div class="meta-line">${escapeHtml(passSubParts.join(' · '))}</div></div></td>`,
        `<td data-label="Vs baseline" class="num">${escapeHtml(deltaText)}</td>`,
        `<td data-label="Wall time" class="num"><div class="cell-stack"><div>${escapeHtml(formatMs(arm.medianWallMs, arm.wallPartial))}</div><div class="meta-line">${escapeHtml(wallSub)}</div></div></td>`,
        tokensCostCell,
      ];
      return `<tr>${cells.join('')}</tr>`;
    })
    .join('');

  const casesHtml = analysis.caseReceipts
    .map((entry, index) => {
      const caseId = entry.case.id;
      const caseLabel = entry.case.label && entry.case.label !== caseId ? entry.case.label : '';
      const repLabel = analysis.repetitions > 1 ? ` · rep ${entry.rep}` : '';
      const overallKind = entry.hasRegression ? 'fail' : entry.hasFailure ? 'warn' : 'ok';
      const openAttr =
        (entry.hasRegression && index === 0) ||
        (!entry.hasRegression && entry.hasFailure && index === 0) ||
        (analysis.caseReceipts.length <= 3 && index === 0)
          ? ' open'
          : '';

      const badges = entry.armCells
        .map(({ arm, cell, vsBaseline }) => {
          const kind = cell.overallPass ? 'ok' : 'fail';
          const stateText = cell.overallPass ? 'pass' : cell.status === 'ok' ? 'fail' : cell.status;
          const suffix =
            vsBaseline === 'regression' ? ' · regression' : vsBaseline === 'fix' ? ' · fix' : '';
          return `<span class="arm-pill">${renderStatusDot(kind, `${arm.label}: ${stateText}${suffix}`)}</span>`;
        })
        .join('');

      const expectedBlock =
        entry.case.expected !== undefined && entry.case.expected !== null
          ? `<div class="receipt-block"><div class="meta-label">Expected output</div><pre class="code-box">${escapeHtml(entry.case.expected)}</pre></div>`
          : '';

      const armPanels = entry.armCells
        .map(({ arm, cell, vsBaseline }) => {
          const cellStateKind = cell.overallPass ? 'ok' : 'fail';
          const cellStateText = cell.overallPass
            ? 'Pass'
            : cell.status === 'ok'
              ? 'Fail'
              : cell.status;
          const roleNote = arm.isBaseline
            ? 'Baseline'
            : vsBaseline === 'regression'
              ? 'Regression vs baseline'
              : vsBaseline === 'fix'
                ? 'Fix vs baseline'
                : vsBaseline === 'unpaired'
                  ? 'Unpaired vs baseline'
                  : '';
          const retrySpend = cell.retried
            ? formatRetrySpend(cell.retryTokens, cell.retryCostUsd)
            : null;
          const metaSpans = [
            cell.wallMs !== null
              ? `<span class="num">${escapeHtml(formatMs(cell.wallMs))}</span>`
              : null,
            cell.tokens !== null
              ? `<span class="num">${escapeHtml(`${formatCompactCount(cell.tokens.total)} tok`)}</span>`
              : null,
            cell.costUsd !== null
              ? `<span class="num">${escapeHtml(formatCost({ costUsd: cell.costUsd, costPartial: false }))}</span>`
              : null,
            cell.executedModel
              ? `<span class="mono">${escapeHtml(cell.executedModel)}</span>`
              : cell.requestedModel
                ? `<span class="mono">${escapeHtml(cell.requestedModel)}</span>`
                : null,
            cell.modelMismatch
              ? `${arm.model && arm.model.trim() !== cell.requestedModel ? `planned <span class="mono">${escapeHtml(arm.model)}</span>, ` : ''}requested <span class="mono">${escapeHtml(cell.requestedModel ?? 'unreported')}</span>`
              : null,
            cell.providerMismatch
              ? `provider mismatch (<span class="mono">${escapeHtml(cell.providerInstanceId ?? 'unreported')}</span>)`
              : null,
            cell.optionsMismatch ? 'options mismatch' : null,
            cell.retried
              ? retrySpend
                ? `retried (retry ${escapeHtml(retrySpend)})`
                : 'retried'
              : null,
          ].filter(Boolean);

          const checksHtml =
            cell.codeChecks.checks.length > 0
              ? `<ul class="check-list">${cell.codeChecks.checks
                  .map(
                    (check) =>
                      `<li>${renderStatusDot(check.passed ? 'ok' : 'fail', check.name)}${
                        check.detail
                          ? `<span class="check-detail">${escapeHtml(check.detail)}</span>`
                          : ''
                      }</li>`,
                  )
                  .join('')}</ul>`
              : '';

          const judgeKind = cell.judgeMismatch
            ? 'fail'
            : cell.judge.state === 'pass'
              ? 'ok'
              : cell.judge.state === 'fail'
                ? 'fail'
                : 'warn';
          const judgeLabel = cell.judgeMismatch
            ? `Judge: ${cell.judge.state} (model mismatch)`
            : `Judge: ${cell.judge.state}`;
          const judgeModelText = cell.judgeMismatch
            ? `${cell.judge.judgeModel ?? 'unreported'} (expected ${analysis.plannedJudgeModel})`
            : cell.judge.judgeModel;
          const judgeHtml =
            cell.judge.state !== 'none'
              ? `<div class="judge-box">${renderStatusDot(judgeKind, judgeLabel)}${
                  judgeModelText
                    ? ` <span class="mono meta-inline">${escapeHtml(judgeModelText)}</span>`
                    : ''
                }${cell.judge.reason ? `<p class="meta-note">${escapeHtml(cell.judge.reason)}</p>` : ''}</div>`
              : '';

          const outputContent = cell.missing
            ? 'No receipt recorded for this cell.'
            : cell.status !== 'ok' && !cell.output
              ? (cell.error ?? `Cell ended ${cell.status}.`)
              : cell.output || '(empty output)';

          return `<div class="arm-output">
        <div class="arm-output-head">
          <span class="arm-output-title">${escapeHtml(arm.label)}</span>
          ${renderStatusDot(cellStateKind, roleNote ? `${cellStateText} · ${roleNote}` : cellStateText)}
        </div>
        ${metaSpans.length > 0 ? `<div class="meta-line">${metaSpans.join(' · ')}</div>` : ''}
        <pre class="code-box">${escapeHtml(outputContent)}</pre>
        ${checksHtml}
        ${judgeHtml}
      </div>`;
        })
        .join('');

      return `<details class="case-row" data-regression="${entry.hasRegression ? '1' : '0'}" data-failure="${entry.hasFailure ? '1' : '0'}"${openAttr}>
    <summary class="case-summary">
      <div class="case-title-group">
        <span class="dot ${statusDotClass(overallKind)}" aria-hidden="true"></span>
        <span class="mono case-id">${escapeHtml(caseId)}</span>
        ${caseLabel ? `<span class="case-label">${escapeHtml(caseLabel)}</span>` : ''}
        ${repLabel ? `<span class="meta-inline">${escapeHtml(repLabel)}</span>` : ''}
      </div>
      <div class="case-badges">${badges}</div>
    </summary>
    <div class="case-body">
      <div class="receipt-block">
        <div class="meta-label">Input prompt</div>
        <pre class="code-box">${escapeHtml(entry.case.input ?? '')}</pre>
      </div>
      ${expectedBlock}
      <div class="arm-grid">${armPanels}</div>
    </div>
  </details>`;
    })
    .join('');

  const artifactRows = [
    outputPaths.htmlPath && ['HTML report', outputPaths.htmlPath],
    analysis.paths.specPath && ['Spec', analysis.paths.specPath],
    analysis.paths.casesPath && ['Cases', analysis.paths.casesPath],
    ...analysis.paths.runPaths.map((runPath) => [`Run (${basename(runPath)})`, runPath]),
  ].filter(Boolean);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(analysis.title)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    color: var(--foreground);
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.5;
  }
  .report {
    width: 100%;
    max-width: 100%;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .header { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: -0.01em;
    overflow-wrap: anywhere;
  }
  h2 {
    margin: 0 0 10px 0;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.35;
  }
  p { margin: 0; }
  .qualifier {
    font-size: 14px;
    color: var(--muted-foreground);
    max-width: 65ch;
    overflow-wrap: anywhere;
  }
  .prose {
    font-size: 14px;
    max-width: 65ch;
    overflow-wrap: anywhere;
  }
  .meta-line {
    font-size: 13px;
    color: var(--muted-foreground);
    overflow-wrap: anywhere;
  }
  .meta-inline {
    font-size: 13px;
    color: var(--muted-foreground);
  }
  .meta-label {
    font-size: 13px;
    font-weight: 500;
    color: var(--muted-foreground);
    margin-bottom: 4px;
  }
  .meta-note {
    font-size: 13px;
    color: var(--muted-foreground);
    margin-top: 4px;
    max-width: 65ch;
    overflow-wrap: anywhere;
  }
  .mono { font-family: var(--font-mono); }
  .num { font-variant-numeric: tabular-nums; }
  .summary-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 12px 16px;
  }
  .metric { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .metric-label { font-size: 13px; color: var(--muted-foreground); }
  .metric-value { font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .metric-sub { font-size: 13px; color: var(--muted-foreground); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .section {
    padding-top: 16px;
    border-top: 1px solid var(--border);
    min-width: 0;
  }
  .status {
    display: inline-flex;
    align-items: flex-start;
    gap: 6px;
    vertical-align: top;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: 0 0 auto;
    display: inline-block;
    margin-top: 0.46em;
  }
  .cell-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .dot-ok { background: var(--success); }
  .dot-warn { background: var(--warning); }
  .dot-fail { background: var(--destructive); }
  .deviation-list {
    margin: 6px 0 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .deviation-list li {
    font-size: 14px;
    max-width: 65ch;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ranking-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    margin-top: 10px;
  }
  .ranking-table th {
    text-align: left;
    font-size: 13px;
    font-weight: 500;
    color: var(--muted-foreground);
    padding: 8px 10px 8px 0;
    border-bottom: 1px solid var(--border);
  }
  .ranking-table td {
    padding: 10px 10px 10px 0;
    border-bottom: 1px solid var(--border);
    vertical-align: top;
    overflow-wrap: anywhere;
  }
  .ranking-table tr:last-child td { border-bottom: none; }
  .arm-name { font-weight: 600; max-width: 100%; overflow-wrap: anywhere; }
  .inspector-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .inspector-head h2 { margin: 0; }
  .segmented {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    max-width: 100%;
  }
  .segmented button {
    appearance: none;
    border: 0;
    border-right: 1px solid var(--border);
    background: transparent;
    color: var(--muted-foreground);
    font-family: var(--font-sans);
    font-size: 13px;
    font-weight: 500;
    padding: 6px 12px;
    cursor: pointer;
    font-variant-numeric: tabular-nums;
    transition: background-color 140ms ease, color 140ms ease;
  }
  .segmented button:last-child { border-right: 0; }
  .segmented button[aria-pressed="true"] {
    background: var(--secondary);
    color: var(--foreground);
  }
  .segmented button:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .case-list {
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--border);
  }
  .case-row {
    border-bottom: 1px solid var(--border);
  }
  .case-row[hidden] { display: none; }
  .case-summary {
    list-style: none;
    cursor: pointer;
    padding: 10px 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
  }
  .case-summary::-webkit-details-marker { display: none; }
  .case-title-group {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }
  .case-title-group .dot { margin-top: 0; }
  .case-id { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
  .case-label { font-size: 14px; overflow-wrap: anywhere; }
  .case-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 12px;
    font-size: 13px;
    min-width: 0;
    max-width: 100%;
  }
  .arm-pill {
    white-space: normal;
    overflow-wrap: anywhere;
    max-width: 100%;
  }
  .case-body {
    padding: 0 0 14px 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .receipt-block { min-width: 0; }
  .code-box {
    margin: 0;
    padding: 10px 12px;
    background: var(--code-background);
    border-radius: var(--radius);
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .arm-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 12px;
  }
  .arm-output {
    border-top: 1px solid var(--border);
    padding-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .arm-output-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 14px;
    min-width: 0;
  }
  .arm-output-title { font-weight: 600; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .check-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
  }
  .check-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
  }
  .check-detail { color: var(--muted-foreground); overflow-wrap: anywhere; }
  .judge-box {
    padding-top: 6px;
    border-top: 1px solid var(--border);
    font-size: 13px;
  }
  .empty-filter {
    padding: 12px 0;
    font-size: 14px;
    color: var(--muted-foreground);
  }
  .decision-stack {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .artifact-list {
    margin: 4px 0 0 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
  }
  .artifact-list li {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    overflow-wrap: anywhere;
  }
  .artifact-name { color: var(--muted-foreground); }
  @media (max-width: 560px) {
    .summary-card { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .ranking-table thead { display: none; }
    .ranking-table, .ranking-table tbody, .ranking-table tr, .ranking-table td {
      display: block;
      width: 100%;
    }
    .ranking-table tr {
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
    }
    .ranking-table tr:last-child { border-bottom: none; }
    .ranking-table td {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      padding: 4px 0;
      border-bottom: none;
      text-align: right;
    }
    .ranking-table td .cell-stack {
      align-items: flex-end;
    }
    .ranking-table td::before {
      content: attr(data-label);
      font-size: 13px;
      color: var(--muted-foreground);
      text-align: left;
      flex: 0 0 auto;
    }
    .arm-grid { grid-template-columns: 1fr; }
    .segmented { width: 100%; }
    .segmented button { flex: 1 1 auto; padding: 6px 8px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .segmented button { transition: none; }
  }
</style>
</head>
<body>
<main class="report">
  <header class="header">
    <h1>${escapeHtml(analysis.title)}</h1>
    ${analysis.question ? `<p class="qualifier">${escapeHtml(analysis.question)}</p>` : ''}
  </header>

  <section class="summary-card" aria-label="Eval summary">
    ${summaryItems
      .map(
        (item) => `<div class="metric">
      <div class="metric-label">${escapeHtml(item.label)}</div>
      <div class="metric-value">${escapeHtml(item.value)}</div>
      <div class="metric-sub">${escapeHtml(item.sub)}</div>
    </div>`,
      )
      .join('')}
  </section>

  <section class="section" id="deviations">
    <h2>Deviations from plan</h2>
    ${deviationsHtml}
  </section>

  <section class="section" id="comparison">
    <h2>Arm comparison</h2>
    <p class="meta-line">${escapeHtml(
      `Labels: ${analysis.labelProvenance} · Ranking: ${analysis.ranking.join(' → ')}`,
    )}</p>
    <table class="ranking-table">
      <thead>
        <tr>
          <th>Arm</th>
          <th>Coverage</th>
          <th>Pass rate</th>
          <th>Vs baseline</th>
          <th>Wall time</th>
          <th>Tokens / cost</th>
        </tr>
      </thead>
      <tbody>
        ${tableRows}
      </tbody>
    </table>
  </section>

  <section class="section" id="receipts">
    <div class="inspector-head">
      <h2>Case receipts</h2>
      <div class="segmented" role="group" aria-label="Filter case receipts">
        <button type="button" data-filter="regressions" aria-pressed="false">Regressions (${regressionCaseCount})</button>
        <button type="button" data-filter="failures" aria-pressed="false">Failures (${failureCaseCount})</button>
        <button type="button" data-filter="all" aria-pressed="true">All (${allCaseCount})</button>
      </div>
    </div>
    <div class="case-list" id="case-list">
      ${casesHtml}
    </div>
    <p class="empty-filter" id="empty-filter" hidden>No cases match this filter.</p>
  </section>

  <section class="section" id="decision">
    <h2>Decision and artifacts</h2>
    <div class="decision-stack">
      ${analysis.decision ? `<p class="prose"><strong>Decision:</strong> ${escapeHtml(analysis.decision)}</p>` : ''}
      ${
        analysis.whatWouldChangeDecision
          ? `<p class="prose"><strong>What would change it:</strong> ${escapeHtml(analysis.whatWouldChangeDecision)}</p>`
          : ''
      }
      ${
        artifactRows.length > 0
          ? `<ul class="artifact-list">${artifactRows
              .map(
                ([name, filePath]) =>
                  `<li><span class="artifact-name">${escapeHtml(name)}:</span> <span class="mono">${escapeHtml(filePath)}</span></li>`,
              )
              .join('')}</ul>`
          : ''
      }
    </div>
  </section>
</main>
<script>
(() => {
  const buttons = Array.from(document.querySelectorAll('.segmented button[data-filter]'));
  const rows = Array.from(document.querySelectorAll('.case-row'));
  const empty = document.getElementById('empty-filter');
  function apply(mode) {
    let visible = 0;
    for (const row of rows) {
      const show =
        mode === 'all' ||
        (mode === 'regressions' && row.dataset.regression === '1') ||
        (mode === 'failures' && row.dataset.failure === '1');
      row.hidden = !show;
      if (show) visible += 1;
    }
    if (empty) empty.hidden = visible > 0;
    for (const button of buttons) {
      button.setAttribute('aria-pressed', button.dataset.filter === mode ? 'true' : 'false');
    }
  }
  for (const button of buttons) {
    button.addEventListener('click', () => apply(button.dataset.filter));
  }
})();
</script>
</body>
</html>
`;
}

export function formatCheckSummary(analysis) {
  const lines = [
    `Eval: ${analysis.title}`,
    analysis.probe
      ? `Scope: probe case "${analysis.probeCaseId}" (1/${analysis.totalCases} cases, rep 1/${analysis.totalRepetitions}; 1 expected cell per arm)`
      : `Cases: ${analysis.uniqueCases} × ${analysis.repetitions} rep (${analysis.expectedCells} expected cells per arm)`,
  ];
  if (analysis.deviations.length === 0) {
    lines.push('Deviations: none');
  } else {
    lines.push(`Deviations (${analysis.deviations.length}):`);
    for (const item of analysis.deviations) {
      lines.push(`  [${item.severity}] ${item.message}`);
    }
  }
  lines.push('Arms:');
  for (const arm of analysis.rankedArms) {
    const models = arm.observedModels.length > 0 ? arm.observedModels.join(',') : 'unreported';
    const retrySuffix =
      arm.retriedCount > 0
        ? ` retries=${formatRetrySpend(arm.retryTokens, arm.retryCostUsd) ?? 'Unreported'}`
        : '';
    lines.push(
      `  ${arm.id}: ok=${arm.okCount}/${arm.expectedCells} pass=${arm.passCount}/${arm.expectedCells} code=${arm.codePassCount}/${arm.expectedCells} wall=${formatMs(arm.medianWallMs, arm.wallPartial)} models=${models} tokens=${formatCompactTokens(arm)} cost=${formatCost(arm)}${retrySuffix}`,
    );
  }
  const cellDetailLines = [];
  for (const entry of analysis.caseReceipts) {
    for (const { arm, cell } of entry.armCells) {
      const hasJudgeIssue =
        cell.judgeMismatch ||
        cell.judge.state === 'fail' ||
        cell.judge.state === 'missing' ||
        cell.judge.state === 'disagreement';
      const failedChecks = cell.codeChecks.checks.filter((check) => !check.passed);
      const showCell =
        analysis.probe ||
        !cell.overallPass ||
        failedChecks.length > 0 ||
        hasJudgeIssue ||
        cell.modelMismatch ||
        cell.providerMismatch ||
        cell.optionsMismatch;
      if (!showCell) continue;
      const cellRef =
        analysis.repetitions > 1
          ? `${arm.id}/${entry.case.id}#${entry.rep}`
          : `${arm.id}/${entry.case.id}`;
      const state = cell.overallPass ? 'pass' : cell.status === 'ok' ? 'fail' : cell.status;
      cellDetailLines.push(`  ${cellRef}: ${state}`);
      const checksToPrint = analysis.probe ? cell.codeChecks.checks : failedChecks;
      for (const check of checksToPrint) {
        const mark = check.passed ? 'pass' : 'fail';
        const suffix = check.detail ? `: ${check.detail}` : '';
        cellDetailLines.push(`    [${mark}] ${check.name}${suffix}`);
      }
      if (cell.judge.state !== 'none' && (analysis.probe || hasJudgeIssue)) {
        const modelSuffix = cell.judgeMismatch
          ? ` (${cell.judge.judgeModel ?? 'unreported'}; expected ${analysis.plannedJudgeModel})`
          : cell.judge.judgeModel
            ? ` (${cell.judge.judgeModel})`
            : '';
        const reasonSuffix = cell.judge.reason ? `: ${cell.judge.reason}` : '';
        const judgeTag = cell.judgeMismatch
          ? `${cell.judge.state}, judge-mismatch`
          : cell.judge.state;
        cellDetailLines.push(`    [${judgeTag}] judge${modelSuffix}${reasonSuffix}`);
      }
    }
  }
  if (cellDetailLines.length > 0) {
    lines.push(analysis.probe ? 'Cells:' : 'Cell diagnostics:');
    lines.push(...cellDetailLines);
  }
  return lines.join('\n');
}

export function runEvalReport(evalDir, options = {}) {
  const loaded = loadEval(evalDir, { arms: options.arms });
  const analysis = analyzeEval(loaded, {
    baseline: options.baseline,
    title: options.title,
    probe: options.probe,
  });
  if (options.command === 'check') {
    return { analysis };
  }
  const outDir = resolve(options.out ?? loaded.evalDir);
  const runsDir = resolve(loaded.evalDir, 'runs');
  const relToRuns = relative(runsDir, outDir);
  if (relToRuns === '' || (!relToRuns.startsWith('..') && !isAbsolute(relToRuns))) {
    throw new Error(`refusing to write report inside runs directory: ${outDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  const htmlPath = join(outDir, 'report.html');
  const resolvedHtmlPath = resolve(htmlPath);
  const protectedInputs = [loaded.specPath, loaded.casesPath];
  for (const arm of loaded.spec.arms) {
    if (typeof arm?.promptFile === 'string' && arm.promptFile.trim()) {
      protectedInputs.push(resolve(loaded.evalDir, arm.promptFile));
    }
  }
  if (protectedInputs.includes(resolvedHtmlPath)) {
    throw new Error(`refusing to overwrite raw eval input: ${htmlPath}`);
  }
  let htmlExists = false;
  try {
    const outStat = lstatSync(htmlPath);
    if (!outStat.isFile()) {
      throw new Error(`refusing to overwrite non-regular file: ${htmlPath}`);
    }
    htmlExists = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (htmlExists) {
    const realHtmlPath = realpathSync(resolvedHtmlPath);
    for (const inputPath of protectedInputs) {
      try {
        if (realpathSync(inputPath) === realHtmlPath) {
          throw new Error(`refusing to overwrite raw eval input: ${htmlPath}`);
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  const html = renderHtml(analysis, { htmlPath });
  const tmpPath = join(
    dirname(htmlPath),
    `.${basename(htmlPath)}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let written = false;
  try {
    writeFileSync(tmpPath, html, { encoding: 'utf8', flag: 'wx' });
    written = true;
    renameSync(tmpPath, htmlPath);
  } catch (error) {
    if (written) {
      try {
        unlinkSync(tmpPath);
      } catch (cleanupError) {
        void cleanupError;
      }
    }
    throw error;
  }
  return { analysis, htmlPath, html };
}

export function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      arms: { type: 'string' },
      baseline: { type: 'string' },
      title: { type: 'string' },
      probe: { type: 'string' },
    },
  });
  const [command, evalDir] = positionals;
  if (!['check', 'render'].includes(command) || positionals.length !== 2) {
    throw new Error(USAGE);
  }
  if (values.probe !== undefined && command !== 'check') {
    throw new Error('--probe is only supported with the check command');
  }
  return {
    command,
    evalDir,
    out: values.out,
    arms: values.arms,
    baseline: values.baseline,
    title: values.title,
    probe: values.probe,
  };
}

export function main(argv, io = {}) {
  const print = io.print ?? console.log;
  const cli = parseCli(argv);
  const result = runEvalReport(cli.evalDir, cli);
  print(formatCheckSummary(result.analysis));
  if (cli.command === 'render') {
    print(`Wrote ${result.htmlPath}`);
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
