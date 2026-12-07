#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const reviewSources = [
  { name: 'coderabbit', logins: ['coderabbitai'], check: /coderabbit/i },
  { name: 'greptile', logins: ['greptile-apps'], check: /greptile/i },
  { name: 'copilot', logins: ['copilot-pull-request-reviewer', 'copilot'], check: null },
  { name: 'bugbot', logins: ['cursor', 'cursor-bugbot'], check: /bugbot/i },
];

export const classes = ['verdict-changing', 'fails-loudly', 'inert', 'unconfirmed', 'pre-accepted'];
export const actions = ['fix', 'rebut', 'waive', 'advisory'];
const exemptions = ['security', 'secret', 'data-loss'];

export const states = {
  MERGED: 'merged: run the post-merge proof and close out',
  CLOSED: 'closed without a merge',
  DRAFT: 'draft: mark it ready once this head is the one to review',
  CONFLICT: 'conflicts with the base: merge the base branch and name the conflict',
  CI_FAILED: 'a required check failed: trace it to the diff, or rerun it once if untraced',
  CI_RUNNING: 'a required check is pending or not posted yet',
  REVIEW_RUNNING: 'an expected reviewer has not finished this head',
  THREADS_OPEN: 'open review threads: dispose each one, then fix, rebut or waive',
  CHANGES_REQUESTED: 'a reviewer requested changes',
  BLOCKED: 'GitHub blocks the merge for another reason',
  MERGE_READY: 'every required check passed and no thread is open',
};

const waitingStates = new Set(['CI_RUNNING', 'REVIEW_RUNNING']);
const passing = new Set(['success', 'neutral', 'skipped']);
const configPath = '.agents/land-the-pr.md';
const usage = `usage:
  pr-watch.mjs status <n> --repo <owner/name> [--expect <source,...>] [--json]
  pr-watch.mjs watch <n> --repo <owner/name> [--expect <source,...>] [--interval 60]
                     [--heartbeat 900] [--deadline <seconds>]
  pr-watch.mjs dispose <n> --repo <owner/name> --thread <id> --class <class>
                       --action fix|rebut|waive|advisory --basis <text> [<proof>]
  pr-watch.mjs resolve <n> --repo <owner/name> --thread <id>`;

const pullQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    config: object(expression: "HEAD:${configPath}") { ... on Blob { text } }
    pullRequest(number: $number) {
      number state isDraft headRefOid baseRefName mergeable mergeStateStatus reviewDecision
      autoMergeRequest { enabledAt }
      baseRef { rules(first: 100) { nodes { type parameters {
        ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) {
        pageInfo { hasNextPage }
        nodes { __typename
          ... on CheckRun { name status conclusion }
          ... on StatusContext { context state } } } } } } }
      reviews(last: 100) { nodes { state author { __typename login } commit { oid } } }
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes {
        id isResolved isOutdated path line
        comments(first: 1) { nodes { body url author { __typename login } } } } } } } }`;

const replyMutation = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) {
    comment { url } } }`;

const resolveMutation = `mutation($thread: ID!) {
  resolveReviewThread(input: { threadId: $thread }) { thread { isResolved } } }`;

export function sourceOf(author) {
  if (!author) return 'unknown';
  const login = author.login.replace(/\[bot\]$/, '').toLowerCase();
  const known = reviewSources.find((source) => source.logins.includes(login));
  if (known) return known.name;
  return author.__typename === 'Bot' ? `bot:${login}` : 'human';
}

export function parseConfig(text) {
  if (text == null) return { reviewers: [], checks: [] };
  const block = /```json\s*\n([\s\S]*?)\n```/.exec(text);
  if (!block) return { reviewers: [], checks: [] };
  let parsed;
  try {
    parsed = JSON.parse(block[1]);
  } catch (error) {
    throw new Error(`${configPath}: invalid json block: ${error.message}`, { cause: error });
  }
  const list = (key) => {
    const value = parsed[key] ?? [];
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item)) {
      throw new Error(`${configPath}: "${key}" must be a list of names`);
    }
    return value;
  };
  return { reviewers: list('reviewers'), checks: list('checks') };
}

