import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  bootstrap,
  ensureRepo,
  moduleName,
  render,
  rulesetBody,
  stacks,
  validate,
} from '../skills/repo-bootstrap/scripts/bootstrap.mjs';
import {
  decide,
  dispose,
  isWaiting,
  main,
  parseConfig,
  readLedger,
  ledgerPath,
  resolve,
  sourceOf,
  status,
  validateDisposition,
  watch,
} from '../skills/land-the-pr/scripts/pr-watch.mjs';
import { exitCode, overlapReport, prOverlap } from '../skills/run-tickets/scripts/pr-overlap.mjs';

const script = (path) => fileURLToPath(new URL(`../skills/${path}`, import.meta.url));
const scripts = {
  prWatch: script('land-the-pr/scripts/pr-watch.mjs'),
  prOverlap: script('run-tickets/scripts/pr-overlap.mjs'),
  bootstrap: script('repo-bootstrap/scripts/bootstrap.mjs'),
  headWatch: script('wait-right/scripts/gh-head-watch.sh'),
};

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ztw-skills-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('every script parses', () => {
  for (const path of [scripts.prWatch, scripts.prOverlap, scripts.bootstrap]) {
    const run = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${path}\n${run.stderr}`);
  }
  for (const shell of ['bash', 'sh']) {
    const run = spawnSync(shell, ['-n', scripts.headWatch], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${shell} -n\n${run.stderr}`);
  }
});

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

const observation = (overrides = {}) => ({
  number: 7,
  state: 'open',
  draft: false,
  head: HEAD,
  base: 'main',
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  reviewDecision: null,
  autoMerge: false,
  config: { reviewers: [], checks: [] },
  required: ['lint'],
  checks: [{ name: 'lint', state: 'success' }],
  reviews: [],
  threads: [],
  ...overrides,
});

const thread = (id, extra = {}) => ({
  id,
  resolved: false,
  outdated: false,
  path: 'src/a.ts',
  line: 3,
  source: 'coderabbit',
  login: 'coderabbitai',
  body: 'Null input crashes the parser',
  url: `https://github.com/o/r/pull/7#${id}`,
  ...extra,
});

test('review sources are named by their GitHub logins', () => {
  const cases = [
    [{ __typename: 'Bot', login: 'coderabbitai' }, 'coderabbit'],
    [{ __typename: 'Bot', login: 'coderabbitai[bot]' }, 'coderabbit'],
    [{ __typename: 'Bot', login: 'greptile-apps' }, 'greptile'],
    [{ __typename: 'Bot', login: 'copilot-pull-request-reviewer' }, 'copilot'],
    [{ __typename: 'Bot', login: 'cursor' }, 'bugbot'],
    [{ __typename: 'Bot', login: 'renovate' }, 'bot:renovate'],
    [{ __typename: 'User', login: 'octocat' }, 'human'],
    [null, 'unknown'],
  ];
  for (const [author, source] of cases) assert.equal(sourceOf(author), source, author?.login);
});

test('the repository file configures checks and reviewers, and a bad block fails loudly', () => {
  assert.deepEqual(parseConfig(null), { reviewers: [], checks: [] });
  assert.deepEqual(parseConfig('# no block'), { reviewers: [], checks: [] });
  const text = '# x\n\n```json\n{ "checks": ["lint"], "reviewers": ["copilot"] }\n```\n';
  assert.deepEqual(parseConfig(text), { reviewers: ['copilot'], checks: ['lint'] });
  assert.throws(() => parseConfig('```json\n{ nope }\n```'), /invalid json/);
  assert.throws(() => parseConfig('```json\n{ "checks": "lint" }\n```'), /list of names/);
});

