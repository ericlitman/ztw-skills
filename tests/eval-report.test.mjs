import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeEval,
  escapeHtml,
  evaluateCodeChecks,
  formatCheckSummary,
  loadEval,
  main,
  renderHtml,
  renderMarkdown,
  runEvalReport,
  sumTokensFromRow,
} from '../skills/t3-eval/scripts/eval-report.mjs';

const evalReportScript = fileURLToPath(
  new URL('../skills/t3-eval/scripts/eval-report.mjs', import.meta.url),
);

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 't3-eval-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function writeFixture(dir, { spec, cases, runs }) {
  mkdirSync(join(dir, 'runs'), { recursive: true });
  writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec, null, 2));
  writeFileSync(join(dir, 'cases.jsonl'), `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`);
  for (const [filename, rows] of Object.entries(runs)) {
    writeFileSync(
      join(dir, 'runs', filename),
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );
  }
}

test('eval-report.mjs parses cleanly with node --check', () => {
  const run = spawnSync(process.execPath, ['--check', evalReportScript], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('evaluateCodeChecks evaluates every check kind without mutating raw output', () => {
  const raw = '{"vendor":"Acme","total":42}';
  const checks = {
    json: true,
    requiredKeys: ['vendor', 'total'],
    contains: ['Acme'],
    forbids: ['```'],
    regex: ['"total"\\s*:\\s*42', { pattern: 'acme', flags: 'i', name: 'vendor ci' }],
    maxLatencyMs: 2000,
  };
  const pass = evaluateCodeChecks(raw, checks, 1200);
  assert.equal(pass.passed, true);
  assert.equal(pass.checks.length, 7);
  assert.equal(raw, '{"vendor":"Acme","total":42}');

  const fail = evaluateCodeChecks('```json\n{"vendor":"Acme"}\n```', checks, 2500);
  assert.equal(fail.passed, false);
  const byName = new Map(fail.checks.map((c) => [c.name, c]));
  assert.equal(byName.get('valid JSON').passed, false);
  assert.equal(byName.get('required keys (vendor, total)').passed, false);
  assert.equal(byName.get('contains "Acme"').passed, true);
  assert.equal(byName.get('forbids "```"').passed, false);
  assert.equal(byName.get('regex /"total"\\s*:\\s*42/').passed, false);
  assert.equal(byName.get('vendor ci').passed, true);
  assert.equal(byName.get('latency <= 2000 ms').passed, false);

  const unreportedLatency = evaluateCodeChecks(raw, { maxLatencyMs: 500 }, null);
  assert.equal(unreportedLatency.passed, false);
  assert.match(unreportedLatency.checks[0].detail, /unreported/i);
});

test('hostile model outputs are strictly HTML-escaped', () => {
  const hostile = `<script>alert("xss")</script> & '</pre><img src=x onerror=alert(1)>`;
  assert.equal(
    escapeHtml(hostile),
    '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;&lt;/pre&gt;&lt;img src=x onerror=alert(1)&gt;',
  );
  const analysis = analyzeEval({
    spec: {
      title: 'Escape <test>',
      question: 'Does output escape <script>?',
      arms: [{ id: 'a', label: 'Arm <b>A</b>', model: 'model-a' }],
    },
    cases: [{ id: 'c1', input: 'Say <hi> & "bye"' }],
    receipts: [
      {
        armId: 'a',
        caseId: 'c1',
        status: 'ok',
        wallMs: 400,
        costUsd: 0.001,
        output: hostile,
        judge: { passed: false, reason: 'Bad <img onerror=1>', judgeModel: 'judge-a' },
      },
    ],
  });
  const html = renderHtml(analysis);
  assert.equal(html.includes('<script>alert('), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('<b>A</b>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('Bad &lt;img onerror=1&gt;'));
});

test('baseline diffing tracks regressions and fixes and ranks by preregistered tie-breaks', () => {
  const analysis = analyzeEval({
    spec: {
      title: 'Tie-break and diffing',
      question: 'Which arm ranks first?',
      baseline: 'base',
      ranking: ['passRate', 'medianWallMs', 'costUsd'],
      arms: [
        { id: 'base', label: 'Baseline', model: 'm-base' },
        { id: 'slow', label: 'Candidate slow', model: 'm-slow' },
        { id: 'fast', label: 'Candidate fast', model: 'm-fast' },
      ],
      codeChecks: { json: true },
    },
    cases: [
      { id: 'c1', input: 'case 1' },
      { id: 'c2', input: 'case 2' },
    ],
    receipts: [
      {
        armId: 'base',
        caseId: 'c1',
        status: 'ok',
        wallMs: 1000,
        costUsd: 0.01,
        output: '{"ok":1}',
      },
      {
        armId: 'base',
        caseId: 'c2',
        status: 'ok',
        wallMs: 1200,
        costUsd: 0.01,
        output: 'not json',
      },
      { armId: 'slow', caseId: 'c1', status: 'ok', wallMs: 2500, costUsd: 0.02, output: 'broken' },
      {
        armId: 'slow',
        caseId: 'c2',
        status: 'ok',
        wallMs: 2600,
        costUsd: 0.02,
        output: '{"ok":2}',
      },
      { armId: 'fast', caseId: 'c1', status: 'ok', wallMs: 400, costUsd: 0.01, output: '{"ok":1}' },
      { armId: 'fast', caseId: 'c2', status: 'ok', wallMs: 600, costUsd: 0.01, output: '{"ok":2}' },
    ],
  });

  assert.deepEqual(
    analysis.rankedArms.map((a) => a.id),
    ['fast', 'base', 'slow'],
  );
  const fast = analysis.rankedArms.find((a) => a.id === 'fast');
  const slow = analysis.rankedArms.find((a) => a.id === 'slow');
  assert.equal(fast.fixes, 1);
  assert.equal(fast.regressions, 0);
  assert.equal(fast.medianWallMs, 500);
  assert.equal(fast.p95WallMs, 600);
  assert.equal(slow.fixes, 1);
  assert.equal(slow.regressions, 1);
  assert.equal(analysis.deviations.length, 0);
  assert.match(renderMarkdown(analysis), /None — all expected cells completed cleanly\./);
});

test('deviations surface interrupted, retried, missing, model-mismatch, judge issues, and unreported costs first', () => {
  const analysis = analyzeEval({
    spec: {
      title: 'Deviation surfacing',
      question: 'Do all deviations surface?',
      baseline: 'arm-a',
      arms: [
        { id: 'arm-a', label: 'Arm A', model: 'expected-model-a' },
        { id: 'arm-b', label: 'Arm B', model: 'expected-model-b' },
      ],
      judge: { enabled: true },
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      {
        armId: 'arm-a',
        caseId: 'c1',
        status: 'interrupted',
        error: 'provider overload',
        requestedModel: 'expected-model-a',
        executedModel: 'expected-model-a',
      },
      {
        armId: 'arm-a',
        caseId: 'c1',
        status: 'ok',
        retried: true,
        retryReason: 'provider overload',
        requestedModel: 'expected-model-a',
        executedModel: 'routed-other-model',
        wallMs: 900,
        output: 'ok',
        judge: {
          verdicts: [
            { judgeModel: 'j1', passed: true },
            { judgeModel: 'j2', passed: false },
          ],
        },
      },
      {
        armId: 'arm-a',
        caseId: 'c2',
        status: 'interrupted',
        error: 'rate limit',
        requestedModel: 'expected-model-a',
        executedModel: 'expected-model-a',
      },
      {
        armId: 'arm-b',
        caseId: 'c1',
        status: 'ok',
        requestedModel: 'expected-model-b',
        executedModel: 'expected-model-b',
        wallMs: 700,
        output: 'ok',
      },
    ],
  });

  const kinds = new Set(analysis.deviations.map((d) => d.kind));
  assert.ok(kinds.has('retried'));
  assert.ok(kinds.has('model-mismatch'));
  assert.ok(kinds.has('non-ok'));
  assert.ok(kinds.has('missing'));
  assert.ok(kinds.has('judge-disagreement'));
  assert.ok(kinds.has('judge-missing'));
  assert.ok(kinds.has('unreported-cost'));

  const armA = analysis.rankedArms.find((a) => a.id === 'arm-a');
  assert.equal(armA.costUsd, null);
  const md = renderMarkdown(analysis);
  assert.ok(md.includes('Unreported'));
  assert.equal(md.includes('$0.0000'), false);
  assert.ok(md.indexOf('## Deviations from plan') < md.indexOf('## Arm comparison'));
});

test('multi-run --runs gathering and CLI render produce verified HTML contract and Markdown', (t) => {
  const dir = scratch(t);
  const outDir = join(dir, 'published');
  writeFixture(dir, {
    spec: {
      title: 'Prompt loop',
      question: 'Does v2 beat v1?',
      decision: 'Adopt v2 if it fixes c2 without regressing c1.',
      whatWouldChangeDecision: 'A regression on c1.',
      baseline: 'v1',
      arms: [{ id: 'v1', label: 'Prompt v1', model: 'family-a' }],
      codeChecks: { json: true, requiredKeys: ['answer'] },
    },
    cases: [
      { id: 'c1', label: 'Simple', input: 'Return answer 1' },
      { id: 'c2', label: 'Edge', input: 'Return answer 2' },
    ],
    runs: {
      'v1.jsonl': [
        { armId: 'v1', caseId: 'c1', status: 'ok', wallMs: 500, output: '{"answer":1}' },
        { armId: 'v1', caseId: 'c2', status: 'ok', wallMs: 600, output: 'answer: 2' },
      ],
      'v2.jsonl': [
        { armId: 'v2', caseId: 'c1', status: 'ok', wallMs: 450, output: '{"answer":1}' },
        { armId: 'v2', caseId: 'c2', status: 'ok', wallMs: 550, output: '{"answer":2}' },
      ],
      'ignored.jsonl': [
        { armId: 'ignored', caseId: 'c1', status: 'ok', wallMs: 100, output: '{"answer":1}' },
      ],
    },
  });

  const printed = [];
  const code = main(
    [
      'render',
      dir,
      '--runs',
      'v1.jsonl,v2.jsonl',
      '--baseline',
      'v1',
      '--out',
      outDir,
      '--title',
      'Custom Loop',
    ],
    { print: (line) => printed.push(line) },
  );
  assert.equal(code, 0);
  const htmlPath = join(outDir, 'report.html');
  const mdPath = join(outDir, 'report.md');
  assert.ok(existsSync(htmlPath));
  assert.ok(existsSync(mdPath));

  const html = readFileSync(htmlPath, 'utf8');
  const md = readFileSync(mdPath, 'utf8');

  assert.ok(html.includes('v2'));
  assert.equal(html.includes('ignored'), false);
  assert.ok(html.includes('<title>Custom Loop</title>'));

  const styleBlock = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  assert.doesNotMatch(styleBlock, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(styleBlock, /\brgba?\s*\(/i);
  assert.doesNotMatch(styleBlock, /\bhsla?\s*\(/i);
  assert.doesNotMatch(styleBlock, /\d+vh\b/i);
  assert.doesNotMatch(styleBlock, /height\s*:\s*100%/i);

  const cardUses = html.match(/var\(--card\)/g) ?? [];
  assert.equal(cardUses.length, 1);

  assert.ok(styleBlock.includes('prefers-reduced-motion: reduce'));
  assert.ok(styleBlock.includes('tabular-nums'));
  assert.ok(html.indexOf('id="deviations"') < html.indexOf('id="comparison"'));
  assert.ok(md.indexOf('## Deviations from plan') < md.indexOf('## Arm comparison'));

  const checkPrinted = [];
  const checkCode = main(['check', dir, '--runs', 'v1.jsonl,v2.jsonl', '--json'], {
    print: (line) => checkPrinted.push(line),
  });
  assert.equal(checkCode, 0);
  const parsed = JSON.parse(checkPrinted[0]);
  assert.equal(parsed.rankedArms[0].id, 'v2');
  assert.equal(parsed.rankedArms[0].fixes, 1);
});

test('CLI rejects invalid arguments with exit 2 and missing files throw cleanly', (t) => {
  for (const args of [[], ['render'], ['nope', '/tmp'], ['render', '/tmp', 'extra']]) {
    const run = spawnSync(process.execPath, [evalReportScript, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
  }
  const emptyDir = scratch(t);
  assert.throws(() => runEvalReport(emptyDir, { command: 'check' }), /missing spec\.json/);
});

test('sumTokensFromRow supports both short keys and T3 TurnTokenUsage without double-counting', () => {
  assert.deepEqual(
    sumTokensFromRow({
      inputTokens: 380000,
      outputTokens: 10400,
      cachedInputTokens: 350000,
      cacheCreationTokens: 25000,
      reasoningTokens: 4200,
      usageStatus: 'complete',
      usageScope: 'turn',
    }),
    {
      input: 380000,
      output: 10400,
      cacheRead: 350000,
      cacheCreate: 25000,
      reasoning: 4200,
      usageStatus: 'complete',
      total: 390400,
    },
  );

  assert.deepEqual(
    sumTokensFromRow({
      input: 92,
      output: 24,
      cacheRead: 40,
      cacheCreate: 10,
    }),
    {
      input: 92,
      output: 24,
      cacheRead: 40,
      cacheCreate: 10,
      total: 116,
    },
  );

  assert.deepEqual(
    sumTokensFromRow({
      input: 92,
      output: 24,
      cacheRead: 40,
      cacheCreate: 10,
      total: 166,
    }),
    {
      input: 92,
      output: 24,
      cacheRead: 40,
      cacheCreate: 10,
      total: 166,
    },
  );

  assert.deepEqual(sumTokensFromRow({ total: 500 }), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    total: 500,
  });

  assert.equal(sumTokensFromRow(null), null);
  assert.equal(sumTokensFromRow({}), null);
  assert.equal(sumTokensFromRow({ usageStatus: 'unavailable' }), null);
  assert.equal(sumTokensFromRow({ inputTokens: null, outputTokens: null }), null);
});

test('report leads with compact tokens on subscription runs, tracks reasoning, and avoids duplicate Unreported', () => {
  const analysis = analyzeEval({
    spec: {
      title: 'Token receipt formatting',
      question: 'Do token receipts aggregate and render cleanly?',
      baseline: 'sub-t3',
      arms: [
        { id: 'sub-t3', label: 'Subscription T3', model: 'model-sub' },
        { id: 'api-paid', label: 'API Paid', model: 'model-api' },
        { id: 'legacy-none', label: 'Legacy Unreported', model: 'model-legacy' },
      ],
    },
    cases: [{ id: 'c1', input: 'hello' }],
    receipts: [
      {
        armId: 'sub-t3',
        caseId: 'c1',
        status: 'ok',
        wallMs: 1200,
        tokens: {
          inputTokens: 380000,
          outputTokens: 10400,
          cachedInputTokens: 350000,
          cacheCreationTokens: 25000,
          reasoningTokens: 4200,
          usageStatus: 'complete',
          usageScope: 'turn',
        },
        costUsd: null,
        output: 'ok',
      },
      {
        armId: 'api-paid',
        caseId: 'c1',
        status: 'ok',
        wallMs: 900,
        tokens: {
          input: 1000,
          output: 200,
          cacheRead: 0,
          cacheCreate: 0,
        },
        costUsd: 0.025,
        output: 'ok',
      },
      {
        armId: 'legacy-none',
        caseId: 'c1',
        status: 'ok',
        wallMs: 1100,
        tokens: null,
        costUsd: null,
        output: 'ok',
      },
    ],
  });

  const subArm = analysis.rankedArms.find((arm) => arm.id === 'sub-t3');
  const apiArm = analysis.rankedArms.find((arm) => arm.id === 'api-paid');
  const legacyArm = analysis.rankedArms.find((arm) => arm.id === 'legacy-none');

  assert.equal(subArm.totalTokens, 390400);
  assert.deepEqual(subArm.tokenBreakdown, {
    input: 380000,
    output: 10400,
    cacheRead: 350000,
    cacheCreate: 25000,
    reasoning: 4200,
    total: 390400,
  });

  assert.equal(apiArm.totalTokens, 1200);
  assert.deepEqual(apiArm.tokenBreakdown, {
    input: 1000,
    output: 200,
    cacheRead: 0,
    cacheCreate: 0,
    total: 1200,
  });
  assert.equal('reasoning' in apiArm.tokenBreakdown, false);

  assert.equal(legacyArm.totalTokens, null);
  assert.equal(legacyArm.tokenBreakdown, null);

  const html = renderHtml(analysis);
  const md = renderMarkdown(analysis);

  assert.ok(
    html.includes(
      '<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>390.4k tok</div><div class="meta-line">380k in (350k cached) · 10.4k out (4.2k reas)</div><div class="meta-line">Cost: Unreported</div></div></td>',
    ),
  );
  assert.ok(
    html.includes(
      '<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>$0.0250</div><div class="meta-line">1.2k tok · 1k in · 200 out</div></div></td>',
    ),
  );
  assert.ok(html.includes('<td data-label="Tokens / cost" class="num">Unreported</td>'));
  assert.equal(html.includes('Tokens: Unreported'), false);

  assert.ok(
    md.includes('390.4k tok · 380k in (350k cached) · 10.4k out (4.2k reas) · cost Unreported'),
  );
  assert.ok(md.includes('$0.0250 · 1.2k tok · 1k in · 200 out'));
  assert.equal(md.includes('| Unreported | Unreported |'), false);

  const subOnlyAnalysis = analyzeEval({
    spec: {
      title: 'Subscription only',
      question: 'Does summary card lead with tokens when no arm reports USD cost?',
      arms: [{ id: 'sub', label: 'Sub arm', model: 'model-sub' }],
    },
    cases: [{ id: 'c1', input: 'hello' }],
    receipts: [
      {
        armId: 'sub',
        caseId: 'c1',
        status: 'ok',
        wallMs: 800,
        tokens: { inputTokens: 380000, outputTokens: 10400, cachedInputTokens: 300000 },
        costUsd: null,
        output: 'ok',
      },
    ],
  });
  const subOnlyHtml = renderHtml(subOnlyAnalysis);
  assert.ok(subOnlyHtml.includes('<div class="metric-label">Reported tokens</div>'));
  assert.ok(subOnlyHtml.includes('<div class="metric-value">390.4k tok</div>'));
  assert.ok(subOnlyHtml.includes('<div class="metric-sub">Cost unreported</div>'));
});

test('render writes reports atomically without overwriting symlinked raw receipts', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Symlink safety',
      question: 'Does render leave raw receipts intact?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    runs: {
      'base.jsonl': [{ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' }],
    },
  });
  const receiptPath = join(dir, 'runs', 'base.jsonl');
  const beforeBytes = readFileSync(receiptPath, 'utf8');
  const mdLink = join(dir, 'report.md');
  const htmlLink = join(dir, 'report.html');
  symlinkSync(receiptPath, mdLink);
  symlinkSync(receiptPath, htmlLink);

  runEvalReport(dir, { command: 'render' });

  assert.equal(readFileSync(receiptPath, 'utf8'), beforeBytes);
  assert.equal(lstatSync(mdLink).isSymbolicLink(), false);
  assert.equal(lstatSync(htmlLink).isSymbolicLink(), false);
  assert.ok(readFileSync(mdLink, 'utf8').startsWith('# '));
  assert.ok(readFileSync(htmlLink, 'utf8').startsWith('<!doctype html>'));

  const revDir = scratch(t);
  mkdirSync(join(revDir, 'runs'), { recursive: true });
  writeFileSync(
    join(revDir, 'spec.json'),
    JSON.stringify({
      title: 'Reverse symlink safety',
      question: 'Does render refuse to replace a raw input file backing report.md?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    }),
  );
  writeFileSync(join(revDir, 'cases.jsonl'), `${JSON.stringify({ id: 'c1', input: 'hi' })}\n`);
  const reportAsInput = `${JSON.stringify({ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' })}\n`;
  writeFileSync(join(revDir, 'report.md'), reportAsInput);
  symlinkSync('../report.md', join(revDir, 'runs', 'base.jsonl'));
  assert.throws(
    () => runEvalReport(revDir, { command: 'render', runs: 'base.jsonl' }),
    /refusing to overwrite raw eval input/i,
  );
  assert.equal(readFileSync(join(revDir, 'report.md'), 'utf8'), reportAsInput);
});

test('bare --runs filenames resolve inside evalDir before CWD and deduplicate aliases', (t) => {
  const dir = scratch(t);
  const cwdDir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Run resolution',
      question: 'Does evalDir win over CWD and dedupe?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    runs: {
      'base.jsonl': [
        {
          armId: 'base',
          caseId: 'c1',
          status: 'ok',
          wallMs: 300,
          tokens: { input: 10, output: 5 },
          costUsd: 0.01,
          output: 'from-eval',
        },
      ],
    },
  });
  writeFileSync(
    join(cwdDir, 'base.jsonl'),
    `${JSON.stringify({
      armId: 'base',
      caseId: 'c1',
      status: 'ok',
      wallMs: 999,
      tokens: { input: 500, output: 500 },
      costUsd: 9.99,
      output: 'from-cwd',
    })}\n`,
  );

  const cwdRun = spawnSync(
    process.execPath,
    [evalReportScript, 'check', dir, '--runs', 'base.jsonl', '--json'],
    { cwd: cwdDir, encoding: 'utf8' },
  );
  assert.equal(cwdRun.status, 0, cwdRun.stderr);
  const parsedCwd = JSON.parse(cwdRun.stdout);
  assert.equal(parsedCwd.rankedArms[0].costUsd, 0.01);
  assert.equal(parsedCwd.rankedArms[0].totalTokens, 15);

  const dedupe = runEvalReport(dir, {
    command: 'check',
    runs: 'base.jsonl,runs/base.jsonl',
  }).analysis;
  assert.equal(dedupe.rankedArms[0].retriedCount, 0);
  assert.equal(dedupe.rankedArms[0].costUsd, 0.01);
  assert.equal(dedupe.rankedArms[0].totalTokens, 15);
  assert.equal(dedupe.executionDeviations.length, 0);

  writeFileSync(
    join(cwdDir, 'missing.jsonl'),
    `${JSON.stringify({ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 100, output: 'cwd' })}\n`,
  );
  const missingCwdRun = spawnSync(
    process.execPath,
    [evalReportScript, 'check', dir, '--runs', 'missing.jsonl'],
    { cwd: cwdDir, encoding: 'utf8' },
  );
  assert.equal(missingCwdRun.status, 2);
  assert.match(missingCwdRun.stderr, /run file not found/i);
});

test('loadEval rejects duplicate case IDs in cases.jsonl', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Dup cases',
      question: 'Do duplicate case IDs fail loudly?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    },
    cases: [
      { id: 'c1', input: 'first' },
      { id: 'c1', input: 'second' },
    ],
    runs: {
      'base.jsonl': [{ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
    },
  });
  assert.throws(() => loadEval(dir), /duplicate case id "c1"/i);
});

test('invalid explicit rep, model mismatch, options mismatch, disabled judge, and null judge verdicts are handled strictly', () => {
  const repAnalysis = analyzeEval({
    spec: {
      title: 'Invalid rep',
      question: 'Does invalid rep leave rep 1 intact?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    receipts: [
      { armId: 'base', caseId: 'c1', rep: 1, status: 'ok', wallMs: 100, output: 'ok' },
      { armId: 'base', caseId: 'c1', rep: 0, status: 'interrupted', error: 'bad zero' },
      { armId: 'base', caseId: 'c1', rep: '2', status: 'failed', error: 'bad string' },
    ],
  });
  assert.equal(repAnalysis.rankedArms[0].passCount, 1);
  assert.equal(repAnalysis.rankedArms[0].retriedCount, 0);
  const invalidRepDevs = repAnalysis.deviations.filter((d) => d.kind === 'invalid-rep');
  assert.equal(invalidRepDevs.length, 2);
  assert.equal(invalidRepDevs[0].severity, 'error');

  const mismatchAnalysis = analyzeEval({
    spec: {
      title: 'Model, provider, and options mismatch',
      question: 'Do misrouted models, providers, and options fail overallPass and rankings?',
      baseline: 'good',
      ranking: ['medianWallMs'],
      arms: [
        {
          id: 'good',
          label: 'Good',
          providerInstanceId: 'provider-a',
          model: 'm-good',
          options: { effort: 'high' },
        },
        {
          id: 'high',
          label: 'High',
          providerInstanceId: 'provider-a',
          model: 'm-a',
          options: { effort: 'high' },
        },
        {
          id: 'other',
          label: 'Other',
          providerInstanceId: 'provider-a',
          model: 'm-b',
          options: { effort: 'high' },
        },
        {
          id: 'shadow',
          label: 'Shadow',
          providerInstanceId: 'provider-a',
          model: 'm-planned',
          options: {},
        },
        {
          id: 'wrong-provider',
          label: 'Wrong Provider',
          providerInstanceId: 'provider-a',
          model: 'm-prov',
          options: { effort: 'high' },
        },
        {
          id: 'extra-opt',
          label: 'Extra Opt',
          providerInstanceId: 'provider-a',
          model: 'm-extra',
          options: { effort: 'high' },
        },
      ],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    receipts: [
      {
        armId: 'good',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-a',
        requestedModel: 'm-good',
        executedModel: 'm-good',
        options: { effort: 'high' },
        wallMs: 100,
        output: 'ok',
      },
      {
        armId: 'high',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-a',
        requestedModel: 'm-a',
        executedModel: 'm-wrong',
        options: { effort: 'high' },
        wallMs: 10,
        output: 'ok',
      },
      {
        armId: 'other',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-a',
        requestedModel: 'm-b',
        executedModel: 'm-b',
        options: { effort: 'low' },
        wallMs: 10,
        output: 'ok',
      },
      {
        armId: 'shadow',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-a',
        requestedModel: 'm-other',
        executedModel: 'm-other',
        options: { effort: 'high' },
        wallMs: 10,
        output: 'ok',
      },
      {
        armId: 'wrong-provider',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-b',
        requestedModel: 'm-prov',
        executedModel: 'm-prov',
        options: { effort: 'high' },
        wallMs: 10,
        output: 'ok',
      },
      {
        armId: 'extra-opt',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'provider-a',
        requestedModel: 'm-extra',
        executedModel: 'm-extra',
        options: { effort: 'high', temperature: 0 },
        wallMs: 10,
        output: 'ok',
      },
    ],
  });
  assert.equal(mismatchAnalysis.rankedArms[0].id, 'good');
  for (const id of ['high', 'other', 'shadow', 'wrong-provider', 'extra-opt']) {
    const arm = mismatchAnalysis.rankedArms.find((a) => a.id === id);
    assert.equal(arm.passCount, 0, id);
    assert.equal(arm.okCount, 0, id);
    assert.equal(arm.codePassCount, 0, id);
    assert.equal(arm.medianWallMs, null, id);
    assert.equal(arm.mismatchCount, 1, id);
  }
  const shadowCell = mismatchAnalysis.caseReceipts[0].armCells.find(
    (e) => e.arm.id === 'shadow',
  ).cell;
  assert.equal(shadowCell.modelMismatch, true);
  assert.equal(shadowCell.optionsMismatch, true);
  const wrongProvCell = mismatchAnalysis.caseReceipts[0].armCells.find(
    (e) => e.arm.id === 'wrong-provider',
  ).cell;
  assert.equal(wrongProvCell.providerMismatch, true);
  const extraOptCell = mismatchAnalysis.caseReceipts[0].armCells.find(
    (e) => e.arm.id === 'extra-opt',
  ).cell;
  assert.equal(extraOptCell.optionsMismatch, true);
  assert.ok(mismatchAnalysis.deviations.some((d) => d.kind === 'model-mismatch'));
  assert.ok(mismatchAnalysis.deviations.some((d) => d.kind === 'provider-mismatch'));
  assert.ok(mismatchAnalysis.deviations.some((d) => d.kind === 'options-mismatch'));

  const disabledJudgeAnalysis = analyzeEval({
    spec: {
      title: 'Disabled judge',
      question: 'Does judge.enabled=false ignore stale judge verdicts?',
      baseline: 'a',
      arms: [
        { id: 'a', label: 'A', model: 'm-a' },
        { id: 'b', label: 'B', model: 'm-b' },
      ],
      judge: { enabled: false },
    },
    cases: [{ id: 'c1', input: 'hi' }],
    receipts: [
      {
        armId: 'a',
        caseId: 'c1',
        status: 'ok',
        wallMs: 100,
        output: 'ok',
        judge: { passed: false, reason: 'stale fail', judgeModel: 'j1' },
      },
      { armId: 'b', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' },
    ],
  });
  assert.equal(disabledJudgeAnalysis.anyJudged, false);
  assert.equal(disabledJudgeAnalysis.rankedArms[0].passCount, 1);
  assert.equal(disabledJudgeAnalysis.rankedArms[1].passCount, 1);
  assert.equal(disabledJudgeAnalysis.rankedArms[0].judgePassRate, null);

  const nullJudgeAnalysis = analyzeEval({
    spec: {
      title: 'Null judge verdicts',
      question: 'Does missing judge with null verdict entry avoid throwing?',
      arms: [{ id: 'a', label: 'A', model: 'm-a' }],
      judge: { enabled: true },
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      {
        armId: 'a',
        caseId: 'c1',
        status: 'ok',
        wallMs: 100,
        output: 'ok',
        judge: { verdict: 'missing', verdicts: [null] },
      },
      {
        armId: 'a',
        caseId: 'c2',
        status: 'ok',
        wallMs: 100,
        output: 'ok',
        judge: { verdicts: [null] },
      },
    ],
  });
  assert.equal(nullJudgeAnalysis.caseReceipts[0].armCells[0].cell.judge.state, 'missing');
  assert.equal(nullJudgeAnalysis.caseReceipts[1].armCells[0].cell.judge.state, 'missing');
});

test('selective --runs excludes unselected spec arms and unknown explicit baseline throws', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Selective runs',
      question: 'Are unselected arms excluded?',
      baseline: 'base',
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'old', label: 'Old', model: 'm-old' },
        { id: 'new', label: 'New', model: 'm-new' },
      ],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    runs: {
      'base.jsonl': [{ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' }],
      'old.jsonl': [{ armId: 'old', caseId: 'c1', status: 'ok', wallMs: 300, output: 'ok' }],
      'new.jsonl': [{ armId: 'new', caseId: 'c1', status: 'ok', wallMs: 150, output: 'ok' }],
    },
  });

  const selective = runEvalReport(dir, {
    command: 'check',
    runs: 'base.jsonl,new.jsonl',
  }).analysis;
  assert.deepEqual(selective.rankedArms.map((a) => a.id).sort(), ['base', 'new']);
  assert.equal(selective.executionDeviations.length, 0);

  assert.throws(
    () => runEvalReport(dir, { command: 'check', baseline: 'typo-arm' }),
    /unknown baseline "typo-arm"/i,
  );
  assert.throws(
    () =>
      analyzeEval({
        spec: {
          title: 'Bad spec baseline',
          question: 'Does bad spec.baseline fail?',
          baseline: 'typo-arm',
          arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
        },
        cases: [{ id: 'c1', input: 'hi' }],
        receipts: [{ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
      }),
    /unknown baseline "typo-arm"/i,
  );
});

test('partial cost/tokens lose tie-breaks, latency-first verdict avoids false ties, and unpaired baseline is explicit', () => {
  const partialCost = analyzeEval({
    spec: {
      title: 'Partial cost tie-break',
      question: 'Does complete cost beat partial cost?',
      baseline: 'base',
      ranking: ['passRate', 'costUsd'],
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 0.01, output: 'ok' },
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 200, costUsd: 0.01, output: 'ok' },
      { armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 0.01, output: 'ok' },
      { armId: 'cand', caseId: 'c2', status: 'ok', wallMs: 200, costUsd: null, output: 'ok' },
    ],
  });
  assert.equal(partialCost.rankedArms[0].id, 'base');

  const partialTokens = analyzeEval({
    spec: {
      title: 'Partial tokens tie-break',
      question: 'Does complete tokens beat partial tokens?',
      baseline: 'base',
      ranking: ['passRate', 'totalTokens'],
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      {
        armId: 'base',
        caseId: 'c1',
        status: 'ok',
        wallMs: 200,
        tokens: { input: 50, output: 50 },
        output: 'ok',
      },
      {
        armId: 'base',
        caseId: 'c2',
        status: 'ok',
        wallMs: 200,
        tokens: { input: 50, output: 50 },
        output: 'ok',
      },
      {
        armId: 'cand',
        caseId: 'c1',
        status: 'ok',
        wallMs: 200,
        tokens: { input: 10, output: 10 },
        output: 'ok',
      },
      { armId: 'cand', caseId: 'c2', status: 'ok', wallMs: 200, tokens: null, output: 'ok' },
    ],
  });
  assert.equal(partialTokens.rankedArms[0].id, 'base');

  const latencyFirst = analyzeEval({
    spec: {
      title: 'Latency first',
      question: 'Does faster failing arm avoid false tie headline?',
      baseline: 'base',
      ranking: ['medianWallMs', 'passRate'],
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'fast', label: 'Fast', model: 'm-fast' },
      ],
      codeChecks: { json: true },
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 1000, output: '{"ok":1}' },
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 1000, output: '{"ok":2}' },
      { armId: 'fast', caseId: 'c1', status: 'ok', wallMs: 100, output: 'nope' },
      { armId: 'fast', caseId: 'c2', status: 'ok', wallMs: 100, output: 'nope' },
    ],
  });
  assert.equal(latencyFirst.rankedArms[0].id, 'fast');
  assert.doesNotMatch(latencyFirst.verdict.headline, /\bties?\b/i);
  assert.match(latencyFirst.verdict.headline, /0\/2/);
  assert.match(latencyFirst.verdict.headline, /2\/2/);

  const unpaired = analyzeEval({
    spec: {
      title: 'Missing baseline',
      question: 'Does missing baseline surface as unpaired?',
      baseline: 'base',
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [{ armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
  });
  const unpairedMd = renderMarkdown(unpaired);
  const unpairedHtml = renderHtml(unpaired);
  assert.equal(unpairedMd.includes('No change'), false);
  assert.equal(unpairedHtml.includes('No change'), false);
  assert.equal(unpairedHtml.includes('+0 / -0'), false);
  assert.match(unpairedMd, /unpaired.*baseline missing/i);
  assert.match(unpairedHtml, /unpaired.*baseline missing/i);
  assert.doesNotMatch(unpaired.verdict.headline, /\bbeats\b/i);
  assert.match(unpaired.verdict.headline, /no recorded receipts/i);

  const missingCellCost = analyzeEval({
    spec: {
      title: 'Missing cell cost',
      question: 'Does a missing receipt mark cost partial?',
      baseline: 'base',
      ranking: ['costUsd'],
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 2, output: 'ok' },
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 200, costUsd: 2, output: 'ok' },
      { armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 2, output: 'ok' },
    ],
  });
  assert.equal(missingCellCost.rankedArms[0].id, 'base');
  assert.equal(missingCellCost.rankedArms.find((a) => a.id === 'cand').costPartial, true);

  const partialLatency = analyzeEval({
    spec: {
      title: 'Partial latency',
      question: 'Does complete latency beat partial latency?',
      baseline: 'base',
      ranking: ['passRate', 'medianWallMs'],
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' },
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 200, output: 'ok' },
      { armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 50, output: 'ok' },
      { armId: 'cand', caseId: 'c2', status: 'ok', wallMs: null, output: 'ok' },
    ],
  });
  assert.equal(partialLatency.rankedArms[0].id, 'base');
  assert.equal(partialLatency.rankedArms.find((a) => a.id === 'cand').wallPartial, true);
  assert.doesNotMatch(partialLatency.verdict.headline, /runs faster/i);

  const candidateMissing = analyzeEval({
    spec: {
      title: 'Candidate missing',
      question: 'Is an absent candidate receipt unpaired instead of a regression?',
      baseline: 'base',
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [{ armId: 'base', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
  });
  const missingCandArm = candidateMissing.rankedArms.find((a) => a.id === 'cand');
  assert.equal(missingCandArm.regressions, 0);
  assert.equal(missingCandArm.candidateMissing, 1);
  assert.equal(candidateMissing.caseReceipts[0].hasRegression, false);
  assert.equal(
    candidateMissing.caseReceipts[0].armCells.find((e) => e.arm.id === 'cand').vsBaseline,
    'candidate-missing',
  );
  assert.equal(renderMarkdown(candidateMissing).includes('No change'), false);

  const tieBreakMetric = analyzeEval({
    spec: {
      title: 'Tie-break attribution',
      question: 'Does verdict name the metric that actually broke the tie?',
      baseline: 'base',
      ranking: ['coverageRate', 'medianWallMs', 'passRate'],
      arms: [
        { id: 'fast', label: 'Fast', model: 'm-fast' },
        { id: 'base', label: 'Base', model: 'm-base' },
      ],
      codeChecks: { json: true },
    },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [
      { armId: 'fast', caseId: 'c1', status: 'ok', wallMs: 50, output: 'nope' },
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 500, output: '{"ok":1}' },
    ],
  });
  assert.equal(tieBreakMetric.rankedArms[0].id, 'fast');
  assert.match(tieBreakMetric.verdict.headline, /on medianWallMs/);
  assert.doesNotMatch(tieBreakMetric.verdict.headline, /on coverageRate/);
});

test('Markdown escapes pipe characters in arm labels and HTML arm-pill allows mobile wrapping', () => {
  const analysis = analyzeEval({
    spec: {
      title: 'Pipe and wrap',
      question: 'Do pipes escape and pills wrap?',
      arms: [{ id: 'cand', label: 'Candidate | high effort', model: 'm-cand' }],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    receipts: [{ armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' }],
  });
  const md = renderMarkdown(analysis);
  const tableLines = md.split('\n').filter((line) => line.startsWith('| '));
  assert.equal(tableLines.length, 3);
  const countUnescapedPipes = (line) => line.replaceAll('\\|', '').split('|').length - 1;
  assert.equal(countUnescapedPipes(tableLines[2]), countUnescapedPipes(tableLines[0]));
  assert.ok(tableLines[2].includes('Candidate \\| high effort'));

  const html = renderHtml(analysis);
  const styleBlock = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  assert.doesNotMatch(styleBlock, /\.arm-pill\s*\{[^}]*white-space\s*:\s*nowrap/);
  assert.match(styleBlock, /\.arm-pill\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\bh1\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.arm-name\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.arm-output-title\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.cell-stack\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
});

test('check --probe scopes to recorded rep-1 cases and surfaces per-cell check details in text and JSON', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Probe scope',
      question: 'Does --probe isolate probe cases and print check diagnostics?',
      baseline: 'base',
      repetitions: 2,
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
      codeChecks: { json: true, requiredKeys: ['vendor', 'total'], maxLatencyMs: 500 },
    },
    cases: [
      { id: 'case-1', input: 'one' },
      { id: 'case-2', input: 'two' },
      { id: 'case-3', input: 'three' },
    ],
    runs: {
      'base.jsonl': [
        {
          armId: 'base',
          caseId: 'case-1',
          rep: 1,
          status: 'ok',
          wallMs: 250,
          output: '{"vendor":"Acme","total":42}',
        },
      ],
      'cand.jsonl': [
        {
          armId: 'cand',
          caseId: 'case-1',
          rep: 1,
          status: 'ok',
          wallMs: 900,
          output: '{"vendor":"Acme"}',
        },
      ],
    },
  });

  const probeResult = runEvalReport(dir, { command: 'check', probe: true }).analysis;
  assert.equal(probeResult.probe, true);
  assert.equal(probeResult.expectedCells, 1);
  assert.equal(probeResult.executionDeviations.length, 0);

  const summary = formatCheckSummary(probeResult);
  assert.match(summary, /probe/i);
  assert.match(summary, /required keys \(vendor, total\)/);
  assert.match(summary, /Missing: total/);
  assert.match(summary, /latency <= 500 ms/);
  assert.match(summary, /900 ms exceeds 500 ms/);

  const jsonPrinted = [];
  assert.equal(
    main(['check', dir, '--probe', '--json'], { print: (line) => jsonPrinted.push(line) }),
    0,
  );
  const parsed = JSON.parse(jsonPrinted[0]);
  assert.equal(parsed.probe, true);
  const candCell = parsed.cells.find((c) => c.armId === 'cand' && c.caseId === 'case-1');
  assert.ok(candCell);
  assert.ok(
    candCell.checks.some(
      (chk) =>
        chk.name === 'required keys (vendor, total)' &&
        !chk.passed &&
        /Missing: total/.test(chk.detail),
    ),
  );
  assert.ok(
    candCell.checks.some(
      (chk) =>
        chk.name === 'latency <= 500 ms' && !chk.passed && /900 ms exceeds 500 ms/.test(chk.detail),
    ),
  );

  const fullResult = runEvalReport(dir, { command: 'check' }).analysis;
  assert.equal(fullResult.expectedCells, 6);
  assert.ok(fullResult.deviations.some((d) => d.kind === 'missing'));

  const missingArmDir = scratch(t);
  writeFixture(missingArmDir, {
    spec: {
      title: 'Probe missing arm',
      question: 'Does --probe catch an arm missing the probe case?',
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'case-1', input: 'one' },
      { id: 'case-2', input: 'two' },
    ],
    runs: {
      'base.jsonl': [
        { armId: 'base', caseId: 'case-1', rep: 1, status: 'ok', wallMs: 100, output: 'ok' },
      ],
    },
  });
  const missingArmProbe = runEvalReport(missingArmDir, { command: 'check', probe: true }).analysis;
  assert.ok(
    missingArmProbe.deviations.some(
      (d) => d.kind === 'missing' && d.armId === 'cand' && d.caseId === 'case-1',
    ),
  );

  const emptyProbeDir = scratch(t);
  writeFixture(emptyProbeDir, {
    spec: {
      title: 'Empty probe',
      question: 'Does --probe fail loudly when zero probe cases are recorded?',
      arms: [{ id: 'base', label: 'Base', model: 'm-base' }],
    },
    cases: [{ id: 'case-1', input: 'one' }],
    runs: {},
  });
  assert.throws(
    () => runEvalReport(emptyProbeDir, { command: 'check', probe: true }),
    /probe check requires at least one recorded/i,
  );

  const accumDir = scratch(t);
  writeFixture(accumDir, {
    spec: {
      title: 'Accumulation probe',
      question: 'Does --probe isolate the probed case without flagging historical reps?',
      baseline: 'base',
      repetitions: 2,
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [
      { id: 'case-1', input: 'one' },
      { id: 'case-2', input: 'two' },
      { id: 'case-3', input: 'three' },
    ],
    runs: {
      'base.jsonl': [
        { armId: 'base', caseId: 'case-1', rep: 1, status: 'ok', wallMs: 200, output: 'ok' },
        { armId: 'base', caseId: 'case-1', rep: 2, status: 'ok', wallMs: 210, output: 'ok' },
        { armId: 'base', caseId: 'case-2', rep: 1, status: 'ok', wallMs: 220, output: 'ok' },
        { armId: 'base', caseId: 'case-2', rep: 2, status: 'ok', wallMs: 230, output: 'ok' },
        { armId: 'base', caseId: 'case-3', rep: 1, status: 'ok', wallMs: 240, output: 'ok' },
        { armId: 'base', caseId: 'case-3', rep: 2, status: 'ok', wallMs: 250, output: 'ok' },
      ],
      'cand.jsonl': [
        { armId: 'cand', caseId: 'case-1', rep: 1, status: 'ok', wallMs: 180, output: 'ok' },
      ],
    },
  });
  const accumProbe = runEvalReport(accumDir, { command: 'check', probe: true }).analysis;
  assert.equal(accumProbe.expectedCells, 1);
  assert.equal(accumProbe.executionDeviations.length, 0);
  assert.equal(
    accumProbe.deviations.some((d) => d.kind === 'missing'),
    false,
  );
  assert.equal(
    accumProbe.deviations.some((d) => d.kind === 'extra-receipt'),
    false,
  );

  const explicitCasesPrinted = [];
  assert.equal(
    main(['check', accumDir, '--probe', '--cases', 'case-1', '--json'], {
      print: (line) => explicitCasesPrinted.push(line),
    }),
    0,
  );
  const explicitParsed = JSON.parse(explicitCasesPrinted[0]);
  assert.equal(explicitParsed.cells.length, 2);
  assert.equal(explicitParsed.deviations.filter((d) => d.kind !== 'unreported-cost').length, 0);
  assert.throws(
    () => runEvalReport(accumDir, { command: 'check', probe: true, cases: 'nope' }),
    /unknown case id/i,
  );
});