function checkState(node) {
  if (node.__typename === 'CheckRun') {
    return node.status === 'COMPLETED' ? String(node.conclusion).toLowerCase() : 'pending';
  }
  const state = String(node.state).toLowerCase();
  return state === 'expected' ? 'pending' : state;
}

export function normalize(repository) {
  const pull = repository.pullRequest;
  if (!pull) throw new Error('GitHub returned no pull request');
  const commit = pull.commits.nodes[0]?.commit;
  if (commit?.oid !== pull.headRefOid) throw new Error('GitHub returned checks for another head');
  const contexts = commit.statusCheckRollup?.contexts;
  if (contexts?.pageInfo.hasNextPage) throw new Error('more than 100 checks on the head');
  if (pull.reviewThreads.pageInfo.hasNextPage) throw new Error('more than 100 review threads');
  const checks = new Map();
  for (const node of contexts?.nodes ?? []) {
    const name = node.__typename === 'CheckRun' ? node.name : node.context;
    const state = checkState(node);
    if (checks.get(name) !== 'pending') checks.set(name, state);
  }
  const required = (pull.baseRef?.rules.nodes ?? [])
    .filter((rule) => rule.type === 'REQUIRED_STATUS_CHECKS')
    .flatMap((rule) => rule.parameters.requiredStatusChecks.map((check) => check.context));
  return {
    number: pull.number,
    state: pull.state.toLowerCase(),
    draft: pull.isDraft,
    head: pull.headRefOid,
    base: pull.baseRefName,
    mergeable: pull.mergeable,
    mergeState: pull.mergeStateStatus,
    reviewDecision: pull.reviewDecision,
    autoMerge: Boolean(pull.autoMergeRequest),
    config: parseConfig(repository.config?.text),
    required,
    checks: [...checks].map(([name, state]) => ({ name, state })),
    reviews: pull.reviews.nodes.map((review) => ({
      source: sourceOf(review.author),
      login: review.author?.login ?? null,
      state: review.state,
      commit: review.commit?.oid ?? null,
    })),
    threads: pull.reviewThreads.nodes.map((thread) => {
      const first = thread.comments.nodes[0];
      return {
        id: thread.id,
        resolved: thread.isResolved,
        outdated: thread.isOutdated,
        path: thread.path,
        line: thread.line,
        source: sourceOf(first?.author),
        login: first?.author?.login ?? null,
        body: first?.body ?? '',
        url: first?.url ?? null,
      };
    }),
  };
}

export const latestDisposition = (ledger, thread) =>
  ledger.findLast((row) => row.kind === 'disposition' && row.thread === thread) ?? null;

const sourceByName = (name) => reviewSources.find((source) => source.name === name);
const isReviewCheck = (name) => reviewSources.some((source) => source.check?.test(name));