test('the PR state follows its precedence', () => {
  const ledger = [{ kind: 'disposition', thread: 't1', class: 'inert', action: 'waive' }];
  const cases = [
    ['merged', { state: 'merged' }, 'MERGED'],
    ['closed', { state: 'closed' }, 'CLOSED'],
    ['draft', { draft: true }, 'DRAFT'],
    ['conflict', { mergeable: 'CONFLICTING' }, 'CONFLICT'],
    ['failed check', { checks: [{ name: 'lint', state: 'failure' }] }, 'CI_FAILED'],
    ['pending check', { checks: [{ name: 'lint', state: 'pending' }] }, 'CI_RUNNING'],
    ['absent required check', { checks: [] }, 'CI_RUNNING'],
    ['mergeability unknown', { mergeState: 'UNKNOWN' }, 'CI_RUNNING'],
    [
      'no required set gates on every non-review check',
      { required: [], checks: [{ name: 'build', state: 'cancelled' }] },
      'CI_FAILED',
    ],
    [
      'a review bot check never gates CI',
      { required: [], checks: [{ name: 'CodeRabbit', state: 'failure' }] },
      'MERGE_READY',
    ],
    [
      'expected reviewer has not posted',
      { config: { reviewers: ['copilot'], checks: [] } },
      'REVIEW_RUNNING',
    ],
    [
      'expected reviewer reviewed an older head',
      {
        config: { reviewers: ['copilot'], checks: [] },
        reviews: [{ source: 'copilot', state: 'COMMENTED', commit: OLD }],
      },
      'REVIEW_RUNNING',
    ],
    [
      'expected reviewer check still pending after a review',
      {
        config: { reviewers: ['coderabbit'], checks: [] },
        checks: [
          { name: 'lint', state: 'success' },
          { name: 'CodeRabbit', state: 'pending' },
        ],
        reviews: [{ source: 'coderabbit', state: 'COMMENTED', commit: HEAD }],
      },
      'REVIEW_RUNNING',
    ],
    ['open thread', { threads: [thread('t1')] }, 'THREADS_OPEN'],
    ['resolved thread', { threads: [thread('t1', { resolved: true })] }, 'MERGE_READY'],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, 'CHANGES_REQUESTED'],
    ['behind', { mergeState: 'BEHIND' }, 'BLOCKED'],
    ['unstable is mergeable', { mergeState: 'UNSTABLE' }, 'MERGE_READY'],
  ];
  for (const [name, overrides, state] of cases) {
    assert.equal(decide(observation(overrides), ledger).state, state, name);
  }
  const done = decide(
    observation({
      config: { reviewers: ['copilot'], checks: [] },
      reviews: [
        { source: 'copilot', state: 'COMMENTED', commit: OLD },
        { source: 'copilot', state: 'COMMENTED', commit: HEAD },
        { source: 'human', state: 'APPROVED', commit: HEAD },
      ],
      threads: [thread('t1'), thread('t2')],
    }),
    ledger,
  );
  assert.equal(done.state, 'THREADS_OPEN');
  assert.equal(done.detail, 'open=2 unclassed=1');
  assert.equal(done.heads, 2);
  assert.equal(done.openThreads[0].disposition.class, 'inert');
  assert.equal(decide(observation(), [], ['greptile']).state, 'REVIEW_RUNNING');
  assert.throws(() => decide(observation(), [], ['nobody']), /unknown reviewer/);
});

test('auto-merge keeps a merge-ready PR in the wait', () => {
  assert.equal(isWaiting(decide(observation({ autoMerge: true }))), true);
  assert.equal(isWaiting(decide(observation())), false);
  assert.equal(isWaiting(decide(observation({ checks: [] }))), true);
});

