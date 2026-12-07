---
name: run-tickets
description: Run an already-chosen batch of GitHub issues or Linear tickets to merged, proved and closed when the user says "run these tickets", "work the queue", "start on #12 and #15" or "start on ENG-4". Covers the plain-English restatement, the cross-family design pass, combining tickets into PRs, the file-overlap check, live proof by change kind, the PR body, review through land-the-pr, and the criterion-by-criterion closeout.
---

# Run tickets

One session owns the batch. The user steers from the foreground, so every wait and every long command runs in the background. Ask the user only for decisions that are theirs: scope, a product choice, or acceptance of a material risk. Mechanical work is yours.

## The repository's file

Each repository keeps its steps for this skill in `.agents/run-tickets.md` on its default branch, under these headings: Setup, Gate, Live proof, Review and merge, Deploy or release, Ticket states after merge, Closeout. Read it for every repository in the batch before triage. Wherever this skill names one of those headings, the repository's section says how. When the file or a heading is missing, say so in the first report and use only what the repository's `AGENTS.md` states. Never invent a gate, a deploy, a ticket state or a proof.

## Tracker

The repository's `AGENTS.md` names the tracker.

- **GitHub Issues**: read with `gh issue view <n> --repo <owner/name> --comments`. Link a PR with `Refs #<n>`. Close with `gh issue close <n> --repo <owner/name> --comment <text>`.
- **Linear**: read and update through the Linear integration your harness has (the Linear MCP server, the `linear` CLI or the GraphQL API). Put `Linear: <KEY>-<n>` in the PR body.

## Triage

Read every ticket and its comments live, and check each claim against the current default branch. Tickets go stale. Order the work by cost and by what unblocks the rest. Close a ticket on evidence when the problem is gone, and say why on the ticket.

Then restate each ticket in your own plain words: what must change, and what will count as success. Do not copy the ticket, and do not use a ticket number or code name in place of a description. Compare the restatement with the ticket one criterion at a time, constraints included. Name each criterion you left out or changed, and correct the restatement or say why the difference stands. Put each restatement and its check in your first report. When the check exposes an ambiguity that the code and the ticket cannot settle, ask the user and park that ticket. Keep working on the others.

A ticket you file or rewrite states the outcome, the acceptance criteria and the constraints, and marks design ideas as suggestions. When the user changes a ticket's acceptance, rewrite the ticket before opening the PR, because reviewers read it.

## Combine and order PRs

Every PR costs a review round. Put tickets in one PR when they touch the same files or the same reviewer would read them anyway.

Before you start an implementation lane, list the files it will touch and run:

```sh
node <this skill>/scripts/pr-overlap.mjs --repo <owner/name> <path>...
```

It reads every open PR in the repository, drafts included. Exit 0 is clear. Exit 1 lists each overlapping PR with its URL, head SHA and shared paths; a PR whose file list GitHub cut short counts as sharing every path. Exit 2 means the read failed: run it again, and treat a second failure as an overlap. On an overlap with someone else's PR, wait for it to merge, or ask its owner on that PR to fold your work in. This batch's own PRs that share a file go one at a time: the later one stays unopened or draft until the earlier one merges.

Just before you open a PR, run the check again with the paths from `git diff --name-only --no-renames origin/<base>...HEAD`, then run `git fetch origin <base>` and `git merge-tree --write-tree origin/<base> HEAD`. Exit 1 is a conflict: merge the base branch and name the conflict in the merge commit message. Never open a PR with a known conflict.

A PR that edits `AGENTS.md`, `CLAUDE.md`, `REVIEW.md` or `CODING_STANDARDS.md` merges before any other PR in the batch starts review, because reviewers read those files at the base.

A stack reviews one PR at a time, the bottom one. The PRs above stay draft until the one below merges. Then retarget each to the default branch and rebase it once.

## Models

Pick models by role and by family, not by name, so the skill outlives any model release.