export function decide(observation, ledger = [], expect = []) {
  const { config } = observation;
  const heads = new Set(
    observation.reviews.filter((review) => review.source !== 'human').map((r) => r.commit),
  );
  heads.delete(null);
  const openThreads = observation.threads
    .filter((thread) => !thread.resolved)
    .map((thread) => ({ ...thread, disposition: latestDisposition(ledger, thread.id) }));
  const report = (state, detail = '') => ({
    state,
    detail,
    head: observation.head,
    heads: heads.size,
    autoMerge: observation.autoMerge,
    openThreads,
  });
  if (observation.state === 'merged') return report('MERGED');
  if (observation.state === 'closed') return report('CLOSED');
  if (observation.draft) return report('DRAFT');
  if (observation.mergeable === 'CONFLICTING') return report('CONFLICT');

  const named = [...new Set([...observation.required, ...config.checks])];
  const checkStates = new Map(observation.checks.map((check) => [check.name, check.state]));
  const gating = named.length
    ? named.map((name) => [name, checkStates.get(name) ?? 'absent'])
    : observation.checks
        .filter((check) => !isReviewCheck(check.name))
        .map((c) => [c.name, c.state]);
  const failed = gating.filter(([, state]) => !['pending', 'absent'].includes(state));
  const broken = failed.filter(([, state]) => !passing.has(state));
  if (broken.length) return report('CI_FAILED', broken.map(([n, s]) => `${n}=${s}`).join(' '));
  const waiting = gating.filter(([, state]) => ['pending', 'absent'].includes(state));
  if (waiting.length) return report('CI_RUNNING', waiting.map(([n, s]) => `${n}=${s}`).join(' '));
  if (observation.mergeState === 'UNKNOWN') return report('CI_RUNNING', 'mergeability=pending');

  const reviewers = [...new Set([...config.reviewers, ...expect])];
  for (const name of reviewers) {
    if (!sourceByName(name)) throw new Error(`unknown reviewer ${name}`);
  }
  const running = reviewers.filter((name) => {
    const { check } = sourceByName(name);
    const own = observation.checks.filter((c) => check?.test(c.name)).map((c) => c.state);
    const reviewed = observation.reviews.some(
      (review) => review.source === name && review.commit === observation.head,
    );
    if (own.includes('pending')) return true;
    return !own.length && !reviewed;
  });
  if (running.length) return report('REVIEW_RUNNING', running.join(' '));

  if (openThreads.length) {
    const unclassed = openThreads.filter((thread) => !thread.disposition).length;
    return report('THREADS_OPEN', `open=${openThreads.length} unclassed=${unclassed}`);
  }
  if (observation.reviewDecision === 'CHANGES_REQUESTED') return report('CHANGES_REQUESTED');
  if (['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(observation.mergeState)) {
    return report('MERGE_READY', observation.autoMerge ? 'auto-merge=on' : 'auto-merge=off');
  }
  return report('BLOCKED', `mergeState=${observation.mergeState}`);
}

export const isWaiting = (report) =>
  waitingStates.has(report.state) || (report.state === 'MERGE_READY' && report.autoMerge);

export function ledgerPath(repo, number, home = process.env.LAND_THE_PR_HOME) {
  const root = home ?? join(homedir(), '.local', 'state', 'land-the-pr');
  return join(root, repo.replace('/', '__'), `${number}.jsonl`);
}

export function readLedger(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function appendLedger(path, row) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`);
}

export function validateDisposition(input) {
  const { thread, cls, action, basis, repro, failingOutput, trace, exempt } = input;
  if (!thread) throw new Error('--thread is required');
  if (!classes.includes(cls)) throw new Error(`--class must be one of ${classes.join(', ')}`);
  if (!actions.includes(action)) throw new Error(`--action must be one of ${actions.join(', ')}`);
  if (!basis?.trim()) throw new Error('--basis is required');
  const proofs = [
    repro !== undefined || failingOutput !== undefined ? 'repro' : null,
    trace !== undefined ? 'trace' : null,
    exempt !== undefined ? 'exempt' : null,
  ].filter(Boolean);
  if (cls !== 'verdict-changing') {
    if (proofs.length) throw new Error(`a ${cls} disposition takes no proof flags`);
    if (action === 'fix') throw new Error(`a ${cls} finding earns no fix; rebut, waive or advise`);
    return {};
  }
  if (action !== 'fix') throw new Error('a verdict-changing finding is fixed, never waived');
  if (proofs.length !== 1) {
    throw new Error(
      'verdict-changing needs exactly one of --repro/--failing-output, --trace, --exempt',
    );
  }
  if (proofs[0] === 'repro') {
    if (!repro?.trim() || !failingOutput?.trim()) {
      throw new Error('--repro needs --failing-output, and both need text');
    }
    return { repro, failingOutput };
  }
  if (proofs[0] === 'trace') {
    const lines = trace.split('\n').filter((line) => line.trim());
    if (!lines.length || !lines.every((line) => /\S+:\d+\s+\S/.test(line))) {
      throw new Error('--trace needs one step per line, each with path:line and a description');
    }
    return { trace: lines };
  }
  if (!exemptions.includes(exempt)) throw new Error(`--exempt must be ${exemptions.join(', ')}`);
  return { exempt };
}

export function replyBody(row, head) {
  const lines = {
    fix: `Fixed in ${head}. ${row.basis}`,
    rebut: `Rebutted (${row.class}): ${row.basis}`,
    waive: `Waived on ${head} as ${row.class}: ${row.basis}`,
    advisory: `Advisory, not acted on (${row.class}): ${row.basis}`,
  };
  return lines[row.action];
}

const runGh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 });

function graphql(gh, query, fields) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [key, value] of Object.entries(fields)) {
    args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
  }
  const response = JSON.parse(gh(args));
  if (response.errors?.length) {
    throw new Error(response.errors.map((error) => error.message).join('; '));
  }
  return response.data;
}

export function observePull(repo, number, gh = runGh) {
  const [owner, name] = repo.split('/');
  return normalize(graphql(gh, pullQuery, { owner, name, number }).repository);
}

export function status(repo, number, { gh = runGh, expect = [], home } = {}) {
  const ledger = readLedger(ledgerPath(repo, number, home));
  return decide(observePull(repo, number, gh), ledger, expect);
}

export function dispose(repo, number, input, { gh = runGh, home, now = () => new Date() } = {}) {
  const evidence = validateDisposition(input);
  const observation = observePull(repo, number, gh);
  const thread = observation.threads.find((candidate) => candidate.id === input.thread);
  if (!thread) throw new Error(`no review thread ${input.thread} on PR ${number}`);
  const row = {
    kind: 'disposition',
    id: randomUUID(),
    at: now().toISOString(),
    repo,
    pr: number,
    head: observation.head,
    thread: thread.id,
    source: thread.source,
    url: thread.url,
    class: input.cls,
    action: input.action,
    basis: input.basis.trim(),
    ...(Object.keys(evidence).length ? { evidence } : {}),
  };
  appendLedger(ledgerPath(repo, number, home), row);
  return row;
}

export function resolve(repo, number, thread, { gh = runGh, home, now = () => new Date() } = {}) {
  const path = ledgerPath(repo, number, home);
  const row = latestDisposition(readLedger(path), thread);
  if (!row) throw new Error(`thread ${thread} has no disposition; run dispose first`);
  const observation = observePull(repo, number, gh);
  const open = observation.threads.find((candidate) => candidate.id === thread);
  if (!open) throw new Error(`no review thread ${thread} on PR ${number}`);
  if (open.resolved) throw new Error(`thread ${thread} is already resolved`);
  if (row.action === 'fix' && row.head === observation.head) {
    throw new Error(`the fix for ${thread} is not pushed: the head is still ${row.head}`);
  }
  const body = replyBody(row, observation.head);
  graphql(gh, replyMutation, { thread, body });
  graphql(gh, resolveMutation, { thread });
  const resolved = { kind: 'resolved', at: now().toISOString(), thread, head: observation.head };
  appendLedger(path, { ...resolved, disposition: row.id, body });
  return { thread, head: observation.head, body };
}

export function formatReport(report) {
  const head = report.head.slice(0, 7);
  const lines = [`${report.state} heads=${report.heads} head=${head} ${report.detail}`.trim()];
  lines.push(`  ${states[report.state]}`);
  for (const thread of report.openThreads) {
    const where = thread.path ? `${thread.path}:${thread.line ?? '-'}` : '-';
    const disposition = thread.disposition
      ? `${thread.disposition.class}/${thread.disposition.action}`
      : 'unclassed';
    const title = thread.body.split('\n').find((line) => line.trim()) ?? '';
    lines.push(`  ${thread.id} ${thread.source} ${where} ${disposition} ${title.slice(0, 80)}`);
  }
  return lines.join('\n');
}

export async function watch(repo, number, options = {}) {
  const {
    interval = 60,
    heartbeat = 900,
    deadline,
    print = console.log,
    sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000)),
    now = () => Date.now() / 1000,
  } = options;
  const start = now();
  let nextBeat = start + heartbeat;
  let last;
  let failures = 0;
  for (;;) {
    if (deadline !== undefined && now() - start >= deadline) {
      print(`TIMEOUT: PR ${repo}#${number} ${last ?? 'never read'}`);
      return 2;
    }
    let report;
    try {
      report = status(repo, number, options);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures === 3) print(`poll-error: ${failures} consecutive: ${error.message}`);
    }
    if (report) {
      const line = `${report.state} heads=${report.heads} head=${report.head.slice(0, 7)} ${report.detail}`;
      if (line !== last) print(line.trim());
      last = line;
      if (!isWaiting(report)) return 0;
    }
    if (now() >= nextBeat) {
      print(`heartbeat ${new Date(now() * 1000).toISOString()} ${last ?? 'no read yet'}`);
      nextBeat += heartbeat;
    }
    await sleep(interval);
  }
}