test('the consequence gate governs every disposition', () => {
  const base = { thread: 't1', basis: 'why' };
  const ok = [
    [{ cls: 'inert', action: 'waive' }, {}],
    [{ cls: 'unconfirmed', action: 'rebut' }, {}],
    [{ cls: 'pre-accepted', action: 'advisory' }, {}],
    [
      { cls: 'verdict-changing', action: 'fix', repro: 'npm test', failingOutput: 'boom' },
      { repro: 'npm test', failingOutput: 'boom' },
    ],
    [
      { cls: 'verdict-changing', action: 'fix', trace: 'src/a.ts:3 entry\nsrc/b.ts:9 crash' },
      { trace: ['src/a.ts:3 entry', 'src/b.ts:9 crash'] },
    ],
    [{ cls: 'verdict-changing', action: 'fix', exempt: 'secret' }, { exempt: 'secret' }],
  ];
  for (const [input, evidence] of ok) {
    assert.deepEqual(validateDisposition({ ...base, ...input }), evidence, input.cls);
  }
  const refused = [
    [{ cls: 'nope', action: 'waive' }, /--class/],
    [{ cls: 'inert', action: 'nope' }, /--action/],
    [{ cls: 'inert', action: 'waive', basis: ' ' }, /--basis/],
    [{ cls: 'inert', action: 'fix' }, /earns no fix/],
    [{ cls: 'inert', action: 'waive', trace: 'a:1 b' }, /no proof flags/],
    [{ cls: 'verdict-changing', action: 'waive', exempt: 'secret' }, /never waived/],
    [{ cls: 'verdict-changing', action: 'fix' }, /exactly one/],
    [{ cls: 'verdict-changing', action: 'fix', repro: 'x', trace: 'a:1 b' }, /exactly one/],
    [{ cls: 'verdict-changing', action: 'fix', repro: 'x' }, /--failing-output/],
    [{ cls: 'verdict-changing', action: 'fix', trace: 'no citation' }, /path:line/],
    [{ cls: 'verdict-changing', action: 'fix', exempt: 'style' }, /--exempt/],
    [{ cls: 'inert', action: 'waive', thread: '' }, /--thread/],
  ];
  for (const [input, message] of refused) {
    assert.throws(() => validateDisposition({ ...base, ...input }), message, JSON.stringify(input));
  }
});

const rawPull = ({ head = HEAD, threads = [], config = null } = {}) => ({
  data: {
    repository: {
      config: config && { text: config },
      pullRequest: {
        number: 7,
        state: 'OPEN',
        isDraft: false,
        headRefOid: head,
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BLOCKED',
        reviewDecision: null,
        autoMergeRequest: null,
        baseRef: {
          rules: {
            nodes: [
              { type: 'PULL_REQUEST', parameters: {} },
              {
                type: 'REQUIRED_STATUS_CHECKS',
                parameters: { requiredStatusChecks: [{ context: 'lint' }] },
              },
            ],
          },
        },
        commits: {
          nodes: [
            {
              commit: {
                oid: head,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'lint',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                      },
                      { __typename: 'StatusContext', context: 'CodeRabbit', state: 'SUCCESS' },
                    ],
                  },
                },
              },
            },
          ],
        },
        reviews: {
          nodes: [
            {
              state: 'COMMENTED',
              author: { __typename: 'Bot', login: 'coderabbitai' },
              commit: { oid: head },
            },
          ],
        },
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: threads.map(([id, isResolved]) => ({
            id,
            isResolved,
            isOutdated: false,
            path: 'src/a.ts',
            line: 3,
            comments: {
              nodes: [
                {
                  body: 'Null input crashes the parser',
                  url: `https://github.com/o/r/pull/7#${id}`,
                  author: { __typename: 'Bot', login: 'coderabbitai' },
                },
              ],
            },
          })),
        },
      },
    },
  },
});

function fakeGh(answers) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`unexpected gh call ${args.join(' ')}`);
    if (answer instanceof Error) throw answer;
    return JSON.stringify(answer);
  };
  return { gh, calls };
}

test('status reads one GraphQL query and the local ledger', (t) => {
  const home = scratch(t);
  const config = '```json\n{ "checks": [], "reviewers": ["coderabbit"] }\n```';
  const { gh, calls } = fakeGh([rawPull({ threads: [['t1', false]], config })]);
  const report = status('o/r', 7, { gh, home });
  assert.equal(report.state, 'THREADS_OPEN');
  assert.equal(report.openThreads[0].source, 'coderabbit');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('number=7'));
  const errors = fakeGh([{ errors: [{ message: 'rate limited' }] }]);
  assert.throws(() => status('o/r', 7, { gh: errors.gh, home }), /rate limited/);
});

