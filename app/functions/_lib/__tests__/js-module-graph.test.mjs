import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseImports, parseExports, missingImports, references, compareReleases } from '../../../scripts/lib/js-module-graph.mjs';
import { parseArguments, servedPath, compare, format } from '../../../scripts/js-module-compat.mjs';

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

// ---------------------------------------------------------------------------
// Whole site view: pages, script addresses and what a browser may still hold.

const site = entries => new Map(Object.entries(entries));
const clean = { missing: [], newImporterOldTarget: [], oldImporterNewTarget: [], twoAddresses: [], reusedAddress: [],
  alreadyThere: { missing: 0, twoAddresses: 0 } };

test('every way a page or a script asks for a script is read, with the address it is stored under', () => {
  const found = references(site({
    'tool.html': [
      '<script src="js/classic.js?v=1"></script>',
      '<script type="module" src="/js/page.js?v=2" crossorigin="anonymous"></script>',
      '<!-- <script type="module" src="js/commented-out.js"></script> -->',
      '<script src="https://cdn.example/lib.js"></script>',
      '<script type="module">',
      "    import auth, { ready } from './js/auth.js?v=3';",
      "    const lazy = await import('/js/lazy.js');",
      '</script>',
      '<script>',
      "    import { never } from './js/not-a-module-script.js';",
      "    button.onclick = async () => { const late = await import('./js/late.js?v=4'); };",
      '</script>'
    ].join('\n'),
    'auth/action/index.html': '<script type="module" src="/js/action.js"></script>',
    'js/page.js': "import { ready } from './auth.js';\nimport { initializeApp } from 'https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js';\nconst more = await import('./lazy.js?v=9');",
    'js/action.js': "import auth from '/js/auth.js';"
  }));
  assert.deepEqual(found.map(reference => [reference.importer, reference.kind, reference.url, reference.names.join()]), [
    ['tool.html', 'page-classic', 'js/classic.js?v=1', ''],
    ['tool.html', 'page-src', 'js/page.js?v=2', ''],
    ['tool.html', 'page-import', 'js/auth.js?v=3', 'ready,default'],
    ['tool.html', 'page-dynamic', 'js/lazy.js', ''],
    ['tool.html', 'page-dynamic', 'js/late.js?v=4', ''],
    ['auth/action/index.html', 'page-src', 'js/action.js', ''],
    ['js/page.js', 'import', 'js/auth.js', 'ready'],
    ['js/page.js', 'dynamic', 'js/lazy.js?v=9', ''],
    ['js/action.js', 'import', 'js/auth.js', 'default']
  ]);
});

test('a previous script is only a risk while something still asks for the address it was stored under', () => {
  const previous = site({
    'login.html': '<script type="module" src="js/login.js?v=1"></script>',
    'js/login.js': "import auth from './auth.js';",
    'js/auth.js': "import { profile } from './profiles.js';\nexport default {};",
    'js/profiles.js': 'export const profile = 1;'
  });
  // The release removes profiles.js. The page still asks for login.js at the
  // same address, so the previous login.js, and through it the previous
  // auth.js, can still run and ask for the removed file.
  const sameAddresses = site({
    'login.html': '<script type="module" src="js/login.js?v=1"></script>',
    'js/login.js': "import auth from './auth.js';\nexport const changed = true;",
    'js/auth.js': 'export default {};'
  });
  const risky = compareReleases(previous, sameAddresses);
  assert.deepEqual(risky.oldImporterNewTarget, [{ importer: 'js/auth.js', target: 'js/profiles.js', address: 'js/profiles.js', name: null }]);
  assert.deepEqual(risky.reusedAddress.map(item => [item.importer, item.address]), [['login.html', 'js/login.js?v=1'], ['js/login.js', 'js/auth.js']]);

  // Every reference to a changed script gets a new address: nothing from
  // before can run, so nothing is left to check.
  const newAddresses = site({
    'login.html': '<script type="module" src="js/login.js?v=2"></script>',
    'js/login.js': "import auth from './auth.js?v=2';\nexport const changed = true;",
    'js/auth.js': 'export default {};'
  });
  assert.deepEqual(compareReleases(previous, newAddresses), clean);
});

test('a new importer only meets a previous copy at an address the previous release used', () => {
  const previous = site({
    'a.html': '<script type="module" src="js/a.js"></script>',
    'js/a.js': "import { oldName } from './helper.js';",
    'js/helper.js': 'export function oldName() {}'
  });
  const renamed = site({
    'a.html': '<script type="module" src="js/a.js?v=2"></script>',
    'js/a.js': "import { newName } from './helper.js';",
    'js/helper.js': 'export function newName() {}'
  });
  const result = compareReleases(previous, renamed);
  assert.deepEqual(result.newImporterOldTarget, [{ importer: 'js/a.js', target: 'js/helper.js', address: 'js/helper.js', name: 'newName' }]);
  assert.deepEqual(result.oldImporterNewTarget, [], 'the previous a.js is never asked for again');
  const versioned = site({ ...Object.fromEntries(renamed), 'js/a.js': "import { newName } from './helper.js?v=2';" });
  assert.deepEqual(compareReleases(previous, versioned), clean);
});

