import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseImports, parseExports, missingImports, compareTrees } from '../../../scripts/lib/js-module-graph.mjs';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
function tree(directory) {
  const files = new Map();
  for (const name of readdirSync(path.join(repoRoot, directory))) {
    if (name.endsWith('.js')) files.set(`${directory}/${name}`, readFileSync(path.join(repoRoot, directory, name), 'utf8'));
  }
  return files;
}

test('import and export statements are read in every form the site uses', () => {
  assert.deepEqual(parseImports([
    "import authManager, { waitForAuthReady, AUTH_PENDING as PENDING } from './firebase-auth.js';",
    "import {",
    "  a,",
    "  b",
    "} from \"./multi.js\";",
    "import * as everything from './all.js';",
    "import { initializeApp } from \"https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js\";",
    "const lazy = await import('./lazy.js');"
  ].join('\n')), [
    { specifier: './firebase-auth.js', names: ['waitForAuthReady', 'AUTH_PENDING', 'default'], namespace: false },
    { specifier: './multi.js', names: ['a', 'b'], namespace: false },
    { specifier: './all.js', names: [], namespace: true },
    { specifier: 'https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js', names: ['initializeApp'], namespace: false }
  ]);
  const exported = parseExports([
    'export function one() {}', 'export async function two() {}', 'export const three = 3, ignored = 4;',
    'export class Four {}', 'const five = 5, six = 6;', 'export { five, six as seven };', 'export default one;'
  ].join('\n'));
  assert.deepEqual([...exported.names].sort(), ['Four', 'default', 'five', 'one', 'seven', 'three', 'two']);
  assert.equal(exported.star, false);
  assert.equal(parseExports("export * from './other.js';").star, true);
});

for (const directory of ['js', 'marketing/js']) test(`every name a ${directory} module imports from a sibling is exported there`, () => {
  const files = tree(directory);
  assert.ok(files.size > 5);
  assert.deepEqual(missingImports(files), []);
});

test('a renamed export is caught in both pairings a browser cache can produce', () => {
  const previous = new Map([
    ['js/page.js', "import { oldName } from './helper.js';"],
    ['js/helper.js', 'export function oldName() {}']
  ]);
  const renamed = new Map([
    ['js/page.js', "import { newName } from './helper.js';"],
    ['js/helper.js', 'export function newName() {}']
  ]);
  assert.deepEqual(missingImports(renamed), []);
  assert.deepEqual(compareTrees(previous, renamed), {
    newImporterOldTarget: [{ importer: 'js/page.js', target: 'js/helper.js', name: 'newName' }],
    oldImporterNewTarget: [{ importer: 'js/page.js', target: 'js/helper.js', name: 'oldName' }]
  });
  // The safe way: new names live in a new file, the previous file keeps its exports.
  const safe = new Map([
    ['js/page.js', "import { newName } from './helper-2.js';"],
    ['js/helper.js', 'export function oldName() {}'],
    ['js/helper-2.js', 'export function newName() {}']
  ]);
  assert.deepEqual(compareTrees(previous, safe), { newImporterOldTarget: [], oldImporterNewTarget: [] });
  // Removing a file a previous importer still needs is caught too.
  const removed = new Map([['js/page.js', "import { newName } from './helper-2.js';"], ['js/helper-2.js', 'export function newName() {}']]);
  assert.deepEqual(compareTrees(previous, removed).oldImporterNewTarget, [{ importer: 'js/page.js', target: 'js/helper.js', name: null }]);
});