test('dispose records a ledger row, and resolve replies with it and resolves the thread', (t) => {
  const home = scratch(t);
  const at = () => new Date('2026-01-02T03:04:05Z');
  const first = fakeGh([rawPull({ threads: [['t1', false]] })]);
  const row = dispose(
    'o/r',
    7,
    { thread: 't1', cls: 'inert', action: 'waive', basis: 'the label is never read' },
    { gh: first.gh, home, now: at },
  );
  assert.equal(row.head, HEAD);
  assert.equal(row.source, 'coderabbit');
  const unknown = fakeGh([rawPull({ threads: [['t1', false]] })]);
  assert.throws(
    () => dispose('o/r', 7, { thread: 't9', cls: 'inert', action: 'waive', basis: 'x' }, unknown),
    /no review thread t9/,
  );

  const second = fakeGh([
    rawPull({ threads: [['t1', false]] }),
    { data: { addPullRequestReviewThreadReply: { comment: { url: 'u' } } } },
    { data: { resolveReviewThread: { thread: { isResolved: true } } } },
  ]);
  const result = resolve('o/r', 7, 't1', { gh: second.gh, home, now: at });
  assert.equal(result.body, `Waived on ${HEAD} as inert: the label is never read`);
  assert.ok(second.calls[1].some((arg) => arg.startsWith('query=mutation')));
  assert.ok(second.calls[1].includes(`body=${result.body}`));
  assert.ok(second.calls[2].includes('thread=t1'));
  const ledger = readLedger(ledgerPath('o/r', 7, home));
  assert.deepEqual(
    ledger.map((entry) => entry.kind),
    ['disposition', 'resolved'],
  );

  const missing = fakeGh([]);
  assert.throws(() => resolve('o/r', 7, 't2', { gh: missing.gh, home }), /no disposition/);
});

test('a fix is resolved only after a new head is pushed', (t) => {
  const home = scratch(t);
  const fix = {
    thread: 't1',
    cls: 'verdict-changing',
    action: 'fix',
    basis: 'null input reaches the parser',
    trace: 'src/a.ts:3 entry reads the body\nsrc/b.ts:9 parser dereferences null',
  };
  dispose('o/r', 7, fix, { gh: fakeGh([rawPull({ threads: [['t1', false]] })]).gh, home });
  const same = fakeGh([rawPull({ threads: [['t1', false]] })]);
  assert.throws(() => resolve('o/r', 7, 't1', { gh: same.gh, home }), /not pushed/);
  const pushed = fakeGh([
    rawPull({ head: OLD, threads: [['t1', false]] }),
    { data: {} },
    { data: {} },
  ]);
  assert.match(resolve('o/r', 7, 't1', { gh: pushed.gh, home }).body, /^Fixed in b{40}\./);
  const done = fakeGh([rawPull({ head: OLD, threads: [['t1', true]] })]);
  assert.throws(() => resolve('o/r', 7, 't1', { gh: done.gh, home }), /already resolved/);
});

test('watch prints each change, returns on a state that needs the operator, and times out', async (t) => {
  const home = scratch(t);
  const pending = rawPull();
  pending.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0] =
    {
      __typename: 'CheckRun',
      name: 'lint',
      status: 'IN_PROGRESS',
      conclusion: null,
    };
  const ready = rawPull();
  ready.data.repository.pullRequest.mergeStateStatus = 'CLEAN';
  const lines = [];
  let clock = 0;
  const { gh } = fakeGh([pending, pending, ready]);
  const code = await watch('o/r', 7, {
    gh,
    home,
    interval: 60,
    heartbeat: 60,
    print: (line) => lines.push(line),
    sleep: async (seconds) => {
      clock += seconds;
    },
    now: () => clock,
  });
  assert.equal(code, 0);
  assert.deepEqual(
    lines.map((line) => line.split(' ')[0]),
    ['CI_RUNNING', 'heartbeat', 'MERGE_READY'],
  );

  const stuck = [];
  clock = 0;
  const forever = { gh: () => JSON.stringify(pending) };
  const timedOut = await watch('o/r', 7, {
    ...forever,
    home,
    interval: 60,
    deadline: 120,
    print: (line) => stuck.push(line),
    sleep: async (seconds) => {
      clock += seconds;
    },
    now: () => clock,
  });
  assert.equal(timedOut, 2);
  assert.match(stuck.at(-1), /^TIMEOUT: PR o\/r#7 CI_RUNNING/);
});

