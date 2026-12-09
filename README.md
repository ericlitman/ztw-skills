# ztw-skills

Seven agent skills for shipping code with coding agents: run a ticket to a proved result, land the PR without endless review loops, audit a diff for arbitrary limits, run honest evals (portable or interactive inside T3 Code), wait without blocking, and bootstrap a repository that enforces all of it.

They work in Claude Code, Codex, T3 Code and Antigravity, with GitHub, any review bot (CodeRabbit, Greptile, Copilot, Bugbot) or human reviewers, and GitHub Issues or Linear.

## The skills

| Skill                                                  | Use it to                                                                                                                                                                                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`run-tickets`](skills/run-tickets/SKILL.md)           | Run a batch of tickets from restatement to closeout: a cross-family design pass, a file-overlap check before parallel PRs, live proof by change kind, a structured PR body, and a criterion-by-criterion closeout.                    |
| [`land-the-pr`](skills/land-the-pr/SKILL.md)           | Drive a PR to merge. Classes every review finding by its consequence, fixes only what changes the verdict, waives the rest with a thread reply, pushes once per round, and stops repairing at heads 3, 6 and 9 to rethink the design. |
| [`distortion-audit`](skills/distortion-audit/SKILL.md) | Have a model from another family read a diff for arbitrary caps, timeouts, truncations and speculative abstractions that no requirement forces.                                                                                       |
| [`eval-discipline`](skills/eval-discipline/SKILL.md)   | Run a model or prompt comparison that holds up: preregistration, inspect the first cells before going deep, no arbitrary caps, and cost from token receipts.                                                                          |
| [`t3-eval`](skills/t3-eval/SKILL.md)                   | Run interactive model, reasoning-effort, and prompt evals inside T3 Code using native delegation, deterministic JSONL receipts, optional cross-family judging, and verified inline HTML reports.                                      |
| [`wait-right`](skills/wait-right/SKILL.md)             | Wait on CI, reviews, deploys or lanes with two handles, a background watcher and a timer fallback, so the session never blocks and never forgets.                                                                                     |
| [`repo-bootstrap`](skills/repo-bootstrap/SKILL.md)     | Create a GitHub repository with pinned CI for TypeScript, Python, Swift or Go, a branch ruleset, the agent files, and an optional review bot.                                                                                         |

Five scripts back them, with no runtime dependencies beyond `node` 22 and `gh`:

- `skills/land-the-pr/scripts/pr-watch.mjs`: reads a PR's checks, reviews and threads in one GraphQL query, reports its state, keeps a local disposition ledger, and replies to and resolves threads.
- `skills/run-tickets/scripts/pr-overlap.mjs`: lists open PRs that touch the files you are about to change.
- `skills/t3-eval/scripts/eval-report.mjs`: evaluates deterministic code checks on JSONL eval receipts, computes rankings, baseline diffs, and deviations, and renders standalone Markdown and inline-ready HTML reports.
- `skills/wait-right/scripts/gh-head-watch.sh`: watches the checks on one commit until each expected one is terminal.
- `skills/repo-bootstrap/scripts/bootstrap.mjs`: creates and protects a repository.

## Quick start

The fastest path is one paste: give your agent the setup at [zerotowinning.com/agent-setup.md](https://zerotowinning.com/agent-setup.md), which installs these skills and their companions for T3 Code, Claude Code or Codex.

To install by hand, clone this repository and copy or link the skills where your agent looks for them:

```sh
git clone https://github.com/ericlitman/ztw-skills.git
cd ztw-skills

mkdir -p ~/.claude/skills && cp -R skills/* ~/.claude/skills/
mkdir -p ~/.agents/skills && cp -R skills/* ~/.agents/skills/
```

`~/.claude/skills` serves Claude Code. `~/.agents/skills` serves Codex and other agents that read the shared skills directory. Antigravity and T3 Code use whichever of those their configured agent reads. Start a new session after installing.

Then, in a repository:

1. Bootstrap it, or add `.agents/run-tickets.md` and `.agents/land-the-pr.md` by hand from `skills/repo-bootstrap/templates/common/.agents/`.
2. Ask the agent to "run #12" (or "run ENG-4") and let `run-tickets` carry it to a merged, proved and closed ticket.
3. Ask it to "land PR 34" for a PR someone else opened.

```sh
node skills/repo-bootstrap/scripts/bootstrap.mjs acme/new-service --stack ts --review-bot coderabbit
node skills/land-the-pr/scripts/pr-watch.mjs status 34 --repo acme/new-service
```

## Companion skills

### pstack

These skills lean on three skills from [open-pstack](https://github.com/ericlitman/open-pstack), the Claude Code and Codex port of Lauren Tan's [pstack](https://github.com/cursor/plugins/tree/main/pstack), MIT-licensed, originally written at Cursor. Credit for them belongs to Lauren Tan and Cursor.

- `create-verification-skill`: writes a project skill that drives your app the way a user does, which `run-tickets` uses for live proof.
- `create-formal-verification-skill`: writes a project skill that model-checks or proves the code where a bug costs most and tests reach least.
- `show-me-your-work`: keeps a decision log for long or unattended runs.

Install the pstack plugin in Claude Code:

```text
/plugin marketplace add ericlitman/open-pstack
/plugin install pstack@open-pstack
/reload-plugins
```

Or in Codex:

```sh
codex plugin marketplace add ericlitman/open-pstack --ref main
codex plugin add pstack@open-pstack
```

### e2e (optional)

[e2e](https://github.com/e2e-inc/e2e) is an open-source end-to-end testing framework for web and mobile apps with cached replay in CI and a stdio MCP server for coding agents. Initialize it in a project and register its MCP server:

```sh
npx e2e init
```

```json
{
  "mcpServers": {
    "e2e": { "command": "npx", "args": ["e2e", "mcp"] }
  }
}
```

## Development

```sh
npm ci
npm run format:check
npm run lint
npm test
```

`npm test` runs `tests/scripts.test.mjs`, which unit-tests the GitHub workflow scripts against a fake `gh`, `tests/eval-report.test.mjs`, which unit-tests the eval receipt scorer and HTML/Markdown generator, and `tests/repository-neutral.test.mjs`, which fails when any file names a private host, project, tool or ticket.

## License

MIT. See [LICENSE](LICENSE).