| Step                              | Model                                                                      |
| --------------------------------- | -------------------------------------------------------------------------- |
| Design pass                       | The strongest available model from the other family, high reasoning effort |
| Step-back advisor                 | The strongest available model from the other family, high reasoning effort |
| Implementation, complex code PR   | Your strongest coding model, high effort                                   |
| Implementation, routine PR        | Your strongest coding model, medium effort                                 |
| Distortion audit, complex code PR | The strongest available model from the other family, high effort           |
| Fix rounds                        | The builder's family, medium effort                                        |
| Closeout reader                   | A strong model that did not write the report, high effort                  |

"The other family" means a different model vendor from the one that builds: when an Anthropic model builds, an OpenAI or Google model advises and audits, and the reverse. A complex code PR leaves its internal design to the builder: a new pipeline, algorithm, heuristic or multi-module feature. A routine PR has its choices settled by the behaviour it must have: a reproduced bug fix, a deletion, a config move, a named threshold, or prose.

## Lanes

Every lane brief tells the lane to open its result with its own plain-English restatement of its task and what counts as success, followed by a check against the brief, one requirement at a time. Read that restatement before you act on the result.

Start each lane the way your harness runs a separate model in the background:

- **Claude Code**: `claude -p --model <model> --effort <effort> < prompt.md`, through Bash with `run_in_background: true`.
- **Codex**: `codex exec -m <model> -c model_reasoning_effort=<effort> - < prompt.md`. Always close or redirect stdin, because `codex exec` waits on an open stdin.
- **T3 Code**: `delegate_task` in async mode, with the provider and model from `orchestrator_capabilities`.
- **Antigravity**: a separate agent session with the model set in its picker, given the brief as its first message.

Wrap each CLI lane in a timeout with a kill grace (for example `timeout --kill-after=15 2400` for advice and `5400` for implementation). An advice lane (design pass, step-back, distortion audit, closeout reader) is read-only: its brief says no edits, commits, tickets or GitHub writes. A lane runs with your credentials, so "no push" is an instruction, not a limit: read its diff and its report as claims.

## Design pass, then build

For each PR:

1. **Design pass.** The advisor reviews the tickets against the code and returns corrections, the simplest plan, what to delete, risks and a verdict. For each mechanism, it names the outcome the mechanism serves, what fails without it, and the unverified assumption that could change the design. On a complex code PR it also sketches two candidate shapes and picks one, and lists every planned numeric limit, timeout, slice, fail-closed rule and new abstraction with the requirement or physical constraint that forces it.
2. **Revise the plan.** Read the review against the code. Reject any cap, threshold, retry budget or machinery that no required outcome needs, and restore any in-scope capability the plan dropped without a reason. Record accepted and rejected points on the ticket.
3. **Visual scope.** For a ticket that changes what users see, capture the current screen and get the user's approval of the intended change before building. Build only the approved change.
4. **Build.** The implementation lane builds it, one commit per ticket. Every build and fix brief starts with [references/lane-principles.md](references/lane-principles.md) pasted in full. Hold your own plan to the same principles.
5. **Read the diff.** Read the lane's restatement, then its diff. Reject machinery, and check that each test asserts the wanted behaviour. Remove comments outside the repository's comment rules. On a complex code PR, run the `distortion-audit` skill once on `origin/<base>...<head>`, verify its findings, and send the accepted ones back in one fix pass. Then run the repository's Gate yourself on the committed tree. A lane's test report does not count.
6. **Behaviour check.** Before the first push of a ready PR, run the changed path yourself on the committed tree the way its user or caller runs it: the command, script, page or endpoint, with the inputs the ticket names. Record the command and the output you saw. A passing test suite proves that suite, not the change. Leave out only a part that needs the PR itself, production data or a deployed host, and name it under Not verified.

## Live proof by change kind

Every PR gets the live proof that fits its kind of change, before merge unless the repository's Live proof runs only after merge:

