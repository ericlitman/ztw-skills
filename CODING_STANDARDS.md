# Coding standards

- Scripts run on Node 22 or later with no runtime dependencies, and on POSIX `sh`. `oxfmt` and `oxlint` are pinned in `package.json`, with a 100-column limit. CI requires `format`, `lint` and `test`.
- Deliver the change with the smallest diff that meets it. Prefer deletion to new code.
- No new abstraction without two real call sites, and no caps, retries or fallbacks that no requirement names.
- Code explains itself. A comment stays only if it is one of these:
  - a legal or license header;
  - an explanation of behaviour forced by a vendor, platform or protocol we cannot change;
  - a formatter directive;
  - a doc comment that defines a public API contract;
  - an issue or RFC link for a constraint that code cannot express.
- If code would surprise a reader, reshape it (rename, extract, add a type) instead of explaining it.
- Skills name no private host, project, ticket or tool. `tests/repository-neutral.test.mjs` enforces this on every file.
- Skills name models by role and family, never by release, so they outlive any model.