test('the pr-watch command line refuses bad arguments with exit 2', async () => {
  for (const args of [
    [],
    ['status', '7'],
    ['status', 'x', '--repo', 'o/r'],
    ['nope', '7', '--repo', 'o/r'],
    ['watch', '7', '--repo', 'o/r', '--interval', 'soon'],
  ]) {
    const run = spawnSync(process.execPath, [scripts.prWatch, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, args.join(' '));
    assert.equal(run.stdout, '');
  }
  const printed = [];
  const { gh } = fakeGh([rawPull()]);
  const code = await main(['status', '7', '--repo', 'o/r', '--json'], {
    gh,
    home: tmpdir(),
    print: (line) => printed.push(line),
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(printed[0]).state, 'BLOCKED');
});

const pr = (number, files, changedFiles = files.length) => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  draft: number % 2 === 0,
  headSha: `sha${number}`,
  changedFiles,
  files,
});

test('the overlap decision', () => {
  const cases = [
    ['no open PRs is clear', [], ['a'], [], 0],
    ['a PR on other files is clear', [pr(1, ['b'])], ['a'], [], 0],
    ['a shared file overlaps', [pr(1, ['a', 'b'])], ['a', 'c'], [[1, ['a']]], 1],
    ['a draft overlaps too', [pr(2, ['a'])], ['a'], [[2, ['a']]], 1],
    ['a short file list overlaps every path', [pr(1, ['b'], 2)], ['a', 'c'], [[1, ['a', 'c']]], 1],
  ];
  for (const [name, prs, paths, overlaps, code] of cases) {
    const report = overlapReport(prs, paths);
    assert.deepEqual(
      report.overlaps.map((found) => [found.number, found.paths]),
      overlaps,
      name,
    );
    assert.equal(exitCode(report), code, name);
  }
});

const prNode = (number, paths, { changedFiles = paths.length, more = false } = {}) => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  isDraft: false,
  headRefOid: `sha${number}`,
  changedFiles,
  files: { pageInfo: { hasNextPage: more }, nodes: paths.map((path) => ({ path })) },
});
const prPage = (...nodes) => ({ data: { repository: { pullRequests: { nodes } } } });
const filePage = (...paths) => ({
  data: { repository: { pullRequest: { files: { nodes: paths.map((path) => ({ path })) } } } },
});

test('pr-overlap reads every page and a truncated file list in full', () => {
  const { gh, calls } = fakeGh([
    [prPage(prNode(1, ['x'])), prPage(prNode(7, ['y'], { changedFiles: 3, more: true }))],
    [filePage('y', 'z'), filePage('a')],
  ]);
  const report = prOverlap(['--repo', 'o/r', 'a', 'q'], { gh });
  assert.deepEqual(
    report.overlaps.map((found) => [found.number, found.paths, found.incomplete]),
    [[7, ['a'], false]],
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('number=7'));
  const short = fakeGh([
    [prPage(prNode(7, ['y'], { changedFiles: 4, more: true }))],
    [filePage('y', 'z')],
  ]);
  assert.equal(exitCode(prOverlap(['--repo', 'o/r', 'a'], { gh: short.gh })), 1);
  const stdin = fakeGh([[prPage(prNode(1, ['b']))]]);
  const fromStdin = prOverlap(['--repo', 'o/r'], { gh: stdin.gh, stdin: () => '["b"]' });
  assert.deepEqual(
    fromStdin.overlaps.map((found) => found.number),
    [1],
  );
  for (const failure of [[{ errors: [{ message: 'rate limited' }] }], new Error('gh failed')]) {
    assert.throws(() => prOverlap(['--repo', 'o/r', 'a'], { gh: fakeGh([failure]).gh }));
  }
  for (const args of [['a'], ['--repo', 'nope', 'a']]) {
    const run = spawnSync(process.execPath, [scripts.prOverlap, ...args], {
      encoding: 'utf8',
      input: '[]',
    });
    assert.equal(run.status, 2, args.join(' '));
  }
});

