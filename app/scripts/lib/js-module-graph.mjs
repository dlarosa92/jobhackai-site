// Static import and export names of the browser's ES modules (js/*.js).
//
// The site serves these files as they are, with no bundler, so nothing checks
// at build time that a name a page imports is a name the other file exports.
// A missing one stops the whole page's script in the browser. Browsers also
// keep scripts for hours, so for a while after a deploy a page can pair one
// file's new copy with another file's previous copy: see compareTrees.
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

// A browser that still holds the previous copy of some files pairs them with
// new copies of others. Both pairings have to link:
// - a previous importer with the new copy of what it imports;
// - a new importer with the previous copy of what it imports (when that file
//   already existed: a file under a new name is never held from before).
export function compareTrees(previous, next) {
  const held = new Map([...previous].filter(([path]) => next.has(path)));
  const newImporterOldTarget = missingImports(next, new Map([...next].map(([path, source]) => [path, previous.get(path) ?? source])))
    .filter(item => previous.has(item.target));
  const oldImporterNewTarget = missingImports(held, next);
  return { newImporterOldTarget, oldImporterNewTarget };
}
