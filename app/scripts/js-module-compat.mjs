#!/usr/bin/env node
// Can a browser that still holds scripts from a previous release run this one?
//
//   node app/scripts/js-module-compat.mjs --against=origin/main [--json]
//
// Browsers keep js/*.js for hours while pages are fetched fresh, so right
// after a release a page can pair new copies of some modules with previous
// copies of others. This compares the browser modules at a git ref (what is
// live now) with the working tree (what will be released) and lists every
// import that would not link in such a pairing. Read only: it runs git
// ls-tree and git show, and reads files.
//
// It checks names only. A pairing that links can still behave differently,
// so a release that changes how modules talk to each other also needs the
// script cache lifetime lowered beforehand (see docs/release-script-caching.md).
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { compareTrees } from './lib/js-module-graph.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const DIRECTORIES = ['js', 'marketing/js'];

function parseArguments(argv) {
  const options = { against: null, json: false };
  for (const argument of argv) {
    if (argument === '--json') options.json = true;
    else if (/^--against=[\w./-]+$/.test(argument)) options.against = argument.slice('--against='.length);
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!options.against) throw new Error('usage: js-module-compat.mjs --against=<git ref> [--json]');
  return options;
}

const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function treeAtRef(ref, directory) {
  const files = new Map();
  let names;
  try { names = git('ls-tree', '--name-only', `${ref}:${directory}`).split('\n'); } catch (_) { return files; }
  for (const name of names) if (name.endsWith('.js')) files.set(`${directory}/${name}`, git('show', `${ref}:${directory}/${name}`));
  return files;
}

function workingTree(directory) {
  const files = new Map();
  for (const name of readdirSync(path.join(repoRoot, directory))) {
    if (name.endsWith('.js')) files.set(`${directory}/${name}`, readFileSync(path.join(repoRoot, directory, name), 'utf8'));
  }
  return files;
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const report = { against: options.against, directories: [], problems: 0 };
  for (const directory of DIRECTORIES) {
    const previous = treeAtRef(options.against, directory);
    const next = workingTree(directory);
    const result = compareTrees(previous, next);
    report.directories.push({ directory, previousFiles: previous.size, nextFiles: next.size, ...result });
    report.problems += result.newImporterOldTarget.length + result.oldImporterNewTarget.length;
  }
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    for (const entry of report.directories) {
      console.log(`${entry.directory}: ${entry.previousFiles} files at ${options.against}, ${entry.nextFiles} now`);
      for (const item of entry.newImporterOldTarget) console.log(`  new ${item.importer} with previous ${item.target}: ${item.name} is not exported`);
      for (const item of entry.oldImporterNewTarget) console.log(`  previous ${item.importer} with new ${item.target}: ${item.name ? `${item.name} is not exported` : 'the file is gone'}`);
    }
    console.log(report.problems ? `${report.problems} pairing(s) do not link` : 'every pairing links');
  }
  process.exitCode = report.problems ? 1 : 0;
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 2; }
