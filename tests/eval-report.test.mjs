import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeEval,
  escapeHtml,
  evaluateCodeChecks,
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
