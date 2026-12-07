#!/usr/bin/env node
// Can a browser that still holds scripts from a previous release run this one?
//
//   node app/scripts/js-module-compat.mjs --against=origin/main [--release=HEAD] [--strict] [--json]
//
// Browsers keep js/*.js for hours while pages are fetched fresh, so right
// after a release a page can pair new copies of some scripts with previous
// copies of others. This compares what each site serves at two commits: the
// one that is live (--against) and the one to be released (--release, HEAD by
// default). It reads the pages and scripts of both, with the same file list
// the parity tool uses, and lists:
// - missing: a reference in the release to a file or name that is not there;
// - new with previous: a new page or script that asks, at an address the live
//   release also used, for a name the live copy does not export;
// - previous with new: a live script that can still be asked for and imports
//   a file that is gone or a name the new copy does not export;
// - two addresses: a page that loads one module under two addresses, which
//   runs it twice;
// - reused address: a changed script that is still asked for at an address
//   the live release used, so its previous copy may run. Listed always; it
//   only counts as a problem with --strict, which a production release uses.
// A missing reference or a doubled module that the live release already has
// is counted but does not fail the check.
// Read only: it runs git and prints a report.
//
// It checks names only. A pairing that links can still behave differently,
// so a release that changes how modules talk to each other also needs the
// script cache lifetime lowered beforehand (see docs/release-script-caching.md).
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { compareReleases } from './lib/js-module-graph.mjs';
import { assertRef, readBlobs, servedFilesAt } from './release-parity.mjs';

const SITES = ['app', 'marketing'];
const PREFIX = { app: 'app/public/', marketing: 'marketing/' };
const LISTS = ['missing', 'newImporterOldTarget', 'oldImporterNewTarget', 'twoAddresses'];

export function parseArguments(argv) {
  const options = { against: null, release: 'HEAD', json: false, strict: false };
  for (const argument of argv) {
    if (argument === '--json') options.json = true;
    else if (argument === '--strict') options.strict = true;
    else if (argument.startsWith('--against=')) options.against = assertRef(argument.slice('--against='.length));
    else if (argument.startsWith('--release=')) options.release = assertRef(argument.slice('--release='.length));
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!options.against) throw new Error('usage: js-module-compat.mjs --against=<git ref> [--release=<git ref>] [--strict] [--json]');
  return options;
}

// The path a site serves a repository file at, without the leading slash.
export const servedPath = (site, path) => (path.startsWith(PREFIX[site]) ? path.slice(PREFIX[site].length) : path);

// Map of served path -> source, for the pages and scripts a site serves at `ref`.
export function siteSources(ref, site, options = {}) {
  const { commit, objectByPath, files } = servedFilesAt(ref, site, options);
  const wanted = files.filter(file => /\.(?:js|html)$/.test(file.path));
  const blobs = readBlobs(wanted.map(file => objectByPath.get(file.path)), options);
  return { commit, sources: new Map(wanted.map(file => [servedPath(site, file.path), blobs.get(objectByPath.get(file.path)).toString('utf8')])) };
}

export function compare(options, dependencies = {}) {
  const report = { against: options.against, release: options.release, strict: options.strict, sites: [], problems: 0 };
  for (const site of SITES) {
    const previous = siteSources(options.against, site, dependencies), next = siteSources(options.release, site, dependencies);
    const result = compareReleases(previous.sources, next.sources);
    const problems = LISTS.reduce((sum, list) => sum + result[list].length, 0) + (options.strict ? result.reusedAddress.length : 0);
    report.sites.push({ site, previousCommit: previous.commit, releaseCommit: next.commit,
      previousFiles: previous.sources.size, releaseFiles: next.sources.size, problems, ...result });
    report.problems += problems;
  }
  return report;
}

const what = item => (item.name ? `${item.name} is not exported` : 'the file is not there');

export function format(report) {
  const lines = [];
  for (const entry of report.sites) {
    lines.push(`${entry.site}: ${entry.previousFiles} pages and scripts at ${report.against}, ${entry.releaseFiles} at ${report.release}`);
    for (const item of entry.missing) lines.push(`  missing: ${item.importer} asks ${item.address}: ${what(item)}`);
    for (const item of entry.newImporterOldTarget) lines.push(`  new ${item.importer} with previous ${item.address}: ${what(item)}`);
    for (const item of entry.oldImporterNewTarget) lines.push(`  previous ${item.importer} with new ${item.address}: ${what(item)}`);
    for (const item of entry.twoAddresses) lines.push(`  two addresses: ${item.page} loads ${item.target} as ${item.addresses.join(' and ')}`);
    for (const item of entry.reusedAddress) lines.push(`  reused address${report.strict ? '' : ' (not counted)'}: ${item.importer} asks ${item.address}, which changed`);
    const { missing, twoAddresses } = entry.alreadyThere;
    if (missing || twoAddresses) lines.push(`  already in ${report.against}, not counted: ${missing} missing, ${twoAddresses} two addresses`);
  }
  lines.push(report.problems ? `${report.problems} problem(s)` : 'every pairing links, and no page loads a module twice');
  return lines.join('\n');
}

export function main(argv, { stdout = process.stdout, ...dependencies } = {}) {
  const options = parseArguments(argv);
  const report = compare(options, dependencies);
  stdout.write((options.json ? JSON.stringify(report, null, 2) : format(report)) + '\n');
  return report.problems ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
