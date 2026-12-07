---
name: land-the-pr
description: Drive an open GitHub PR to merge when the user says "land PR n", "babysit PR n", "get PR n merged", "check on PR n" or "what blocks PR n". Watches checks and review threads from any reviewer (CodeRabbit, Greptile, Copilot, Bugbot or people), classes every finding by its consequence, fixes only what changes the verdict, waives the rest with a thread reply, and stops repair loops before they spiral.
---

# Land the PR

One session owns a PR until it merges. It watches the PR in the background, adjudicates each review finding by its consequence, pushes once per review round, and stops repairing when repairs stop paying for themselves.

## Choose the mode

Declare the mode before any work:

- `check`: run `status` once and report.
- `drive`: watch, adjudicate, fix, waive and merge.
- `threads-only`: report the open threads with a proposed class for each, and change nothing.

## The repository's file

Each repository keeps its rules for this skill in `.agents/land-the-pr.md` on its default branch, under three headings: Checks, Adjudication, Merge. Read it before acting on a PR there. A rule for one repository goes in that file, never in this skill.

Checks holds one `json` block that `pr-watch.mjs` reads from the default branch:

```json
{
  "checks": ["<check name>"],
  "reviewers": ["coderabbit"]
}
```

`checks` are waited on besides the checks the base branch's ruleset requires. With neither, every non-review check on the head gates. `reviewers` names the review sources whose result on each head the watcher waits for: `coderabbit`, `greptile`, `copilot` or `bugbot`. People need no entry; their threads gate through conversation resolution. A malformed block fails every command and names the file. Without the file, only the ruleset's checks and `--expect` apply.

## The watcher

`scripts/pr-watch.mjs` needs `node` 22 or later and `gh` signed in. Every command takes `--repo <owner/name>`, copied from the PR URL. Each read is one GraphQL query.

