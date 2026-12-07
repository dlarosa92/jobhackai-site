// Static import and export names of the browser's ES modules (js/*.js).
//
// The site serves these files as they are, with no bundler, so nothing checks
// at build time that a name a page imports is a name the other file exports.
// A missing one stops the whole page's script in the browser. Browsers also
// keep scripts for hours, so for a while after a deploy a page can pair one
// file's new copy with another file's previous copy: see compareReleases.
//
// Comments and strings are not parsed. The patterns only match statements at
// the start of a line, which is how every module here is written.

const NAME = '[A-Za-z_$][\\w$]*';

function names(list) {
  return list.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const [imported, local] = part.split(/\s+as\s+/).map(name => name.trim());
    return { imported, local: local || imported };
  });
}

// [{ specifier, names: ['default', 'a', ...], namespace: boolean }]
export function parseImports(source) {
  const found = [];
  const statement = new RegExp(`^import\\s+([^;'"]*?)\\s+from\\s+['"]([^'"]+)['"]`, 'gm');
  for (const [, clause, specifier] of source.matchAll(statement)) {
    const entry = { specifier, names: [], namespace: /\*\s+as\s+/.test(clause) };
    const braces = clause.match(/\{([^}]*)\}/);
    if (braces) entry.names.push(...names(braces[1]).map(name => name.imported));
    const head = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+\S+/, '').replace(/,/g, ' ').trim();
    if (head) entry.names.push('default');
    found.push(entry);
  }
  return found;
}

// { names: Set, star: boolean } (star: `export * from`, names unknown here)
export function parseExports(source) {
  const exported = new Set();
  let star = false;
  for (const [, name] of source.matchAll(new RegExp(`^export\\s+(?:async\\s+)?function\\s*\\*?\\s*(${NAME})`, 'gm'))) exported.add(name);
  for (const [, name] of source.matchAll(new RegExp(`^export\\s+class\\s+(${NAME})`, 'gm'))) exported.add(name);
  for (const [, list] of source.matchAll(/^export\s+(?:const|let|var)\s+([^=;]+?)\s*(?:=|;|$)/gm)) {
    for (const name of list.split(',')) if (new RegExp(`^${NAME}$`).test(name.trim())) exported.add(name.trim());
  }
  for (const [, list] of source.matchAll(/^export\s*\{([^}]*)\}/gm)) names(list).forEach(name => exported.add(name.local));
  if (/^export\s+default\b/m.test(source)) exported.add('default');
  if (/^export\s*\*\s*from\b/m.test(source)) star = true;
  return { names: exported, star };
}

const relative = specifier => specifier.startsWith('./') || specifier.startsWith('../');

function resolve(from, specifier) {
  const parts = from.split('/').slice(0, -1);
  for (const part of specifier.split('?')[0].split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') parts.pop(); else parts.push(part);
  }
  return parts.join('/');
}

