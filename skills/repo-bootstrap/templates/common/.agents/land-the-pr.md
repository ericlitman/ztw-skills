# land-the-pr

## Checks

```json
{
  "checks": {{CHECKS_JSON}},
  "reviewers": {{REVIEWERS_JSON}}
}
```

`pr-watch.mjs` reads this block from the default branch. `checks` are the checks it waits on besides those the branch ruleset requires. `reviewers` are the review sources whose result on each head it waits for. An expected check or reviewer that has not posted yet is pending, never settled.

{{CHECK_REMEDIES}}

## Adjudication

No repository rules yet. Record a standing rule here, such as a class of finding this repository never waives.

## Merge

Squash merge. When `pr-watch.mjs status` reports `MERGE_READY`, run `gh pr merge <n> --repo {{REPO}} --auto --squash` and keep watching until `MERGED`.
