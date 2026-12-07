#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const templates = fileURLToPath(new URL('../templates', import.meta.url));

export const stacks = {
  ts: {
    checks: ['format', 'lint', 'test'],
    setup: 'Node and pnpm at the versions in `.nvmrc` and `packageManager`. Run `pnpm install`.',
    gate: 'pnpm install --frozen-lockfile && pnpm format:check && pnpm lint && pnpm test',
    remedies:
      'A failed `format` check is fixed with `pnpm format`. Trace a failed `lint` or `test` check to the diff before any rerun.',
  },
  py: {
    checks: ['format', 'lint'],
    setup: 'Python 3.12 or later and `pipx`.',
    gate: 'pipx run --spec ruff==0.16.9 ruff format --check . && pipx run --spec ruff==0.16.9 ruff check .',
    remedies:
      'A failed `format` check is fixed with `ruff format .` at the pinned version. Trace a failed `lint` check to the diff before any rerun.',
  },
  swift: {
    checks: ['format', 'lint'],
    setup: 'A Swift 6 toolchain, SwiftFormat 0.63.0 and SwiftLint 0.65.1.',
    gate: 'swiftformat --lint . && swiftlint lint --strict && swift test',
    remedies:
      'A failed `format` check is fixed with `swiftformat .` at the pinned version. Trace a failed `lint` check to the diff before any rerun.',
  },
  go: {
    checks: ['format', 'lint', 'test'],
    setup: 'The Go version in `go.mod` and golangci-lint v2.14.0.',
    gate: 'test -z "$(gofmt -l .)" && golangci-lint run && go test ./...',
    remedies:
      'A failed `format` check is fixed with `gofmt -w .`. Trace a failed `lint` or `test` check to the diff before any rerun.',
  },
};

export const reviewBots = {
  none: { rule: 'A person reviews each head.', install: null },
  coderabbit: {
    rule: 'CodeRabbit reviews each head.',
    install: 'install the CodeRabbit app: https://github.com/apps/coderabbitai',
  },
  greptile: {
    rule: 'Greptile reviews each head.',
    install: 'install Greptile and enable this repository: https://app.greptile.com',
  },
  copilot: {
    rule: 'Copilot code review reviews each head.',
    install:
      'turn on automatic Copilot code review for this repository: Settings > Rules > Rulesets',
  },
  bugbot: {
    rule: 'Cursor Bugbot reviews each head.',
    install: 'enable Bugbot for this repository: https://cursor.com/dashboard?tab=bugbot',
  },
};

const trackers = {
  github: {
    rule: () =>
      'Work is tracked in GitHub Issues. A branch name includes the issue number, and a PR body includes `Refs #<n>`. An issue closes after its live proof, not at merge.',
    states: () =>
      'Keep the issue open after merge until its live proof passes. Then close it with a comment that links the PR, the merge SHA and the proof.',
  },
  linear: {
    rule: (team) =>
      `Work belongs to Linear team \`${team}\`. A branch name includes its issue ID, and a PR body includes \`Linear: ${team}-<n>\`.`,
    states: () =>
      'Merged but not yet proved: In Review. Proved: Done. Read the state back after each move.',
  },
};

const ruleset = {
  name: 'Protect main',
  target: 'branch',
  enforcement: 'active',
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
};

export function rulesetBody(stack) {
  return {
    ...ruleset,
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
        },
      },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          do_not_enforce_on_create: true,
          required_status_checks: stacks[stack].checks.map((context) => ({
            context,
            integration_id: 15368,
          })),
        },
      },
    ],
  };
}

const walk = (root) =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ parentPath, name }) => join(parentPath, name))
        .map((path) => [relative(root, path), fs.readFileSync(path, 'utf8')])
    : [];

export const moduleName = (name) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')
    .replace(/^(\d)/, 'M$1');

const jsonList = (list) => `[${list.map((item) => JSON.stringify(item)).join(', ')}]`;