// `files`: Map of path -> source. Returns the imports that name something the
// imported file (in `targets`, default the same tree) does not export.
export function missingImports(files, targets = files) {
  const missing = [];
  for (const [path, source] of files) {
    for (const entry of parseImports(source)) {
      if (!relative(entry.specifier)) continue;
      const target = resolve(path, entry.specifier);
      if (!targets.has(target)) { missing.push({ importer: path, target, name: null }); continue; }
      const exported = parseExports(targets.get(target));
      if (exported.star) continue;
      for (const name of entry.names) if (!exported.names.has(name)) missing.push({ importer: path, target, name });
    }
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Whole site view: pages, script addresses and what a browser may still hold.
//
// A browser keeps a script under its full address, version query included.
// Pages (HTML) are always fetched fresh. So after a release:
// - a previous copy of a script can only run if something still asks for the
//   exact address it was stored under;
// - a new importer can only meet a previous copy of what it imports if it asks
//   for an address the previous release also used.
// Changing the version query on every reference to a changed script therefore
// removes that script from the mixed state altogether.
//
// `files`: Map of repository path -> source, for the .js and .html files one
// host serves. `root`: the repository directory that host serves as '/'
// ('' for the app, 'marketing/' for the marketing site). `served(path)` maps a
// repository path to the path it is served at, for relative references.

const external = specifier => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(specifier);

function locate(importer, specifier, root, served) {
  if (external(specifier)) return null;
  const [withoutHash] = specifier.split('#');
  const [pathPart, ...queryParts] = withoutHash.split('?');
  const query = queryParts.length ? '?' + queryParts.join('?') : '';
  let path;
  if (pathPart.startsWith('/')) path = root + pathPart.slice(1);
  else path = root + resolve(served(importer).slice(root.length), pathPart);
  return { path, url: path + query };
}

// Comments are removed first, so a script tag that is commented out is not read.
function htmlScripts(source) {
  const scripts = [];
  for (const [, attributes, body] of source.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const module = /\btype\s*=\s*["']?module\b/i.test(attributes);
    const src = attributes.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (src) scripts.push({ src: src[1] ?? src[2] ?? src[3], module });
    else scripts.push({ body, module });
  }
  return scripts;
}

const dynamicImports = source => [...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1]);
// Inline module code is indented; the statement patterns expect line starts.
const unindent = source => source.replace(/^[ \t]+/gm, '');

// Every script address a file asks for:
// [{ importer, kind, path, url, names, namespace }]
// kind: 'import' | 'dynamic' | 'page-src' | 'page-classic' | 'page-import' | 'page-dynamic'
// ('page-classic': a script tag that is not a module.)
export function references(files, { root = '', served = path => path } = {}) {
  const found = [];
  const add = (importer, kind, specifier, names = [], namespace = false) => {
    const bare = !specifier.startsWith('.') && !specifier.startsWith('/') && !external(specifier);
    if (bare && !kind.startsWith('page-')) return; // An import map name, not a file.
    const target = locate(importer, bare ? './' + specifier : specifier, root, served);
    if (target && target.path.endsWith('.js')) found.push({ importer, kind, ...target, names, namespace });
  };
  for (const [path, source] of files) {
    if (path.endsWith('.js')) {
      for (const entry of parseImports(source)) add(path, 'import', entry.specifier, entry.names, entry.namespace);
      for (const specifier of dynamicImports(source)) add(path, 'dynamic', specifier);
    } else if (path.endsWith('.html')) {
      for (const script of htmlScripts(source)) {
        if (script.src) { add(path, script.module ? 'page-src' : 'page-classic', script.src); continue; }
        const body = unindent(script.body);
        // A script that is not a module cannot import by statement, but it can call import().
        if (script.module) for (const entry of parseImports(body)) add(path, 'page-import', entry.specifier, entry.names, entry.namespace);
        for (const specifier of dynamicImports(body)) add(path, 'page-dynamic', specifier);
      }
    }
  }
  return found;
}

function unexported(reference, targets) {
  if (!targets.has(reference.path)) return [null];
  const exported = parseExports(targets.get(reference.path));
  if (exported.star) return [];
  return reference.names.filter(name => !exported.names.has(name));
}

// What can go wrong when `next` replaces `previous` on a host whose browsers
// still hold scripts from `previous`. Each list is empty when all is well.
// - missing: in the new release alone, a reference to a file that is not
//   there or to a name it does not export.
// - newImporterOldTarget: a new page or script asks, at an address the
//   previous release also used, for a name the previous copy does not export.
// - oldImporterNewTarget: a previous script that can still be asked for
//   imports a file that is gone, or a name the new copy does not export.
// - twoAddresses: one page loads the same module under two addresses, which
//   runs it twice with separate state.
// - reusedAddress: a script whose content changed is asked for at an address
//   the previous release also used, so a browser may run its previous copy.
//   When this list is empty no previous copy of a changed script ever runs:
//   pages are fresh, and whatever still runs from before is unchanged and
//   asks for the same addresses as its new copy.
// `missing` and `twoAddresses` describe the new release alone; entries the
// previous release already had are returned under `alreadyThere` instead.
export function compareReleases(previous, next, options = {}) {
  const previousReferences = references(previous, options), nextReferences = references(next, options);
  const previousAddresses = new Set(previousReferences.map(reference => reference.url));
  const describe = (reference, name) => ({ importer: reference.importer, target: reference.path, address: reference.url, name });

  const key = item => JSON.stringify(item);
  const missingIn = (files, list) => list.flatMap(reference => unexported(reference, files).map(name => describe(reference, name)));
  const missingBefore = new Set(missingIn(previous, previousReferences).map(key));
  const allMissing = missingIn(next, nextReferences);
  const missing = allMissing.filter(item => !missingBefore.has(key(item)));

  const newImporterOldTarget = [];
  for (const reference of nextReferences) {
    if (!previousAddresses.has(reference.url) || !previous.has(reference.path) || !next.has(reference.path)) continue;
    for (const name of unexported(reference, previous)) newImporterOldTarget.push(describe(reference, name));
  }

  // Addresses the new release can ask for: its own, plus those asked for by
  // previous scripts that can themselves still be asked for.
  const requestable = new Set(nextReferences.map(reference => reference.url));
  const held = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const reference of previousReferences) {
      // A previous copy of reference.path is held if its address is still asked for.
      if (!previous.has(reference.path) || held.has(reference.path) || !requestable.has(reference.url)) continue;
      held.add(reference.path);
      grew = true;
      for (const inner of previousReferences) if (inner.importer === reference.path) requestable.add(inner.url);
    }
  }
  const oldImporterNewTarget = [];
  for (const reference of previousReferences) {
    if (!reference.importer.endsWith('.js') || !held.has(reference.importer)) continue;
    for (const name of unexported(reference, next)) oldImporterNewTarget.push(describe(reference, name));
  }

  const twoBefore = new Set(pagesWithTwoAddresses(previous, previousReferences).map(key));
  const allTwo = pagesWithTwoAddresses(next, nextReferences);
  const twoAddresses = allTwo.filter(item => !twoBefore.has(key(item)));

  const reusedAddress = nextReferences
    .filter(reference => previous.has(reference.path) && next.has(reference.path)
      && previous.get(reference.path) !== next.get(reference.path) && previousAddresses.has(reference.url))
    .map(reference => ({ importer: reference.importer, target: reference.path, address: reference.url }));

  return { missing, newImporterOldTarget, oldImporterNewTarget, twoAddresses, reusedAddress,
    alreadyThere: { missing: allMissing.length - missing.length, twoAddresses: allTwo.length - twoAddresses.length } };
}

// A script tag that is not a module runs once per tag whatever its address,
// so only module addresses are compared; what such a script imports still counts.
function pagesWithTwoAddresses(files, list) {
  const found = [];
  const byImporter = new Map();
  for (const reference of list) byImporter.set(reference.importer, [...(byImporter.get(reference.importer) || []), reference]);
  for (const page of [...files.keys()].filter(path => path.endsWith('.html'))) {
    const addresses = new Map(); // path -> Set of addresses
    const queue = [...(byImporter.get(page) || [])];
    const seen = new Set();
    while (queue.length) {
      const reference = queue.shift();
      if (seen.has(reference.kind + reference.url)) continue;
      seen.add(reference.kind + reference.url);
      if (reference.kind !== 'page-classic') addresses.set(reference.path, (addresses.get(reference.path) || new Set()).add(reference.url));
      queue.push(...(byImporter.get(reference.path) || []));
    }
    for (const [path, urls] of addresses) if (urls.size > 1) found.push({ page, target: path, addresses: [...urls].sort() });
  }
  return found;
}