- **Feature or behaviour change**: the new or changed path run with the inputs a user or caller gives it, showing the outcome the ticket names.
- **Refactor**: the same inputs on the default branch and on the branch give the same observable behaviour.
- **Bug fix**: a reproduction that fails on the default branch and passes on the branch.
- **UI change**: screenshots or a short video of the changed flow, attached to a PR comment, and compared with the approved scope.
- **Performance**: a before and after measurement on the same workload.
- **CI or config**: the check or command running with the change.

A required CI job that ran a test suite on a commit and passed is the proof for that suite on that commit: cite its job URL and the commit SHA instead of rerunning the suite.

## Open the PR

Write the body in this order:

1. **Summary**: what changed and why, in a few bullets.
2. **Evidence**: the behaviour check and the live proof, or links to their artifacts.
3. **Merge danger**: what could break, and how to undo it.
4. **Acceptance criteria**: each criterion quoted, with its verification and a link to the output.
5. **Gate results**: your gate run on the PR head, with each command's exit status.
6. **Not verified**: each part the behaviour check left out and each proof that runs only after merge, with its reason.
7. The tracker line: `Refs #<n>` or `Linear: <KEY>-<n>`.

Open it ready for review unless it waits on another PR.

## Reviews

The `land-the-pr` skill is the review and repair policy: the consequence gate, one push per review round, the step-back at heads 3, 6 and 9, the stop rule and waivers. No fix brief goes out until every open finding on the head has a disposition, and the brief lists only `verdict-changing` findings, each with its traced trigger. Waive non-material findings instead of pushing a cosmetic fix, because every push starts another full round.

## Deploy

After each merge, deploy or release as the repository's Deploy or release section says, once, and watch it to its proof or failure with the `wait-right` skill. Never leave a deploy retrying unattended. Read a background command's output before you describe its state.

## Closeout

A merge does not end the session's wait. Before you end a turn after a merge, cover each pending step with a handle from `wait-right`: default-branch CI on the merge commit, and the deploy or release.

A ticket is done only after its merge and its live proof. Move it as the repository's Ticket states after merge says, and read the state back. On GitHub Issues, link the issue without a closing keyword and close it after the proof; reopen an issue a merge closed early and say why. When a proof cannot run in this session, record on the ticket what it is, when it can run and what counts as a pass, and leave the ticket open.

When a ticket closes, search the tracker for open tickets that name it or its problem (`gh search issues "#<n>" --repo <owner/name> --state open`, or the Linear search). Close each one the decision resolves, or rescope it, and record each result.

The final report opens with an account of every ticket in the batch, finished or not, under a `## <ticket>: <title>` heading. Under each, take every acceptance criterion from the ticket's original text, its later edits and comments, and any spec it cites. Write each criterion in plain words as one of:

- **done as written**, and where it was proved;
- **done differently**: what changed, why, and what was proved;
- **not done**: why, and the next step that owns it, or that the user removed it, quoting their words and where they said them.

A ticket with an unmet criterion that the user did not remove stays open. Never close it by pointing to another ticket, and never move its unmet criterion onto a new ticket. File a new ticket only for work outside the original acceptance criteria. A narrowing is done differently, never done as written.

After the accounts, in this order: lessons; decisions and trade-offs; tickets filed; infrastructure problems (what, cause, cost); review findings (each one raised, and which were real); `## Next steps`, last. Each next step is one bullet that names its owner: a decision for the user, a ticket for agent work, or a proof with when it runs. When nothing needs action, the section is `None.`

Then one fresh, read-only reader gets the draft and its sources: each ticket's history and comments, the merged diffs and the evidence. It lists each ticket's obligations from the sources before it reads the draft, then returns numbered additions and corrections: omissions, unsupported done claims, unreported changes, and unmet criteria without a next step. Put each beside its criterion, marked "Reader addition" or "Reader correction". Where you disagree, keep both positions. The reader informs the report and gates nothing.

Post the checked report unchanged as the session's final message and as a comment on each ticket. Unfinished work never stays only in a local worktree: push it to a branch, open a draft PR when useful, and comment on the ticket with what is left.
