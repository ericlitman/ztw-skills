# Agent guide

`AGENTS.md` and `CLAUDE.md` are the same file. Change both together.

- {{TRACKER_RULE}}
- Open PRs ready for review. {{REVIEW_RULE}}
- `land-the-pr` watches each PR, adjudicates its review threads and reports what blocks the merge. Its rules for this repository are in `.agents/land-the-pr.md`.
- `run-tickets` runs a ticket from design to closeout. Its steps for this repository are in `.agents/run-tickets.md`.
- Every review thread is resolved before merge. Reply with the thread's disposition (fixed, rebutted, waived or advisory) before resolving it.
- Code is written and reviewed against `CODING_STANDARDS.md`. `REVIEW.md` records what a reviewer cannot see in a diff.
