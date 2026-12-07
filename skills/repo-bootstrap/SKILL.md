---
name: repo-bootstrap
description: Create a new GitHub repository ready for agent work when the user says "set up a repo", "new repository" or "bootstrap <owner/name>". Pushes a stack scaffold (TypeScript, Python, Swift or Go) with pinned format, lint and test CI, protects the default branch with a ruleset that requires those checks and resolved conversations, and writes AGENTS.md, CLAUDE.md, CODING_STANDARDS.md and the run-tickets and land-the-pr files. Optionally wires a review bot.
---

# Bootstrap a repository

`scripts/bootstrap.mjs` sets up a new or empty GitHub repository in one run. It needs `node` 22 or later, `git` with `user.name` and `user.email`, and `gh` signed in as an admin of the owner. The `ts` stack also needs `pnpm` on `PATH` to write the lockfile.

```sh
node <this skill>/scripts/bootstrap.mjs <owner/name> --stack ts|py|swift|go \
  [--tracker github|linear] [--linear-team <KEY>] \
  [--review-bot coderabbit|greptile|copilot|bugbot|none] \
  [--visibility private|public] [--description <text>] [--dry-run <dir>] [--json]
```

Defaults: `--tracker github`, `--review-bot none`, `--visibility private`. `--linear-team` is required with `--tracker linear` and refused without it.

Run `--dry-run <dir>` first to write the rendered tree into `<dir>` without any GitHub call, and read it. The dry run writes no `pnpm-lock.yaml`.

## Steps

The script prints one line per step, or a JSON array of `{step, result}` with `--json`. On failure it prints `bootstrap: <step>: <reason>` and exits 2.

1. `render`: fills the templates in `templates/common`, `templates/<stack>` and, for a review bot, `templates/review-bot/<bot>`. `CLAUDE.md` is a copy of `AGENTS.md`.
2. `scaffold`: commits the tree in a temporary directory. For `ts`, `pnpm install --lockfile-only` writes the lockfile first.
3. `repo`: creates the repository, or uses it when it exists and is empty. A repository with commits is refused before any write.
4. `files`: pushes the commit to `main`.
5. `settings`: turns on auto-merge, squash merge and branch deletion after merge.
6. `ruleset`: creates the `Protect main` ruleset, or replaces one an earlier run left. It blocks deletion and force-push, requires a pull request with every review conversation resolved, and requires the stack's checks from GitHub Actions. Repository admins can bypass it.
7. `review-bot`: prints what the owner still has to do for the chosen bot, such as installing its GitHub App. No API can install an App for you.

## Stacks

| Stack   | Checks                   | Tools pinned in CI                                                                 |
| ------- | ------------------------ | ---------------------------------------------------------------------------------- |
| `ts`    | `format`, `lint`, `test` | Node 26.12.1, pnpm 10.34.5, oxfmt, oxlint with type checking, TypeScript 7, Vitest |
| `py`    | `format`, `lint`         | Ruff 0.16.9 through `pipx run`                                                     |
| `swift` | `format`, `lint`         | SwiftFormat 0.63.0 by checksum, SwiftLint 0.65.1 by image digest                   |
| `go`    | `format`, `lint`, `test` | gofmt, golangci-lint v2.14.0, `go test`                                            |

Every action is pinned by commit SHA. Code uses a 100-column limit, except Go, whose formatter has none.

## Files every repository gets

- `AGENTS.md` and `CLAUDE.md`: the tracker rule, the review rule, and pointers to the skills and standards.
- `CODING_STANDARDS.md`: smallest change, no speculative abstraction or caps, and the comment rules.
- `REVIEW.md`: what a reviewer cannot see in a diff, and what counts as a finding.
- `.agents/run-tickets.md`: Setup, Gate, Live proof, Review and merge, Deploy or release, Ticket states after merge, Closeout, filled for the stack and tracker.
- `.agents/land-the-pr.md`: the Checks block with the stack's checks and the review bot, the check remedies, and the merge method.

## Review bots

| `--review-bot` | Repository file                   | Owner's step                                                        |
| -------------- | --------------------------------- | ------------------------------------------------------------------- |
| `coderabbit`   | `.coderabbit.yaml`                | Install the CodeRabbit GitHub App on the repository.                |
| `greptile`     | `greptile.json`                   | Enable the repository in the Greptile dashboard.                    |
| `copilot`      | `.github/copilot-instructions.md` | Turn on automatic Copilot code review in the repository's rulesets. |
| `bugbot`       | `.cursor/BUGBOT.md`               | Enable Bugbot for the repository in the Cursor dashboard.           |
| `none`         | none                              | A person reviews each head.                                         |

Each file points the bot at `REVIEW.md` and `CODING_STANDARDS.md`. The bot is listed under `reviewers` in `.agents/land-the-pr.md`, so `pr-watch.mjs` waits for its result on every head.

## Prove it

1. Open a canary PR from a branch that changes one file in the new repository.
2. Watch it with `land-the-pr`'s `pr-watch.mjs watch` in the background, as `wait-right` says.
3. The proof: every stack check passes on the canary head, the review bot (if any) posts its result, `pr-watch.mjs status` reports `MERGE_READY`, and the PR merges. Report the script output, the canary PR URL and each check's conclusion.