const text = { type: 'string' };

export function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: text,
      expect: text,
      interval: text,
      heartbeat: text,
      deadline: text,
      thread: text,
      class: text,
      action: text,
      basis: text,
      repro: text,
      'failing-output': text,
      trace: text,
      exempt: text,
      json: { type: 'boolean' },
    },
  });
  const [command, pr] = positionals;
  if (!['status', 'watch', 'dispose', 'resolve'].includes(command) || positionals.length !== 2) {
    throw new Error(usage);
  }
  if (!/^[1-9]\d*$/.test(pr)) throw new Error(`PR number must be a positive integer\n${usage}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo ?? '')) throw new Error(`--repo owner/name\n${usage}`);
  const seconds = (key, fallback) => {
    if (values[key] === undefined) return fallback;
    if (!/^\d+$/.test(values[key])) throw new Error(`--${key} takes whole seconds`);
    return Number(values[key]);
  };
  return {
    command,
    number: Number(pr),
    repo: values.repo,
    json: Boolean(values.json),
    expect: values.expect ? values.expect.split(',').filter(Boolean) : [],
    interval: seconds('interval', 60),
    heartbeat: seconds('heartbeat', 900),
    deadline: seconds('deadline', undefined),
    disposition: {
      thread: values.thread,
      cls: values.class,
      action: values.action,
      basis: values.basis,
      repro: values.repro,
      failingOutput: values['failing-output'],
      trace: values.trace,
      exempt: values.exempt,
    },
  };
}

export async function main(argv, options = {}) {
  const print = options.print ?? console.log;
  const cli = parseCli(argv);
  const shared = { ...options, expect: cli.expect };
  if (cli.command === 'status') {
    const report = status(cli.repo, cli.number, shared);
    print(cli.json ? JSON.stringify(report, null, 2) : formatReport(report));
    return 0;
  }
  if (cli.command === 'watch') {
    const { interval, heartbeat, deadline } = cli;
    return watch(cli.repo, cli.number, { ...shared, interval, heartbeat, deadline });
  }
  if (cli.command === 'dispose') {
    const row = dispose(cli.repo, cli.number, cli.disposition, options);
    print(`recorded ${row.class}/${row.action} for ${row.thread} on ${row.head}`);
    return 0;
  }
  const { thread, head } = resolve(cli.repo, cli.number, cli.disposition.thread, options);
  print(`replied to and resolved ${thread} on ${head}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = 2;
    },
  );
}
