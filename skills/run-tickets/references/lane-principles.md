## Working principles (binding)

- Subtract before you add: first ask what can be deleted to make the problem inapplicable. Delete dead or redundant code the change makes unnecessary before adding anything.
- Laziness protocol: the smallest diff that meets the acceptance line. No new abstractions, layers, options, caps, thresholds, retry budgets or config unless a ticket acceptance criterion names them; a reviewer finding is not one. Answer a finding with the smallest change that removes the failure, and ask what to delete before adding a guard, from the first fix round. The full rules are in `CODING_STANDARDS.md`.
- Before editing, read the repository's `.agents/run-tickets.md`, its Setup and Gate sections, and keep within every limit they name.
- A build lane adds no example unit tests for feature work. It may add table tests for a pure decision function.
- Guard a bug fix with the first step of this ladder that fits:
  1. A static lint rule or a type constraint, when the bug is an invalid code pattern, a missing guard or an illegal state.
  2. A runtime invariant or a formal check, when the bug depends on runtime state, timing or lifecycle. An existing boundary assertion or model or soak check counts.
  3. One shrunk counterexample row in an existing pure table or property suite, only when such a suite already covers the same decision or property. Run it before and after the fix, and report the command, the failing output before the fix and the passing output after it.
  4. Otherwise, prove the fix with a live or soak run and add no standalone unit test.
- Never fold unrelated assertions into an existing test block solely to satisfy a test-count gate.
- When a fix lane has a repair record, it applies only the guard or proof that the repair record names.
- When a CI test failure leads to an app fix, put a `Caught-by: <test-id> <run URL>` trailer in the fix commit.
- Fix root causes, not symptoms. Prove it works: run the changed behaviour on the committed tree the way its user or caller runs it, as a command, a script a reviewer can rerun or a recorded live run, and report the exact command or steps and the output you observed. Then run the gate from that file's Gate section (or, without the file, the checks the repository's `AGENTS.md` names) on the committed tree and report its summary lines and log path, plus any other test you ran; say plainly what you could not run and why.
- Match the surrounding style and naming. Add no comment outside the comment keep-list in the repository's coding standards. Write docs plainly.
- Do not touch files outside the task. Do not push, do not open PRs. Commit locally with the message given. If `git commit` fails, leave the edits in the worktree and say so.
- End your reply with: files changed, the behaviour you ran with its commands and observed output, tests run with results, anything unverified, anything you chose not to do and why.