| Command                                                                                                                                    | Result                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pr-watch.mjs status <n> --repo <owner/name> [--expect <source,...>] [--json]`                                                             | Prints the state, the reviewed-head count, the head, and each open thread with its id, source, location and latest disposition (`unclassed` when it has none). Changes nothing.                        |
| `pr-watch.mjs watch <n> --repo <owner/name> [--expect <source,...>] [--interval 60] [--heartbeat 900] [--deadline <s>]`                    | Polls until the state needs the operator, printing each change and a heartbeat. Waits through `CI_RUNNING`, `REVIEW_RUNNING`, and `MERGE_READY` while auto-merge is on. Exits 0, or 2 at the deadline. |
| `pr-watch.mjs dispose <n> --repo <owner/name> --thread <id> --class <class> --action fix\|rebut\|waive\|advisory --basis <text> [<proof>]` | Appends one disposition for a thread on the current head to the local ledger.                                                                                                                          |
| `pr-watch.mjs resolve <n> --repo <owner/name> --thread <id>`                                                                               | Replies on the thread with its latest disposition and resolves it. Refuses a thread with no disposition, and a `fix` until a new head is pushed.                                                       |

The ledger is JSON Lines at `~/.local/state/land-the-pr/<owner>__<name>/<n>.jsonl`, or under `$LAND_THE_PR_HOME`. It records every disposition and every resolution, so the step-back and the closeout can read the PR's history.

### States

In precedence order:

| State               | Meaning                                                                | Next step                                                                          |
| ------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `MERGED`            | Merged.                                                                | Run the post-merge proof the change kind needs, then close out.                    |
| `CLOSED`            | Closed without a merge.                                                | Report it.                                                                         |
| `DRAFT`             | Draft.                                                                 | Mark it ready once this head is the one to review.                                 |
| `CONFLICT`          | Conflicts with the base.                                               | Merge the base branch and name the conflict in the merge commit message.           |
| `CI_FAILED`         | A gating check failed.                                                 | See [Failing required checks](references/adjudication.md#failing-required-checks). |
| `CI_RUNNING`        | A gating check is pending, not posted yet, or mergeability is unknown. | Wait.                                                                              |
| `REVIEW_RUNNING`    | An expected reviewer has not finished this head.                       | Wait.                                                                              |
| `THREADS_OPEN`      | Review threads are unresolved.                                         | Adjudicate each, then fix, rebut or waive.                                         |
| `CHANGES_REQUESTED` | A reviewer requested changes and no thread carries them.               | Read the review and adjudicate it like a thread.                                   |
| `BLOCKED`           | GitHub blocks the merge for another reason, such as a stale base.      | Read `mergeStateStatus` and fix that cause.                                        |
| `MERGE_READY`       | Every gating check passed and no thread is open.                       | Merge as the repository's Merge section says.                                      |

An expected check or reviewer that has not posted yet is pending, never settled. A reviewer counts as finished on a head when its check on that head completed, or when it submitted a review on that head.

## Background only

`watch` runs off the conversation thread, always, so the user can keep talking to the session. Arm it as the `wait-right` skill says: a background watcher plus a timer fallback, both named in the status line. Never run `watch` in the foreground. After each notification, read live state with `status` before acting. Keep one watcher per PR.

## Adjudicate findings

Read [references/adjudication.md](references/adjudication.md) before you class a finding, fix it, rebut it or waive it. In short:

1. Record the reviewer's claim. Then try to disprove it with a run, a measurement or a source read.
2. Class it by its demonstrated consequence: `verdict-changing`, `fails-loudly`, `inert`, `unconfirmed` or `pre-accepted`.
3. Record the class with `dispose` before any repair starts.
4. Fix only `verdict-changing` findings, with the smallest change that removes the failure, and record the reproduction or trace that proves it.
5. Rebut a false claim with the code fact that disproves it. Waive a non-material finding on the current head. Never push a cosmetic fix.
6. Run `resolve` on each thread once its disposition is final, so the reply and the resolution say the same thing.

The waiver is a thread reply plus conversation resolution, so it works with any reviewer, bot or person. A branch ruleset that requires resolved conversations turns it into a merge gate.

## Push

One push per review round. While a reviewer is still reviewing a head, do not push to it. Batch every `verdict-changing` repair into one tested push. Before the push, remove comments the repair added that do not explain a vendor or platform constraint, then run the repository's gate on the committed tree and push only if it passes. When chaining the gate and the push, use `&&`, never `;`.

## Head count and step-back

The reviewed-head count is the number of distinct heads a review source reviewed (`heads=` in `status`). Add the heads of any PR this one replaces. After the review of heads 3, 6 and 9, run the [step-back](references/adjudication.md#head-count-and-step-back) before another repair. From head 3 on, open each round summary with one trajectory line: the head count, each open finding's class, lines added against head 1, and the call (continue, stop or merge-ready).

## Stop rule

After a second step-back, or two consecutive review rounds with no `verdict-changing` finding, stop dispatching repairs. Class every open finding. If none is `verdict-changing`, waive them on this head and merge. If one is, delete the code it lives in when the ticket still holds without it, or record the gap on the ticket and convert the PR to draft. The full rule is in [references/adjudication.md](references/adjudication.md#stop-rule).

## Merge

`MERGE_READY` is a report, not an action. Merge as the repository's Merge section says. With no section, arm auto-merge with `gh pr merge <n> --repo <owner/name> --auto --squash` and keep watching until `MERGED`.

Do not merge the base branch into a PR whose head is still under review. Bring the base in only to resolve a conflict, or when a check fails because of a change on the base. When GitHub shows no conflict, run `gh pr update-branch <n> --repo <owner/name>`, which merges and does not rebase.

Never plain-rebase a stacked branch. Rebase each child with `git rebase --onto <new parent> <old parent head>`, and check the replayed commit count before pushing.

## After the merge

Run the post-merge proof the change kind needs (the `run-tickets` skill lists them), watch default-branch CI with `wait-right`'s head watcher on the merge commit, and report. A merge notification prompts a read of the outcome. It is not proof of success.
