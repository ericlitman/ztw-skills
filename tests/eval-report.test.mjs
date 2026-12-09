import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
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

function writeFixture(dir, { spec, cases, runs = {} }) {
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

test('evaluateCodeChecks evaluates every check kind without mutating raw output and ignores attached overrides', () => {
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

  const ignoredOverride = analyzeEval({
    spec: {
      title: 'Deterministic checks only',
      question: 'Are attached row.codeChecks overrides ignored?',
      arms: [{ id: 'a', label: 'Arm A', model: 'm-a' }],
      codeChecks: { json: true },
    },
    cases: [{ id: 'c1', input: 'return json' }],
    receipts: [
      {
        armId: 'a',
        caseId: 'c1',
        status: 'ok',
        wallMs: 200,
        output: 'not valid json',
        codeChecks: { passed: true, checks: [{ name: 'forged', passed: true }] },
      },
    ],
  });
  assert.equal(ignoredOverride.rankedArms[0].codePassCount, 0);
  assert.equal(ignoredOverride.rankedArms[0].passCount, 0);
});

test('hostile model outputs are strictly HTML-escaped and header renders factual title and question', () => {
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
      judge: { enabled: true, model: 'judge-a' },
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
  assert.ok(html.includes('<h1>Escape &lt;test&gt;</h1>'));
  assert.ok(html.includes('<p class="qualifier">Does output escape &lt;script&gt;?</p>'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('Bad &lt;img onerror=1&gt;'));
});

test('fixed canonical ranking sorts passRate -> codePassRate -> judgePassRate -> medianWallMs -> costUsd and excludes partial metrics', () => {
  const ranked = analyzeEval({
    spec: {
      title: 'Canonical ranking',
      question: 'Does fixed ranking order arms cleanly?',
      baseline: 'base',
      ranking: ['costUsd'],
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
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 1200, costUsd: 0.01, output: 'bad' },
      { armId: 'slow', caseId: 'c1', status: 'ok', wallMs: 2500, costUsd: 0.02, output: 'bad' },
      {
        armId: 'slow',
        caseId: 'c2',
        status: 'ok',
        wallMs: 2600,
        costUsd: 0.02,
        output: '{"ok":2}',
      },
      { armId: 'fast', caseId: 'c1', status: 'ok', wallMs: 400, costUsd: 0.05, output: '{"ok":1}' },
      { armId: 'fast', caseId: 'c2', status: 'ok', wallMs: 600, costUsd: 0.05, output: '{"ok":2}' },
    ],
  });
  assert.deepEqual(
    ranked.rankedArms.map((a) => a.id),
    ['fast', 'base', 'slow'],
  );
  const fast = ranked.rankedArms.find((a) => a.id === 'fast');
  const slow = ranked.rankedArms.find((a) => a.id === 'slow');
  assert.equal(fast.fixes, 1);
  assert.equal(fast.regressions, 0);
  assert.equal(fast.medianWallMs, 500);
  assert.equal(fast.p95WallMs, 600);
  assert.equal(slow.fixes, 1);
  assert.equal(slow.regressions, 1);

  const partialWall = analyzeEval({
    spec: {
      title: 'Partial latency tie-break',
      question: 'Does complete latency beat partial latency?',
      baseline: 'base',
      arms: [
        { id: 'cand', label: 'Cand', model: 'm-cand' },
        { id: 'base', label: 'Base', model: 'm-base' },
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
  assert.equal(partialWall.rankedArms[0].id, 'base');
  assert.equal(partialWall.rankedArms.find((a) => a.id === 'cand').wallPartial, true);

  const partialCost = analyzeEval({
    spec: {
      title: 'Partial cost tie-break',
      question: 'Does complete cost beat partial cost?',
      baseline: 'base',
      arms: [
        { id: 'cand', label: 'Cand', model: 'm-cand' },
        { id: 'base', label: 'Base', model: 'm-base' },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 0.02, output: 'ok' },
      { armId: 'base', caseId: 'c2', status: 'ok', wallMs: 200, costUsd: 0.02, output: 'ok' },
      { armId: 'cand', caseId: 'c1', status: 'ok', wallMs: 200, costUsd: 0.01, output: 'ok' },
      { armId: 'cand', caseId: 'c2', status: 'ok', wallMs: 200, costUsd: null, output: 'ok' },
    ],
  });
  assert.equal(partialCost.rankedArms[0].id, 'base');
  assert.equal(partialCost.rankedArms.find((a) => a.id === 'cand').costPartial, true);
});

test('sumTokensFromRow reads raw T3 TurnTokenUsage verbatim and usageStatus !== complete marks tokensPartial', () => {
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

  assert.equal(sumTokensFromRow({ input: 92, output: 24, total: 116 }), null);
  assert.equal(sumTokensFromRow({ total: 500 }), null);
  assert.equal(sumTokensFromRow(null), null);
  assert.equal(sumTokensFromRow({}), null);
  assert.equal(sumTokensFromRow({ usageStatus: 'unavailable' }), null);

  const partialUsage = analyzeEval({
    spec: {
      title: 'Partial usage status',
      question: 'Does usageStatus partial mark tokensPartial?',
      baseline: 'complete-arm',
      arms: [
        { id: 'complete-arm', label: 'Complete', model: 'm-a' },
        { id: 'partial-arm', label: 'Partial', model: 'm-b' },
        { id: 'legacy-arm', label: 'Legacy', model: 'm-c' },
      ],
    },
    cases: [{ id: 'c1', input: 'hello' }],
    receipts: [
      {
        armId: 'complete-arm',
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
        },
        costUsd: null,
        output: 'ok',
      },
      {
        armId: 'partial-arm',
        caseId: 'c1',
        status: 'ok',
        wallMs: 900,
        tokens: {
          inputTokens: 1000,
          outputTokens: 200,
          usageStatus: 'partial',
        },
        costUsd: 0.025,
        output: 'ok',
      },
      {
        armId: 'legacy-arm',
        caseId: 'c1',
        status: 'ok',
        wallMs: 1100,
        tokens: null,
        costUsd: null,
        output: 'ok',
      },
    ],
  });

  const completeArm = partialUsage.rankedArms.find((a) => a.id === 'complete-arm');
  const partialArm = partialUsage.rankedArms.find((a) => a.id === 'partial-arm');
  const legacyArm = partialUsage.rankedArms.find((a) => a.id === 'legacy-arm');

  assert.equal(completeArm.tokensPartial, false);
  assert.equal(completeArm.totalTokens, 390400);
  assert.equal(partialArm.tokensPartial, true);
  assert.equal(partialArm.totalTokens, 1200);
  assert.equal(legacyArm.totalTokens, null);

  const html = renderHtml(partialUsage);
  assert.ok(
    html.includes(
      '<td data-label="Tokens / cost" class="num"><div class="cell-stack"><div>390.4k tok</div><div class="meta-line">380k in (350k cached) · 10.4k out (4.2k reas)</div><div class="meta-line">Cost: Unreported</div></div></td>',
    ),
  );
  assert.ok(html.includes('Partial (1.2k tok) · 1k in · 200 out'));
  assert.ok(html.includes('<td data-label="Tokens / cost" class="num">Unreported</td>'));
  assert.equal(html.includes('$0.0000'), false);
});

test('strict judge enabled flag, single binary schema, and spec.judge.model mismatch enforcement', () => {
  const omittedJudge = analyzeEval({
    spec: {
      title: 'Omitted judge config',
      question: 'Does omitted spec.judge ignore attached verdicts uniformly?',
      arms: [
        { id: 'a', label: 'A', model: 'm-a' },
        { id: 'b', label: 'B', model: 'm-b' },
      ],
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
  assert.equal(omittedJudge.anyJudged, false);
  assert.equal(omittedJudge.rankedArms[0].passCount, 1);
  assert.equal(omittedJudge.rankedArms[1].passCount, 1);
  assert.equal(omittedJudge.rankedArms[0].judgePassRate, null);

  const judged = analyzeEval({
    spec: {
      title: 'Judge model check',
      question: 'Does wrong judge model invalidate judgePass without discarding arm execution?',
      baseline: 'good',
      arms: [
        { id: 'good', label: 'Good', model: 'm-good' },
        { id: 'wrong-judge', label: 'Wrong Judge', model: 'm-cand' },
        { id: 'legacy-judge', label: 'Legacy Judge', model: 'm-legacy' },
      ],
      judge: { enabled: true, model: 'expected-judge' },
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
    ],
    receipts: [
      {
        armId: 'good',
        caseId: 'c1',
        status: 'ok',
        wallMs: 300,
        output: 'ok',
        judge: { passed: true, reason: 'clean', judgeModel: ' expected-judge ' },
      },
      {
        armId: 'good',
        caseId: 'c2',
        status: 'ok',
        wallMs: 320,
        output: 'ok',
        judge: { passed: true, reason: 'clean', judgeModel: 'expected-judge' },
      },
      {
        armId: 'wrong-judge',
        caseId: 'c1',
        status: 'ok',
        wallMs: 250,
        output: 'ok',
        judge: { passed: true, reason: 'wrong model', judgeModel: 'other-judge' },
      },
      {
        armId: 'wrong-judge',
        caseId: 'c2',
        status: 'ok',
        wallMs: 260,
        output: 'ok',
        judge: { passed: true, reason: 'missing model' },
      },
      {
        armId: 'legacy-judge',
        caseId: 'c1',
        status: 'ok',
        wallMs: 200,
        output: 'ok',
        judge: { verdict: 'pass', judgeModel: 'expected-judge' },
      },
      {
        armId: 'legacy-judge',
        caseId: 'c2',
        status: 'ok',
        wallMs: 210,
        output: 'ok',
        judge: { passed: null, verdict: 'unidentified', reason: 'ambiguous' },
      },
    ],
  });

  const wrongArm = judged.rankedArms.find((a) => a.id === 'wrong-judge');
  assert.equal(wrongArm.okCount, 2);
  assert.equal(wrongArm.codePassCount, 2);
  assert.equal(wrongArm.medianWallMs, 255);
  assert.equal(wrongArm.judgePassCount, 0);
  assert.equal(wrongArm.passCount, 0);
  assert.equal(wrongArm.unpairedCount, 2);
  assert.equal(wrongArm.regressions, 0);
  assert.equal(
    judged.deviations.filter((d) => d.kind === 'judge-mismatch' && d.severity === 'error').length,
    2,
  );

  const legacyArm = judged.rankedArms.find((a) => a.id === 'legacy-judge');
  assert.equal(legacyArm.judgePassCount, 0);
  assert.equal(legacyArm.unpairedCount, 2);
  assert.equal(
    judged.caseReceipts[0].armCells.find((e) => e.arm.id === 'legacy-judge').cell.judge.state,
    'missing',
  );
  assert.equal(
    judged.caseReceipts[1].armCells.find((e) => e.arm.id === 'legacy-judge').cell.judge.state,
    'disagreement',
  );

  const html = renderHtml(judged);
  assert.match(html, /Judge: pass \(model mismatch\)/);
  assert.match(html, /expected expected-judge/);
  const summary = formatCheckSummary(judged);
  assert.match(summary, /\[pass, judge-mismatch\] judge/);
});

test('routing mismatches, invalid rep, comparable baseline pairing, and separate retry spend', () => {
  const analysis = analyzeEval({
    spec: {
      title: 'Pairing and retries',
      question: 'Are non-comparable cells unpaired and retry spend separated?',
      baseline: 'base',
      arms: [
        {
          id: 'base',
          label: 'Base',
          providerInstanceId: 'prov-a',
          model: 'm-base',
          options: { effort: 'high' },
        },
        {
          id: 'cand',
          label: 'Candidate',
          providerInstanceId: 'prov-b',
          model: 'm-cand',
          options: { effort: 'high' },
        },
      ],
    },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c2', input: 'two' },
      { id: 'c3', input: 'three' },
      { id: 'c4', input: 'four' },
      { id: 'c5', input: 'five' },
    ],
    receipts: [
      {
        armId: 'base',
        caseId: 'c1',
        status: 'ok',
        providerInstanceId: 'prov-a',
        requestedModel: 'm-base',
        executedModel: 'm-base',
        options: { effort: 'high' },
        wallMs: 200,
        output: 'ok',
      },
      {
        armId: 'base',
        caseId: 'c2',
        status: 'ok',
        providerInstanceId: 'prov-a',
        requestedModel: 'm-base',
        executedModel: 'm-base',
        options: { effort: 'high' },
        wallMs: 200,
        output: 'ok',
      },
      {
        armId: 'base',
        caseId: 'c3',
        status: 'ok',
        providerInstanceId: 'prov-a',
        requestedModel: 'm-base',
        executedModel: 'm-base',
        options: { effort: 'high' },
        wallMs: 200,
        output: 'ok',
      },
      {
        armId: 'base',
        caseId: 'c4',
        status: 'ok',
        providerInstanceId: 'prov-a',
        requestedModel: 'm-base',
        executedModel: 'm-base',
        options: { effort: 'high' },
        wallMs: 200,
        output: 'ok',
      },
      {
        armId: 'base',
        caseId: 'c5',
        status: 'ok',
        providerInstanceId: 'prov-a',
        requestedModel: 'm-base',
        executedModel: 'm-base',
        options: { effort: 'high' },
        wallMs: 200,
        output: 'ok',
      },
      {
        armId: 'cand',
        caseId: 'c1',
        status: 'interrupted',
        error: 'provider overload',
        providerInstanceId: 'prov-b',
        requestedModel: 'm-cand',
        executedModel: 'm-cand',
        options: { effort: 'high' },
        wallMs: 400,
        tokens: { inputTokens: 800, outputTokens: 200, usageStatus: 'complete' },
        costUsd: 0.02,
      },
      {
        armId: 'cand',
        caseId: 'c1',
        status: 'ok',
        retried: true,
        retryReason: 'provider overload',
        providerInstanceId: 'prov-b',
        requestedModel: 'm-cand',
        executedModel: 'm-cand',
        options: { effort: 'high' },
        wallMs: 300,
        tokens: { inputTokens: 1000, outputTokens: 200, usageStatus: 'complete' },
        costUsd: 0.03,
        output: 'ok',
      },
      {
        armId: 'cand',
        caseId: 'c2',
        status: 'failed',
        error: 'assertion error',
        providerInstanceId: 'prov-b',
        requestedModel: 'm-cand',
        executedModel: 'm-cand',
        options: { effort: 'high' },
        wallMs: 150,
        tokens: { inputTokens: 200, outputTokens: 50, usageStatus: 'complete' },
        costUsd: 0.005,
      },
      {
        armId: 'cand',
        caseId: 'c3',
        status: 'skipped',
        providerInstanceId: 'prov-b',
        requestedModel: 'm-cand',
        executedModel: 'm-cand',
        options: { effort: 'high' },
      },
      {
        armId: 'cand',
        caseId: 'c4',
        status: 'interrupted',
        error: 'timeout',
        providerInstanceId: 'prov-b',
        requestedModel: 'm-cand',
        executedModel: 'm-cand',
        options: { effort: 'high' },
      },
      {
        armId: 'cand',
        caseId: 'c5',
        status: 'ok',
        providerInstanceId: 'prov-wrong',
        requestedModel: 'm-cand',
        executedModel: 'm-wrong',
        options: { effort: 'low' },
        wallMs: 100,
        output: 'ok',
      },
      { armId: 'cand', caseId: 'c1', rep: 0, status: 'failed', error: 'bad rep' },
    ],
  });

  const cand = analysis.rankedArms.find((a) => a.id === 'cand');
  assert.equal(cand.okCount, 1);
  assert.equal(cand.passCount, 1);
  assert.equal(cand.failedCount, 1);
  assert.equal(cand.skippedCount, 1);
  assert.equal(cand.interruptedCount, 1);
  assert.equal(cand.mismatchCount, 1);
  assert.equal(cand.retriedCount, 1);
  assert.equal(cand.regressions, 1);
  assert.equal(cand.fixes, 0);
  assert.equal(cand.unpairedCount, 3);
  assert.equal(cand.totalTokens, 2450);
  assert.equal(cand.retryTokens, 1200);
  assert.ok(Math.abs(cand.costUsd - 0.055) < 1e-12);
  assert.equal(cand.retryCostUsd, 0.03);
  assert.equal(cand.costPartial, true);
  assert.equal(cand.tokensPartial, true);

  assert.equal(
    analysis.caseReceipts[2].armCells.find((e) => e.arm.id === 'cand').vsBaseline,
    'unpaired',
  );
  assert.equal(
    analysis.caseReceipts[3].armCells.find((e) => e.arm.id === 'cand').vsBaseline,
    'unpaired',
  );
  assert.equal(
    analysis.caseReceipts[4].armCells.find((e) => e.arm.id === 'cand').vsBaseline,
    'unpaired',
  );
  assert.ok(analysis.deviations.some((d) => d.kind === 'invalid-rep'));
  assert.ok(analysis.deviations.some((d) => d.kind === 'model-mismatch'));
  assert.ok(analysis.deviations.some((d) => d.kind === 'provider-mismatch'));
  assert.ok(analysis.deviations.some((d) => d.kind === 'options-mismatch'));

  const html = renderHtml(analysis);
  assert.match(html, /Retries: \$0\.0300 · 1\.2k tok/);
  assert.match(html, /retried \(retry \$0\.0300 · 1\.2k tok\)/);
  assert.match(html, /<span class="num">\$0\.0500<\/span>/);
  assert.match(html, /<span class="num">\$0\.0050<\/span>/);
  assert.deepEqual(
    analysis.caseReceipts.map((entry) => entry.case.id),
    ['c1', 'c2', 'c3', 'c4', 'c5'],
  );
  assert.ok(html.indexOf('>c2<') < html.indexOf('>c3<'));
  assert.ok(html.indexOf('>c3<') < html.indexOf('>c1<'));
  const summary = formatCheckSummary(analysis);
  assert.match(summary, /retries=\$0\.0300 · 1\.2k tok/);

  const failedOverloadRetry = analyzeEval({
    spec: {
      title: 'Failed overload retry',
      question: 'Is a failed overload retry unpaired with accurate retry spend?',
      baseline: 'base',
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
    },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [
      { armId: 'base', caseId: 'c1', status: 'ok', wallMs: 200, output: 'ok' },
      {
        armId: 'cand',
        caseId: 'c1',
        status: 'interrupted',
        error: 'overload',
        tokens: { inputTokens: 800, outputTokens: 200, usageStatus: 'complete' },
        costUsd: 0.02,
      },
      {
        armId: 'cand',
        caseId: 'c1',
        status: 'failed',
        retried: true,
        retryReason: 'overload',
        error: 'provider 500',
        wallMs: 250,
        tokens: { inputTokens: 1000, outputTokens: 200, usageStatus: 'complete' },
        costUsd: 0.03,
      },
    ],
  });
  const failedRetryArm = failedOverloadRetry.rankedArms.find((a) => a.id === 'cand');
  const failedRetryEntry = failedOverloadRetry.caseReceipts[0].armCells.find(
    (e) => e.arm.id === 'cand',
  );
  assert.equal(failedRetryArm.failedCount, 1);
  assert.equal(failedRetryArm.regressions, 0);
  assert.equal(failedRetryArm.unpairedCount, 1);
  assert.equal(failedRetryEntry.cell.status, 'failed');
  assert.equal(failedRetryEntry.vsBaseline, 'unpaired');
  assert.equal(failedRetryArm.costUsd, 0.05);
  assert.equal(failedRetryArm.retryCostUsd, 0.03);
  const failedRetryHtml = renderHtml(failedOverloadRetry);
  assert.match(failedRetryHtml, /\$0\.0500/);
  assert.match(failedRetryHtml, /Retries: \$0\.0300 · 1\.2k tok/);
  assert.match(failedRetryHtml, /retried \(retry \$0\.0300 · 1\.2k tok\)/);

  const unreportedRetry = analyzeEval({
    spec: {
      title: 'Unreported retry spend',
      question: 'Does missing prior spend avoid fabricating zero?',
      arms: [{ id: 'a', label: 'A', model: 'm-a' }],
    },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [
      { armId: 'a', caseId: 'c1', status: 'interrupted', error: 'overload' },
      { armId: 'a', caseId: 'c1', status: 'ok', retried: true, wallMs: 200, output: 'ok' },
    ],
  });
  assert.equal(unreportedRetry.rankedArms[0].retryTokens, null);
  assert.equal(unreportedRetry.rankedArms[0].retryCostUsd, null);
  assert.match(renderHtml(unreportedRetry), /Retries: Unreported/);
  assert.equal(renderHtml(unreportedRetry).includes('$0.0000'), false);

  const partialRetry = analyzeEval({
    spec: { title: 'Partial retry', question: 'q', arms: [{ id: 'a', label: 'A', model: 'm-a' }] },
    cases: [{ id: 'c1', input: 'one' }],
    receipts: [
      { armId: 'a', caseId: 'c1', status: 'interrupted', tokens: null, costUsd: null },
      {
        armId: 'a',
        caseId: 'c1',
        status: 'ok',
        retried: true,
        wallMs: 220,
        tokens: { inputTokens: 1000, outputTokens: 200, usageStatus: 'partial' },
        costUsd: 0.03,
        output: 'ok',
      },
    ],
  });
  const partialCell = partialRetry.caseReceipts[0].armCells[0].cell;
  assert.equal(partialCell.tokensPartial, true);
  assert.equal(partialCell.costPartial, true);
  const partialHtml = renderHtml(partialRetry);
  assert.match(partialHtml, /<span class="num">Partial \(1\.2k tok\)<\/span>/);
  assert.match(partialHtml, /<span class="num">Partial \(\$0\.0300\)<\/span>/);
});

test('loadEval enforces authoritative spec.arms, strict IDs, misfiled row.armId, and --arms selection', (t) => {
  for (const badId of ['', ' lead', 'trail ', '.', '..', 'a/b', 'a\\b', 'a\u0000b']) {
    const dir = scratch(t);
    writeFixture(dir, {
      spec: { title: 'Bad arm', question: 'q', arms: [{ id: badId, model: 'm' }] },
      cases: [{ id: 'c1', input: 'hi' }],
    });
    assert.throws(() => loadEval(dir), /invalid arm id/i, JSON.stringify(badId));
  }

  const noArmsDir = scratch(t);
  writeFixture(noArmsDir, {
    spec: { title: 'No arms', question: 'q', arms: [] },
    cases: [{ id: 'c1', input: 'hi' }],
  });
  assert.throws(() => loadEval(noArmsDir), /non-empty arms array/i);

  const dupArmDir = scratch(t);
  writeFixture(dupArmDir, {
    spec: {
      title: 'Dup arm',
      question: 'q',
      arms: [
        { id: 'a', model: 'm' },
        { id: 'a', model: 'm' },
      ],
    },
    cases: [{ id: 'c1', input: 'hi' }],
  });
  assert.throws(() => loadEval(dupArmDir), /duplicate arm id "a"/i);

  const dupCaseDir = scratch(t);
  writeFixture(dupCaseDir, {
    spec: { title: 'Dup case', question: 'q', arms: [{ id: 'a', model: 'm' }] },
    cases: [
      { id: 'c1', input: 'one' },
      { id: 'c1', input: 'two' },
    ],
  });
  assert.throws(() => loadEval(dupCaseDir), /duplicate case id "c1"/i);

  const nulCaseDir = scratch(t);
  writeFixture(nulCaseDir, {
    spec: { title: 'Nul case', question: 'q', arms: [{ id: 'a', model: 'm' }] },
    cases: [{ id: 'c\u00001', input: 'one' }],
  });
  assert.throws(() => loadEval(nulCaseDir), /valid non-empty string id/i);

  const misfiledDir = scratch(t);
  writeFixture(misfiledDir, {
    spec: {
      title: 'Misfiled armId',
      question: 'q',
      arms: [
        { id: 'a', model: 'm-a' },
        { id: 'b', model: 'm-b' },
      ],
    },
    cases: [{ id: 'c1', input: 'one' }],
    runs: {
      'a.jsonl': [{ armId: 'b', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
    },
  });
  assert.throws(() => loadEval(misfiledDir), /does not match file arm "a"/i);

  const selectDir = scratch(t);
  writeFixture(selectDir, {
    spec: {
      title: 'Arm selection',
      question: 'Does --arms filter and deduplicate preserving order?',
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
      'old.jsonl': [{ armId: 'old', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
      'new.jsonl': [{ armId: 'new', caseId: 'c1', status: 'ok', wallMs: 150, output: 'ok' }],
    },
  });
  const selected = runEvalReport(selectDir, {
    command: 'render',
    arms: 'new,base,new',
    baseline: 'base',
  }).analysis;
  assert.deepEqual(
    selected.rankedArms.map((a) => a.id),
    ['new', 'base'],
  );
  const noBase = runEvalReport(selectDir, { command: 'render', arms: 'old,new' });
  assert.equal(noBase.analysis.baselineId, null);
  assert.equal(noBase.analysis.caseReceipts[0].armCells[0].vsBaseline, 'none');
  assert.ok(noBase.html.includes('<div class="metric-value">No baseline</div>'));
  assert.ok(noBase.html.includes('<div class="metric-sub">No baseline diff</div>'));
  assert.ok(noBase.html.includes('<td data-label="Vs baseline" class="num">—</td>'));
  assert.throws(() => loadEval(selectDir, { arms: '' }), /empty arm id/i);
  assert.throws(() => loadEval(selectDir, { arms: 'base,,new' }), /empty arm id/i);
  assert.throws(() => loadEval(selectDir, { arms: 'base,typo' }), /unknown arm id "typo"/i);
  assert.throws(
    () => runEvalReport(selectDir, { command: 'render', baseline: 'typo' }),
    /unknown baseline "typo"/i,
  );
  const oneCase = [{ id: 'c1', input: 'hi' }];
  const baseArm = [{ id: 'a', model: 'm-a' }];
  assert.throws(
    () =>
      analyzeEval(
        {
          spec: { title: 't', question: 'q', baseline: 'typo', arms: baseArm },
          cases: oneCase,
          receipts: [],
        },
        { arms: 'a', compareBaseline: false },
      ),
    /unknown baseline "typo"/i,
  );
  for (const repetitions of ['3', 0]) {
    assert.throws(
      () =>
        analyzeEval({
          spec: { title: 't', question: 'q', repetitions, arms: baseArm },
          cases: oneCase,
          receipts: [],
        }),
      /invalid spec\.repetitions/i,
    );
  }
});

test('symlink refusal covers spec.json, cases.jsonl, runs/, selected and unselected runs/*.jsonl, and report.html', (t) => {
  const baseSpec = {
    title: 'Symlink tests',
    question: 'Are all symlinks refused?',
    arms: [
      { id: 'a', label: 'Arm A', model: 'm-a' },
      { id: 'b', label: 'Arm B', model: 'm-b' },
    ],
  };
  const baseCases = [{ id: 'c1', input: 'hi' }];

  const specLinkDir = scratch(t);
  writeFixture(specLinkDir, { spec: baseSpec, cases: baseCases });
  const externalSpec = join(scratch(t), 'real-spec.json');
  writeFileSync(externalSpec, JSON.stringify(baseSpec));
  rmSync(join(specLinkDir, 'spec.json'));
  symlinkSync(externalSpec, join(specLinkDir, 'spec.json'));
  assert.throws(() => loadEval(specLinkDir), /refusing non-regular file/i);

  const casesLinkDir = scratch(t);
  writeFixture(casesLinkDir, { spec: baseSpec, cases: baseCases });
  rmSync(join(casesLinkDir, 'cases.jsonl'));
  symlinkSync(join(casesLinkDir, 'missing-target'), join(casesLinkDir, 'cases.jsonl'));
  assert.throws(() => loadEval(casesLinkDir), /refusing non-regular file/i);

  const runsDirLink = scratch(t);
  writeFixture(runsDirLink, { spec: baseSpec, cases: baseCases });
  const externalRuns = scratch(t);
  rmSync(join(runsDirLink, 'runs'), { recursive: true });
  symlinkSync(externalRuns, join(runsDirLink, 'runs'));
  assert.throws(() => loadEval(runsDirLink), /refusing non-directory runs path/i);

  const unselectedLinkDir = scratch(t);
  writeFixture(unselectedLinkDir, {
    spec: baseSpec,
    cases: baseCases,
    runs: {
      'a.jsonl': [{ armId: 'a', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
    },
  });
  symlinkSync(
    join(unselectedLinkDir, 'runs', 'a.jsonl'),
    join(unselectedLinkDir, 'runs', 'b.jsonl'),
  );
  assert.throws(
    () => loadEval(unselectedLinkDir, { arms: 'a' }),
    /refusing symlink in runs directory/i,
  );

  const danglingRunLinkDir = scratch(t);
  writeFixture(danglingRunLinkDir, {
    spec: baseSpec,
    cases: baseCases,
    runs: {
      'a.jsonl': [{ armId: 'a', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
    },
  });
  symlinkSync(
    join(danglingRunLinkDir, 'nope.jsonl'),
    join(danglingRunLinkDir, 'runs', 'other.jsonl'),
  );
  assert.throws(() => loadEval(danglingRunLinkDir), /refusing symlink in runs directory/i);

  const htmlLinkDir = scratch(t);
  writeFixture(htmlLinkDir, {
    spec: baseSpec,
    cases: baseCases,
    runs: {
      'a.jsonl': [{ armId: 'a', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }],
      'b.jsonl': [{ armId: 'b', caseId: 'c1', status: 'ok', wallMs: 120, output: 'ok' }],
    },
  });
  const receiptPath = join(htmlLinkDir, 'runs', 'a.jsonl');
  const receiptBefore = readFileSync(receiptPath, 'utf8');
  symlinkSync(receiptPath, join(htmlLinkDir, 'report.html'));
  assert.throws(
    () => runEvalReport(htmlLinkDir, { command: 'render' }),
    /refusing to overwrite non-regular file/i,
  );
  assert.equal(readFileSync(receiptPath, 'utf8'), receiptBefore);
  assert.equal(lstatSync(join(htmlLinkDir, 'report.html')).isSymbolicLink(), true);

  rmSync(join(htmlLinkDir, 'report.html'));
  symlinkSync(join(htmlLinkDir, 'dangling-target.html'), join(htmlLinkDir, 'report.html'));
  assert.throws(
    () => runEvalReport(htmlLinkDir, { command: 'render' }),
    /refusing to overwrite non-regular file/i,
  );

  rmSync(join(htmlLinkDir, 'report.html'));

  mkdirSync(join(htmlLinkDir, 'runs', 'archive'), { recursive: true });
  writeFileSync(
    join(htmlLinkDir, 'runs', 'archive', 'cand-2026.jsonl'),
    `${JSON.stringify({ armId: 'other', caseId: 'bad', status: 'failed' })}\n`,
  );
  const rendered = runEvalReport(htmlLinkDir, { command: 'render' });
  assert.ok(existsSync(rendered.htmlPath));
  assert.equal(existsSync(join(htmlLinkDir, 'report.md')), false);
  assert.equal(rendered.analysis.deviations[0].kind, 'archived-repair');
  assert.match(rendered.analysis.deviations[0].message, /runs\/archive\/cand-2026\.jsonl/);
  assert.ok(
    rendered.html.indexOf('runs/archive/cand-2026.jsonl') >
      rendered.html.indexOf('id="deviations"') &&
      rendered.html.indexOf('runs/archive/cand-2026.jsonl') <
        rendered.html.indexOf('id="comparison"'),
  );

  const promptGuardDir = scratch(t);
  writeFixture(promptGuardDir, {
    spec: { title: 'Prompt guard', question: 'q', arms: [{ id: 'a', model: 'm-a' }] },
    cases: baseCases,
    runs: { 'a.jsonl': [{ armId: 'a', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }] },
  });
  writeFileSync(join(promptGuardDir, 'report.html'), 'original prompt');
  mkdirSync(join(promptGuardDir, 'nested'), { recursive: true });
  mkdirSync(join(promptGuardDir, 'prompts'), { recursive: true });
  symlinkSync(join(promptGuardDir, 'nested'), join(promptGuardDir, 'prompts', 'link'));
  linkSync(join(promptGuardDir, 'report.html'), join(promptGuardDir, 'prompts', 'hard.md'));
  for (const promptFile of [
    'report.html',
    'prompts/link/../report.html',
    'prompts/hard.md',
    join(promptGuardDir, 'report.html'),
  ]) {
    writeFileSync(
      join(promptGuardDir, 'spec.json'),
      JSON.stringify({
        title: 'Prompt guard',
        question: 'q',
        arms: [{ id: 'a', model: 'm-a', promptFile }],
      }),
    );
    assert.throws(
      () => runEvalReport(promptGuardDir, { command: 'render' }),
      /refusing to overwrite raw eval input/i,
      promptFile,
    );
    assert.equal(readFileSync(join(promptGuardDir, 'report.html'), 'utf8'), 'original prompt');
  }

  const caseGuardDir = scratch(t);
  writeFixture(caseGuardDir, {
    spec: {
      title: 'Case guard',
      question: 'q',
      arms: [{ id: 'a', model: 'm-a', promptFile: 'Report.html' }],
    },
    cases: baseCases,
    runs: { 'a.jsonl': [{ armId: 'a', caseId: 'c1', status: 'ok', wallMs: 100, output: 'ok' }] },
  });
  writeFileSync(join(caseGuardDir, 'Report.html'), 'original case prompt');
  if (existsSync(join(caseGuardDir, 'report.html'))) {
    assert.throws(
      () => runEvalReport(caseGuardDir, { command: 'render' }),
      /refusing to overwrite raw eval input/i,
    );
  } else {
    runEvalReport(caseGuardDir, { command: 'render' });
  }
  assert.equal(readFileSync(join(caseGuardDir, 'Report.html'), 'utf8'), 'original case prompt');
});

test('check --probe <caseId> matches verbatim case IDs with commas, works on accumulation, and rejects retired flags', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Accumulation probe',
      question: 'Does verbatim --probe isolate one rep-1 case without flagging historical reps?',
      baseline: 'base',
      repetitions: 2,
      arms: [
        { id: 'base', label: 'Base', model: 'm-base' },
        { id: 'cand', label: 'Cand', model: 'm-cand' },
      ],
      codeChecks: { json: true, requiredKeys: ['vendor', 'total'], maxLatencyMs: 500 },
    },
    cases: [
      { id: 'case,1', input: 'one' },
      { id: 'case-2', input: 'two' },
    ],
    runs: {
      'base.jsonl': [
        {
          armId: 'base',
          caseId: 'case,1',
          rep: 1,
          status: 'ok',
          wallMs: 250,
          output: '{"vendor":"Acme","total":42}',
        },
        {
          armId: 'base',
          caseId: 'case,1',
          rep: 2,
          status: 'ok',
          wallMs: 260,
          output: '{"vendor":"Acme","total":42}',
        },
        {
          armId: 'base',
          caseId: 'case-2',
          rep: 1,
          status: 'ok',
          wallMs: 270,
          output: '{"vendor":"Acme","total":10}',
        },
        {
          armId: 'base',
          caseId: 'case-2',
          rep: 2,
          status: 'ok',
          wallMs: 280,
          output: '{"vendor":"Acme","total":10}',
        },
      ],
      'cand.jsonl': [
        {
          armId: 'cand',
          caseId: 'case,1',
          rep: 1,
          status: 'ok',
          wallMs: 900,
          output: '{"vendor":"Acme"}',
        },
      ],
    },
  });

  const printed = [];
  assert.equal(
    main(['check', dir, '--probe', 'case,1'], { print: (line) => printed.push(line) }),
    0,
  );
  const output = printed.join('\n');
  assert.match(output, /Scope: probe case "case,1"/);
  assert.match(output, /required keys \(vendor, total\)/);
  assert.match(output, /Missing: total/);
  assert.match(output, /900 ms exceeds 500 ms/);

  const probeAnalysis = runEvalReport(dir, { command: 'check', probe: 'case,1' }).analysis;
  assert.equal(probeAnalysis.probe, true);
  assert.equal(probeAnalysis.expectedCells, 1);
  assert.equal(probeAnalysis.executionDeviations.length, 0);
  assert.equal(
    probeAnalysis.deviations.some((d) => d.kind === 'missing' || d.kind === 'extra-receipt'),
    false,
  );

  assert.equal(main(['check', dir, '--probe', 'case,1', '--arms', 'cand'], { print: () => {} }), 0);
  const candProbe = runEvalReport(dir, {
    command: 'check',
    probe: 'case,1',
    arms: 'cand',
  }).analysis;
  assert.equal(candProbe.baselineId, null);
  assert.deepEqual(
    candProbe.rankedArms.map((a) => a.id),
    ['cand'],
  );

  assert.throws(
    () => runEvalReport(dir, { command: 'check', probe: 'unknown-case' }),
    /unknown probe case id/i,
  );

  for (const args of [
    [],
    ['render'],
    ['nope', dir],
    ['render', dir, '--probe', 'case,1'],
    ['render', dir, '--out', join(dir, 'published')],
    ['check', dir, '--baseline', 'base'],
    ['check', dir, '--runs', 'base.jsonl'],
    ['check', dir, '--cases', 'case,1'],
    ['check', dir, '--json'],
  ]) {
    const run = spawnSync(process.execPath, [evalReportScript, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
  }

  const emptyDir = scratch(t);
  assert.throws(() => runEvalReport(emptyDir, { command: 'check' }), /missing spec\.json/);
});

test('HTML report enforces T3 CSS wrapping contract and displays Leading arm: None when zero receipts exist', (t) => {
  const dir = scratch(t);
  writeFixture(dir, {
    spec: {
      title: 'Zero receipts report',
      question: 'Does an empty run avoid crowning a leader?',
      baseline: 'base',
      arms: [
        { id: 'base', label: 'Baseline Arm', model: 'm-base' },
        { id: 'cand', label: 'Candidate Arm', model: 'm-cand' },
      ],
    },
    cases: [{ id: 'c1', input: 'hi' }],
    runs: {},
  });

  const printed = [];
  const code = main(['render', dir, '--title', 'Empty Matrix'], {
    print: (line) => printed.push(line),
  });
  assert.equal(code, 0);
  const htmlPath = join(dir, 'report.html');
  assert.ok(existsSync(htmlPath));
  assert.equal(existsSync(join(dir, 'report.md')), false);

  const html = readFileSync(htmlPath, 'utf8');
  assert.ok(html.includes('<title>Empty Matrix</title>'));
  assert.ok(html.includes('<h1>Empty Matrix</h1>'));
  assert.ok(
    html.includes(
      '<div class="metric-label">Leading arm</div>\n      <div class="metric-value">None</div>',
    ),
  );
  assert.equal(html.includes('No change'), false);
  assert.equal(html.includes('+0 / -0'), false);
  assert.ok(html.indexOf('id="deviations"') < html.indexOf('id="comparison"'));

  const styleBlock = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  assert.doesNotMatch(styleBlock, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(styleBlock, /\brgba?\s*\(/i);
  assert.doesNotMatch(styleBlock, /\bhsla?\s*\(/i);
  assert.doesNotMatch(styleBlock, /\d+vh\b/i);
  assert.doesNotMatch(styleBlock, /height\s*:\s*100%/i);
  assert.equal((html.match(/var\(--card\)/g) ?? []).length, 1);
  assert.doesNotMatch(styleBlock, /\btransition\s*:/i);
  assert.equal(html.includes('<script>'), false);
  assert.ok(styleBlock.includes('tabular-nums'));
  assert.doesNotMatch(styleBlock, /\.arm-pill\s*\{[^}]*white-space\s*:\s*nowrap/);
  assert.match(styleBlock, /\.arm-pill\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\bh1\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.arm-name\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.arm-output-title\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
  assert.match(styleBlock, /\.cell-stack\s*\{[^}]*overflow-wrap\s*:\s*anywhere/);
});
