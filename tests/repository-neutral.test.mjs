import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const self = fileURLToPath(import.meta.url);

const denylist = [
  'unfret',
  'mobilyze',
  'studio1',
  'studio2',
  'pro14',
  'pro16',
  'bee101',
  'infisical',
  'secrets-run',
  'ops-ask',
  'proof-due',
  'proof-inbox',
  'docs-save',
  'relay.t3.codes',
  'wandermuse',
  'healthspanners',
  'mastra-pilot',
  'stickerlabs',
  'MASTRA-',
  'MUSE-',
  'MOB-',
  'PILLED-',
  'SYMPH-',
  'OSWE-',
  'ericlitman/skills',
  'litman.org',
  'elitman@',
  'clawdilize',
];

const skipped = new Set(['.git', 'node_modules']);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (skipped.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.isFile() ? [path] : [];
  });
}

function leaks(base, path, text) {
  const name = relative(base, path);
  const found = denylist
    .filter((term) => name.toLowerCase().includes(term.toLowerCase()))
    .map((term) => `${name} path ${term}`);
  text.split('\n').forEach((line, index) => {
    const lower = line.toLowerCase();
    for (const term of denylist) {
      if (lower.includes(term.toLowerCase())) found.push(`${name}:${index + 1} ${term}`);
    }
  });
  return found;
}

const scan = (base, exclude = []) =>
  files(base)
    .filter((path) => !exclude.includes(path))
    .flatMap((path) => leaks(base, path, readFileSync(path, 'utf8')));

test('no file in the repository names a private host, project, tool or ticket', () => {
  assert.deepEqual(scan(root, [self]), []);
});

test('the scan catches every denied term in any case, in text and in paths', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'repository-neutral-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  denylist.forEach((term, index) => {
    const mixed = [...term].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join('');
    const path = join(base, 'skills', `case-${index}`, 'SKILL.md');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `clean line\nsee ${mixed}1 here\n`);
  });
  const nested = join(base, 'docs', 'mob-notes.md');
  mkdirSync(dirname(nested), { recursive: true });
  writeFileSync(nested, 'clean\n');
  for (const hidden of ['.git/config', 'node_modules/x/index.js']) {
    mkdirSync(dirname(join(base, hidden)), { recursive: true });
    writeFileSync(join(base, hidden), 'unfret\n');
  }
  const found = scan(base);
  denylist.forEach((term, index) => {
    assert.ok(found.includes(`skills/case-${index}/SKILL.md:2 ${term}`), term);
  });
  assert.ok(found.includes('docs/mob-notes.md path MOB-'));
  assert.ok(found.every((line) => !line.startsWith('.git') && !line.startsWith('node_modules')));
});

test('ordinary prose passes', () => {
  const text = 'Mobile builds, a mobbed queue, museum hours and a pro tip all pass.';
  assert.deepEqual(leaks('/', '/README.md', text), []);
});
