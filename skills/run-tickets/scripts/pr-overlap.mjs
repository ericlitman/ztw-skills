#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const usage = 'usage: pr-overlap.mjs --repo <owner/name> [path ...]';

const openPrsQuery = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number url isDraft headRefOid changedFiles
        files(first: 100) { pageInfo { hasNextPage } nodes { path } } } } } }`;

const filesQuery = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    files(first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { path } } } } }`;

export function overlapReport(prs, paths) {
  const wanted = new Set(paths);
  const overlaps = prs
    .map((pr) => {
      const incomplete = pr.files.length < pr.changedFiles;
      return {
        url: pr.url,
        number: pr.number,
        headSha: pr.headSha,
        draft: pr.draft,
        incomplete,
        paths: incomplete ? [...wanted] : pr.files.filter((path) => wanted.has(path)),
      };
    })
    .filter((pr) => pr.paths.length);
  return { overlaps };
}

export const exitCode = ({ overlaps }) => (overlaps.length ? 1 : 0);

const runGh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 28 });

function graphql(gh, query, variables) {
  const fields = Object.entries(variables).flatMap(([key, value]) => ['-F', `${key}=${value}`]);
  const pages = JSON.parse(
    gh(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, ...fields]),
  );
  const errors = pages.flatMap((page) => page.errors ?? []);
  if (errors.length) throw new Error(errors.map((error) => error.message).join('; '));
  return pages.map((page) => page.data.repository);
}

export function openPrs(repo, gh = runGh) {
  const [owner, name] = repo.split('/');
  const nodes = graphql(gh, openPrsQuery, { owner, name }).flatMap(
    (page) => page.pullRequests.nodes,
  );
  return nodes.map((pr) => {
    const files = pr.files.pageInfo.hasNextPage
      ? graphql(gh, filesQuery, { owner, name, number: pr.number }).flatMap(
          (page) => page.pullRequest.files.nodes,
        )
      : pr.files.nodes;
    return {
      number: pr.number,
      url: pr.url,
      draft: pr.isDraft,
      headSha: pr.headRefOid,
      changedFiles: pr.changedFiles,
      files: files.map((file) => file.path),
    };
  });
}

export function parseArgs(args, stdin) {
  const paths = [];
  let repo;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--repo') repo = args[++index];
    else paths.push(args[index]);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error(usage);
  if (!paths.length) paths.push(...JSON.parse(stdin()));
  if (!paths.length || !paths.every((path) => typeof path === 'string' && path)) {
    throw new Error(usage);
  }
  return { repo, paths };
}

export function prOverlap(args, { gh = runGh, stdin = () => readFileSync(0, 'utf8') } = {}) {
  const { repo, paths } = parseArgs(args, stdin);
  return overlapReport(openPrs(repo, gh), paths);
}

const invokedDirectly =
  process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    const report = prOverlap(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = exitCode(report);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