test('a page that loads one module under two addresses is reported, with what a module script tag imports', () => {
  const previous = site({ 'p.html': '', 'js/auth.js': 'export default {};', 'js/page.js': "import auth from './auth.js';" });
  const doubled = site({
    'p.html': '<script type="module" src="js/auth.js?v=5"></script>\n<script type="module" src="js/page.js?v=5"></script>',
    'js/auth.js': 'export default {};', 'js/page.js': "import auth from './auth.js';"
  });
  assert.deepEqual(compareReleases(previous, doubled).twoAddresses, [{ page: 'p.html', target: 'js/auth.js', addresses: ['js/auth.js', 'js/auth.js?v=5'] }]);
  // import() inside a plain script loads a module too.
  const late = site({
    'p.html': '<script type="module" src="js/auth.js?v=5"></script>\n<script>\n  go.onclick = async () => { await import("./js/auth.js"); };\n</script>',
    'js/auth.js': 'export default {};', 'js/page.js': "import auth from './auth.js';"
  });
  assert.deepEqual(compareReleases(previous, late).twoAddresses, [{ page: 'p.html', target: 'js/auth.js', addresses: ['js/auth.js', 'js/auth.js?v=5'] }]);
  // The same script as a plain tag twice runs twice whatever its address: not this check's business.
  const classic = site({ 'p.html': '<script src="js/auth.js?v=5"></script>\n<script src="js/auth.js?v=6"></script>', 'js/auth.js': 'var a = 1;' });
  assert.deepEqual(compareReleases(previous, classic).twoAddresses, []);
});

test('what the previous release already had is counted apart and does not fail a release', () => {
  const previous = site({
    'old.html': '<script type="module" src="js/gone.js"></script>\n<script type="module" src="js/m.js?v=1"></script>\n<script type="module" src="js/n.js"></script>',
    'js/m.js': 'export const m = 1;', 'js/n.js': "import { m } from './m.js';"
  });
  const next = site({ ...Object.fromEntries(previous), 'new.html': '<script type="module" src="js/also-gone.js"></script>' });
  const result = compareReleases(previous, next);
  assert.deepEqual(result.missing, [{ importer: 'new.html', target: 'js/also-gone.js', address: 'js/also-gone.js', name: null }]);
  assert.deepEqual(result.twoAddresses, []);
  assert.deepEqual(result.alreadyThere, { missing: 1, twoAddresses: 1 });
});

test('the command compares what each site serves at two commits; a commit against itself is clean', () => {
  assert.deepEqual(parseArguments(['--against=origin/main']), { against: 'origin/main', release: 'HEAD', json: false, strict: false });
  assert.deepEqual(parseArguments(['--against=HEAD^1', '--release=abc123', '--strict', '--json']), { against: 'HEAD^1', release: 'abc123', json: true, strict: true });
  for (const bad of [[], ['--against=--upload-pack=x'], ['--against=a..b'], ['--against=main', '--other']]) assert.throws(() => parseArguments(bad));
  assert.equal(servedPath('app', 'app/public/auth/action/index.html'), 'auth/action/index.html');
  assert.equal(servedPath('app', 'js/firebase-auth.js'), 'js/firebase-auth.js');
  assert.equal(servedPath('marketing', 'marketing/js/navigation.js'), 'js/navigation.js');

  const report = compare({ against: 'HEAD', release: 'HEAD', strict: true });
  assert.deepEqual(report.sites.map(entry => entry.site), ['app', 'marketing']);
  for (const entry of report.sites) {
    assert.ok(entry.releaseFiles > 50, `${entry.site} pages and scripts are read`);
    assert.equal(entry.problems, 0);
    assert.deepEqual(entry.reusedAddress, [], 'nothing changed');
  }
  assert.match(format(report), /every pairing links/);
  const lines = format({ against: 'a', release: 'b', strict: false, problems: 3, sites: [{ site: 'app', previousFiles: 1, releaseFiles: 2,
    missing: [{ importer: 'p.html', address: 'js/x.js', name: null }],
    newImporterOldTarget: [{ importer: 'js/a.js', address: 'js/h.js', name: 'n' }],
    oldImporterNewTarget: [{ importer: 'js/b.js', address: 'js/g.js', name: null }],
    twoAddresses: [], reusedAddress: [{ importer: 'q.html', address: 'js/c.js?v=1' }], alreadyThere: { missing: 2, twoAddresses: 0 } }] });
  assert.match(lines, /missing: p\.html asks js\/x\.js: the file is not there/);
  assert.match(lines, /new js\/a\.js with previous js\/h\.js: n is not exported/);
  assert.match(lines, /previous js\/b\.js with new js\/g\.js: the file is not there/);
  assert.match(lines, /reused address \(not counted\): q\.html asks js\/c\.js\?v=1/);
  assert.match(lines, /already in a, not counted: 2 missing, 0 two addresses/);
  assert.match(lines, /3 problem\(s\)/);
});