export function render({ repo, stack, tracker, linearTeam, reviewBot }) {
  const name = repo.split('/')[1];
  const reviewers = reviewBot === 'none' ? [] : [reviewBot];
  const values = {
    REPO: repo,
    NAME: name.toLowerCase(),
    MODULE: moduleName(name),
    CHECKS_JSON: jsonList(stacks[stack].checks),
    REVIEWERS_JSON: jsonList(reviewers),
    CHECK_REMEDIES: stacks[stack].remedies,
    SETUP: stacks[stack].setup,
    GATE: stacks[stack].gate,
    TRACKER_RULE: trackers[tracker].rule(linearTeam),
    TICKET_STATES: trackers[tracker].states(),
    REVIEW_RULE: reviewBots[reviewBot].rule,
  };
  const fill = (text) =>
    text.replaceAll(/\{\{(\w+)\}\}/g, (match, key) => {
      if (!Object.hasOwn(values, key)) throw new Error(`template names unknown value ${match}`);
      return values[key];
    });
  const files = new Map();
  for (const dir of ['common', stack, join('review-bot', reviewBot)]) {
    for (const [path, text] of walk(join(templates, dir))) files.set(fill(path), fill(text));
  }
  files.set('CLAUDE.md', files.get('AGENTS.md'));
  return files;
}

export function validate(values, positionals) {
  const [repo] = positionals;
  if (positionals.length !== 1 || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) {
    throw new Error(
      'usage: bootstrap.mjs <owner/name> --stack ts|py|swift|go [--tracker github|linear] ' +
        '[--linear-team KEY] [--review-bot coderabbit|greptile|copilot|bugbot|none] ' +
        '[--visibility private|public] [--description <text>] [--dry-run <dir>] [--json]',
    );
  }
  const stack = values.stack;
  if (!Object.hasOwn(stacks, stack ?? '')) throw new Error(`unsupported stack: ${stack}`);
  const tracker = values.tracker ?? 'github';
  if (!Object.hasOwn(trackers, tracker)) throw new Error(`unsupported tracker: ${tracker}`);
  const linearTeam = values['linear-team'];
  if (tracker === 'linear' && !/^[A-Z][A-Z0-9]*$/.test(linearTeam ?? '')) {
    throw new Error('--tracker linear needs --linear-team with a team key such as ENG');
  }
  if (tracker !== 'linear' && linearTeam) throw new Error('--linear-team needs --tracker linear');
  const reviewBot = values['review-bot'] ?? 'none';
  if (!Object.hasOwn(reviewBots, reviewBot))
    throw new Error(`unsupported review bot: ${reviewBot}`);
  const visibility = values.visibility ?? 'private';
  if (!['private', 'public'].includes(visibility)) {
    throw new Error(`unsupported visibility: ${visibility}`);
  }
  return { repo, stack, tracker, linearTeam, reviewBot, visibility };
}

