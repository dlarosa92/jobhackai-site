// The voice Worker bundle holds shared modules from app/functions/_lib. Its
// release workflow redeploys the Worker only when a listed path changes, so
// every module the Worker imports, directly or through another module, must be
// listed there: otherwise a change to one leaves the deployed Worker stale.
// Run: node --test scripts/voice-release-preflight-paths.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORKFLOW = '.github/workflows/release-voice-deadlines.yml';
const WORKER = 'workers/voice-deadlines';
const ENTRY = `${WORKER}/src/index.ts`;

// Relative specifiers of static imports, re-exports, side effect imports and
// dynamic imports with a literal specifier.
const IMPORTS = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\1/g;

function resolveModule(from, specifier) {
  const base = resolve(dirname(join(ROOT, from)), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.js`, base.replace(/\.js$/, '.ts'), join(base, 'index.ts'), join(base, 'index.js')]) {
    if (existsSync(candidate) && /\.[cm]?[jt]s$/.test(candidate)) return relative(ROOT, candidate).split(sep).join('/');
  }
  throw new Error(`unresolved import ${specifier} in ${from}`);
}

export function importedModules(entry) {
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    const source = readFileSync(join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const match of source.matchAll(IMPORTS)) {
      const target = resolveModule(file, match[2]);
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen].sort();
}

// The `paths:` lists of the workflow's pull_request and push triggers.
export function workflowPaths(source) {
  const lists = {};
  for (const event of ['pull_request', 'push']) {
    const block = new RegExp(`^  ${event}:\\n(?:    .*\\n)*?    paths:\\n((?:      - .*\\n)+)`, 'm').exec(source);
    assert.ok(block, `${event} paths`);
    lists[event] = block[1].trim().split('\n').map(line => /^\s*- '([^']+)'$/.exec(line)?.[1] ?? assert.fail(`unreadable path line: ${line}`));
  }
  return lists;
}

// GitHub path filters: `*` stays inside one folder, `**` crosses folders.
const pathPattern = glob => new RegExp(`^${glob.split('**').map(part => part.split('*').map(text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`);

test('both triggers list the same paths', () => {
  const { pull_request: pullRequest, push } = workflowPaths(readFileSync(join(ROOT, WORKFLOW), 'utf8'));
  assert.deepEqual(pullRequest, push);
  assert.ok(push.includes(WORKFLOW));
});

test('every module the voice Worker imports is a path that triggers its release workflow', () => {
  const { push } = workflowPaths(readFileSync(join(ROOT, WORKFLOW), 'utf8'));
  const patterns = push.map(pathPattern);
  const modules = importedModules(ENTRY);
  const shared = modules.filter(file => !file.startsWith(`${WORKER}/`));
  // The walk must really leave the Worker folder, or the check proves nothing.
  assert.ok(shared.includes('app/functions/_lib/voice-provider-calls.js'));
  assert.ok(shared.includes('app/functions/_lib/db.js'));
  assert.deepEqual(modules.filter(file => !patterns.some(pattern => pattern.test(file))), []);
});

test('the path filter matcher follows the workflow glob rules', () => {
  assert.ok(pathPattern('app/functions/_lib/voice-provider-*.js').test('app/functions/_lib/voice-provider-calls.js'));
  assert.ok(!pathPattern('app/functions/_lib/voice-provider-*.js').test('app/functions/_lib/sub/voice-provider-calls.js'));
  assert.ok(pathPattern('workers/voice-deadlines/**').test('workers/voice-deadlines/src/deep/file.ts'));
  assert.ok(!pathPattern('app/functions/_lib/db.js').test('app/functions/_lib/dbxjs'));
});