const options = (overrides = {}) => ({
  repo: 'acme/My-Tool',
  stack: 'ts',
  tracker: 'github',
  linearTeam: undefined,
  reviewBot: 'none',
  ...overrides,
});

test('bootstrap renders a complete tree for every stack', () => {
  const expected = {
    ts: ['package.json', 'tsconfig.json', 'src/index.ts', '.github/workflows/ci.yml'],
    py: ['pyproject.toml', 'ruff.toml', 'main.py', '.github/workflows/ci.yml'],
    swift: ['Package.swift', 'Sources/MyTool/MyTool.swift', 'Tests/MyToolTests/MyToolTests.swift'],
    go: ['go.mod', 'main.go', '.golangci.yml', '.github/workflows/ci.yml'],
  };
  for (const stack of Object.keys(stacks)) {
    const files = render(options({ stack }));
    for (const path of [
      'AGENTS.md',
      'CLAUDE.md',
      'CODING_STANDARDS.md',
      'REVIEW.md',
      '.agents/run-tickets.md',
      '.agents/land-the-pr.md',
      ...expected[stack],
    ]) {
      assert.ok(files.has(path), `${stack} ${path}`);
    }
    for (const [path, text] of files) {
      assert.doesNotMatch(`${path}\n${text}`, /\{\{/, `${stack} ${path}`);
    }
    assert.equal(files.get('CLAUDE.md'), files.get('AGENTS.md'));
    assert.deepEqual(parseConfig(files.get('.agents/land-the-pr.md')), {
      checks: stacks[stack].checks,
      reviewers: [],
    });
    const workflow = files.get('.github/workflows/ci.yml');
    for (const check of stacks[stack].checks)
      assert.match(workflow, new RegExp(`\\n  ${check}:\\n`));
  }
  assert.match(
    render(options({ stack: 'go' })).get('go.mod'),
    /^module github\.com\/acme\/My-Tool/,
  );
  assert.match(render(options()).get('package.json'), /"name": "my-tool"/);
});

test('bootstrap wires the tracker and the review bot', () => {
  const linear = render(options({ tracker: 'linear', linearTeam: 'ENG' }));
  assert.match(linear.get('AGENTS.md'), /Linear team `ENG`.*`Linear: ENG-<n>`/);
  assert.match(render(options()).get('AGENTS.md'), /GitHub Issues.*`Refs #<n>`/);
  const bots = {
    coderabbit: '.coderabbit.yaml',
    greptile: 'greptile.json',
    copilot: '.github/copilot-instructions.md',
    bugbot: '.cursor/BUGBOT.md',
  };
  for (const [bot, path] of Object.entries(bots)) {
    const files = render(options({ reviewBot: bot }));
    assert.ok(files.has(path), bot);
    const config = parseConfig(files.get('.agents/land-the-pr.md'));
    assert.deepEqual(config.reviewers, [bot]);
    assert.equal(
      decide(observation({ config: { ...config, checks: [] } })).state,
      'REVIEW_RUNNING',
    );
  }
  assert.equal(render(options()).has('.coderabbit.yaml'), false);
});

test('bootstrap validates its arguments', () => {
  const valid = validate({ stack: 'go' }, ['acme/x']);
  assert.deepEqual(valid, {
    repo: 'acme/x',
    stack: 'go',
    tracker: 'github',
    linearTeam: undefined,
    reviewBot: 'none',
    visibility: 'private',
  });
  const refused = [
    [{ stack: 'go' }, [], /usage/],
    [{ stack: 'go' }, ['nope'], /usage/],
    [{ stack: 'rust' }, ['a/b'], /unsupported stack/],
    [{ stack: 'go', tracker: 'jira' }, ['a/b'], /unsupported tracker/],
    [{ stack: 'go', tracker: 'linear' }, ['a/b'], /--linear-team/],
    [{ stack: 'go', 'linear-team': 'ENG' }, ['a/b'], /--tracker linear/],
    [{ stack: 'go', 'review-bot': 'gpt' }, ['a/b'], /unsupported review bot/],
    [{ stack: 'go', visibility: 'internal' }, ['a/b'], /unsupported visibility/],
  ];
  for (const [values, positionals, message] of refused) {
    assert.throws(() => validate(values, positionals), message);
  }
  assert.equal(moduleName('my-cool_tool.swift'), 'MyCoolToolSwift');
  assert.equal(moduleName('3d-kit'), 'M3dKit');
});

test('the ruleset requires the stack checks and resolved conversations', () => {
  const body = rulesetBody('py');
  const rule = (type) => body.rules.find((candidate) => candidate.type === type);
  assert.equal(rule('pull_request').parameters.required_review_thread_resolution, true);
  assert.deepEqual(
    rule('required_status_checks').parameters.required_status_checks.map((c) => c.context),
    ['format', 'lint'],
  );
  assert.ok(rule('deletion') && rule('non_fast_forward'));
});

test('bootstrap refuses a repository with commits and creates a missing one', () => {
  const full = fakeGh([{ isEmpty: false }]);
  assert.throws(() => ensureRepo('a/b', { visibility: 'private' }, full.gh), /has commits/);
  const empty = fakeGh([{ isEmpty: true }]);
  assert.equal(ensureRepo('a/b', { visibility: 'private' }, empty.gh), 'unchanged');
  const calls = [];
  const missing = (args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error('gh repo: Could not resolve to a Repository');
    return '';
  };
  assert.equal(ensureRepo('a/b', { visibility: 'public', description: 'd' }, missing), 'created');
  assert.deepEqual(calls[1], ['repo', 'create', 'a/b', '--public', '--description', 'd']);
});

test('a bootstrap dry run writes the tree and calls no GitHub API', (t) => {
  const dir = scratch(t);
  const printed = [];
  const gh = () => {
    throw new Error('no GitHub call in a dry run');
  };
  const code = bootstrap(
    ['acme/demo', '--stack', 'py', '--review-bot', 'coderabbit', '--dry-run', dir],
    { gh, print: (line) => printed.push(line) },
  );
  assert.equal(code, 0);
  assert.match(printed[0], /^dry-run: wrote \d+ files/);
  assert.ok(existsSync(join(dir, '.coderabbit.yaml')));
  assert.equal(
    readFileSync(join(dir, 'CLAUDE.md'), 'utf8'),
    readFileSync(join(dir, 'AGENTS.md'), 'utf8'),
  );
  const bad = spawnSync(process.execPath, [scripts.bootstrap, 'acme/demo', '--stack', 'rust'], {
    encoding: 'utf8',
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^bootstrap: args: unsupported stack: rust/);
});

function headWatch(t, observed, args) {
  const dir = scratch(t);
  const fake = join(dir, 'gh');
  writeFileSync(join(dir, 'observed'), observed);
  writeFileSync(fake, `#!/bin/sh\ncat "${join(dir, 'observed')}"\n`);
  chmodSync(fake, 0o755);
  return spawnSync(
    'sh',
    [scripts.headWatch, '--repo', 'o/r', '--sha', HEAD, '--interval', '1', ...args],
    { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
  );
}

test('gh-head-watch exits when every expected context is terminal', (t) => {
  const run = headWatch(t, 'ci / lint\tsuccess\nbuild\tfailure\n', [
    '--contexts',
    'ci / lint,build',
    '--grace',
    '0',
    '--exit-on-terminal',
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    run.stdout,
    'ci / lint=success\nbuild=failure\nall-terminal: ci / lint=success build=failure\n',
  );
});

test('gh-head-watch treats an absent context as pending until its deadline', (t) => {
  const run = headWatch(t, 'lint\tsuccess\n', [
    '--contexts',
    'lint,deploy',
    '--grace',
    '0',
    '--deadline',
    '2',
    '--exit-on-terminal',
  ]);
  assert.equal(run.status, 2);
  assert.deepEqual(run.stdout.trim().split('\n'), [
    'lint=success',
    'deploy=absent',
    'TIMEOUT: o/r@' + HEAD + ' lint=success deploy=absent',
  ]);
  const usage = spawnSync('sh', [scripts.headWatch, '--repo', 'o/r'], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
});