const run = (program, args, options = {}) => {
  try {
    return execFileSync(program, args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim();
  } catch (error) {
    throw new Error(`${program} ${args[0]}: ${error.stderr || error.message}`, { cause: error });
  }
};

const runGh = (args, body) =>
  run('gh', args, body === undefined ? {} : { input: JSON.stringify(body) });

export function writeTree(dir, files) {
  for (const [path, text] of files) {
    fs.mkdirSync(dirname(join(dir, path)), { recursive: true });
    fs.writeFileSync(join(dir, path), text);
  }
}

function commitTree(dir, options, files) {
  for (const tool of ['git', ...(options.stack === 'ts' ? ['pnpm'] : [])]) {
    try {
      run(tool, ['--version']);
    } catch {
      throw new Error(`${tool} is required on PATH`);
    }
  }
  run('git', ['init', '--quiet', '--initial-branch', 'main'], { cwd: dir });
  writeTree(dir, files);
  if (options.stack === 'ts') run('pnpm', ['install', '--lockfile-only'], { cwd: dir });
  run('git', ['add', '--all'], { cwd: dir });
  run('git', ['commit', '--quiet', '--message', 'Bootstrap repository'], { cwd: dir });
}

export function ensureRepo(repo, { visibility, description }, gh = runGh) {
  let view;
  try {
    view = JSON.parse(gh(['repo', 'view', repo, '--json', 'isEmpty']));
  } catch (error) {
    if (!error.message.includes('Could not resolve to a Repository')) throw error;
  }
  if (view && !view.isEmpty) {
    throw new Error(`${repo} has commits; bootstrap only sets up new or empty repositories`);
  }
  if (view) return 'unchanged';
  gh(['repo', 'create', repo, `--${visibility}`, '--description', description ?? '']);
  return 'created';
}

function pushTree(repo, dir, gh) {
  const { url } = JSON.parse(gh(['repo', 'view', repo, '--json', 'url']));
  run('git', ['push', '--quiet', `${url}.git`, 'HEAD:refs/heads/main'], { cwd: dir });
  return `created ${run('git', ['ls-files'], { cwd: dir }).split('\n').length}`;
}

export function ensureSettings(repo, gh = runGh) {
  const body = { delete_branch_on_merge: true, allow_auto_merge: true, allow_squash_merge: true };
  gh(['api', '--method', 'PATCH', `repos/${repo}`, '--input', '-'], body);
  return 'updated';
}

export function ensureRuleset(repo, stack, gh = runGh) {
  const path = `repos/${repo}/rulesets?includes_parents=false`;
  const owned = JSON.parse(gh(['api', '--paginate', '--slurp', path])).flat();
  const existing = owned.find((candidate) => candidate.name === ruleset.name);
  const body = rulesetBody(stack);
  if (existing) {
    gh(['api', '--method', 'PUT', `repos/${repo}/rulesets/${existing.id}`, '--input', '-'], body);
    return 'replaced';
  }
  gh(['api', '--method', 'POST', `repos/${repo}/rulesets`, '--input', '-'], body);
  return 'created';
}

export function bootstrap(argv, { gh = runGh, print = console.log } = {}) {
  let step = 'args';
  let dir;
  const results = [];
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        stack: { type: 'string' },
        tracker: { type: 'string' },
        'linear-team': { type: 'string' },
        'review-bot': { type: 'string' },
        visibility: { type: 'string' },
        description: { type: 'string' },
        'dry-run': { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    const options = validate(values, positionals);
    const report = (name, result) => {
      results.push({ step: name, result });
      if (!values.json) print(`${name}: ${result}`);
    };
    step = 'render';
    const files = render(options);
    if (values['dry-run']) {
      writeTree(values['dry-run'], files);
      report('dry-run', `wrote ${files.size} files to ${values['dry-run']}`);
    } else {
      step = 'scaffold';
      dir = fs.mkdtempSync(join(tmpdir(), 'repo-bootstrap-'));
      commitTree(dir, options, files);
      const steps = [
        ['repo', () => ensureRepo(options.repo, { ...options, ...values }, gh)],
        ['files', () => pushTree(options.repo, dir, gh)],
        ['settings', () => ensureSettings(options.repo, gh)],
        ['ruleset', () => ensureRuleset(options.repo, options.stack, gh)],
      ];
      for (const [name, action] of steps) {
        step = name;
        report(step, action());
      }
      const { install } = reviewBots[options.reviewBot];
      report('review-bot', install ? `${options.reviewBot}: ${install}` : 'none');
    }
    if (values.json) print(JSON.stringify(results));
    return 0;
  } catch (error) {
    console.error(`bootstrap: ${step}: ${error.message.replace(/\s+/g, ' ')}`);
    return 2;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const invokedDirectly =
  process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) process.exitCode = bootstrap(process.argv.slice(2));
