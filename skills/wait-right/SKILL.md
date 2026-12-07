---
name: wait-right
description: Two-handle wait contract for an agent session that waits on GitHub checks, PR reviews, deploys, background lanes or eval runs. Use whenever a turn would end while something is still running. Covers the background watcher plus timer fallback in Claude Code, Codex, T3 Code and Antigravity, the status line, the absent-is-not-settled rule, banned waiter shapes and orphan cleanup.
---

# Wait right

A session that waits badly either blocks the user for the whole wait or forgets the wait when its one handle dies. This contract fixes both: the wait runs in the background, and two independent handles cover it.

## The contract

A turn may end waiting only when two independent handles exist and the status line names both.

1. **Primary: a background watcher.** A command that exits when the awaited thing reaches a terminal state, run in the background so its exit notifies the session. For CI on a commit, use [scripts/gh-head-watch.sh](scripts/gh-head-watch.sh). For a PR, use `land-the-pr`'s `pr-watch.mjs watch`. Give every watcher an in-command deadline, and re-arm it when the harness stops it while the wait is still pending.
2. **Fallback: a timer.** A recurring check, no more than about 17 minutes apart, whose prompt reads live state for every pending step, re-arms a dead watcher, acts on completed steps, and deletes itself when no wait remains.

Return to the user as soon as both handles are armed. On every notification, from either handle, read live state before acting.

## Absent is not settled

An expected check, status, review or artifact that has not appeared yet is pending, never done. A watcher reports it as `absent` and keeps waiting until it appears and finishes, or the deadline passes. "No checks are pending" is not the same as "every expected check passed".

## Per harness

| Harness     | Primary                                                                                                                                                                                                                                                    | Fallback                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Claude Code | Bash with `run_in_background: true` and `timeout: 7200000`. Never `Monitor`, which expires and kills its command.                                                                                                                                          | `CronCreate` on off-minutes, such as `*/17 * * * *`. Delete it with `CronDelete` when done.             |
| Codex       | In T3 Code, a watcher child started with `delegate_task` in async mode on a fast model, whose brief only runs the named command and returns its exit status and last 40 lines. Outside T3 Code, run the watcher in the turn and say so in the status line. | In T3 Code, `schedule_task` bound to the thread at a 17-minute interval. Outside T3 Code, none.         |
| T3 Code     | The harness's background command, marked with `t3_background_wait` so the thread shows Waiting.                                                                                                                                                            | `schedule_task` bound to the thread. A cron job ends when T3 unloads the thread's process.              |
| Antigravity | A background terminal command started by the agent.                                                                                                                                                                                                        | A scheduled re-check if your setup offers one. Otherwise, name the missing fallback in the status line. |

Claude Code caps a background command at two hours. A Claude Code cron job fires only while the session is idle, lives only in session memory, and ends when the app quits.

## Status line

End every waiting turn with one line in this shape, naming each pending step and the handle that covers it:

```text
⏳ <ticket> · <from> → <to> · watcher <task id> (background) · fallback <timer id> (≤17m) · next: <what happens on wake>
```

## The head watcher

```sh
gh-head-watch.sh --repo <owner/name> --sha <full sha> --contexts <a,b,...> \
  [--exit-on-terminal] [--deadline <s>] [--interval 30] [--grace 120] [--heartbeat 720] [--label <text>]
```

It needs `gh` signed in and reads every check run and commit status on the commit in one GraphQL query per poll. It prints each context's state when it changes, prints `<ctx>=absent` once the grace period passes for a context not yet posted, and prints a heartbeat every `--heartbeat` seconds. Every state other than `absent` and `pending` is terminal. When every expected context is terminal, it prints `all-terminal: <summary>` and, with `--exit-on-terminal`, exits 0. At the deadline it prints `TIMEOUT: <label> <summary>` and exits 2. A failed poll is retried; the third consecutive failure prints `poll-error`.

## Banned waiter shapes

- A background `until` or `while` loop without an in-command deadline.
- Stderr suppressed inside a loop condition, which hides the failure the loop waits through.
- `gh api --jq` with `-e`, or any `gh api --jq` poll whose empty result reads as success: `gh` exits 0 when its filter is empty, so test the output with `| grep -q .`.
- `codex exec` with an open stdin: always redirect it (`< /dev/null` or `< prompt.md`).
- A bare `sleep` loop in the foreground.
- A watcher that counts log lines instead of artifacts by id.

## Orphan cleanup

Kill by exact PID, never by pattern. Find candidates with `ps -eo pid,ppid,lstart,command | grep -F '<unique substring>'`, confirm the start time and the full command match the waiter you armed, list descendants with `pgrep -P <pid>`, then `kill <pid>` and each descendant, and recheck with `ps -p <pid>`. Never `pkill -f` a SHA or a generic pattern: a pattern kill can take out a healthy sibling. Stop every watcher and timer once its producer has exited and every expected result is accounted for.
