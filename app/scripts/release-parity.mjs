#!/usr/bin/env node
// Release parity: one read only operator tool that proves environments match.
// Run it after every database step and before every release. LOCAL OPERATOR
// TOOL: never imported by an HTTP route or scheduled worker.
//
//   node app/scripts/release-parity.mjs schema [--envs=dev,qa,prod] [--allow=FILE] [--pragma-fallback]
//   node app/scripts/release-parity.mjs content --from=REF --to=REF [--allow=FILE]
//   node app/scripts/release-parity.mjs served --env=ENV (--against-env=ENV | --commit=REF)
//       [--site=app|marketing|both] [--allow=FILE] [--paths-from=REF,REF] [--concurrency=N] [--html=strict|report]
//   node app/scripts/release-parity.mjs workers --env=ENV [--commit=REF]
//
// Prints one JSON report on stdout. Exit 0 only when nothing differs beyond
// the allowlist (app/scripts/release-parity-allowlist.json unless --allow
// names another file), 1 when something differs, 2 when the check could not
// complete. The schema command sends only fixed SELECT statements through
// d1Query (the operator's local wrangler authentication, as for the other D1
// scripts here) and prints schema metadata only, never row data. The workers
// command builds each Worker of this checkout without deploying it (wrangler
// deploy --dry-run) and reads the deployed modules with CLOUDFLARE_API_TOKEN;
// it prints module names and hashes only. Usage: docs/release-parity.md.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { d1Query } from './deletion-execution-reconcile.mjs';
import {
  BUILD_CONFIG_FILES, ENVIRONMENTS, ENV_BRANCHES, SITES, SITE_ORIGINS, assertEnvironment, classifyContentChanges,
  compareServed, expectedObservation, hashServedFiles, parityError, parseAllowlist, parseNameStatus, readSchema,
  schemaReport, servedFilesForTree, sha256, siteBuildConfig
} from './lib/release-parity-core.mjs';
import {
  WORKERS, WORKER_SOURCE_PATHS, builtModules, compareWorkerModules, servedModules
} from './lib/worker-parity-core.mjs';
import { CLOUDFLARE_ACCOUNT_ID, runWrangler } from './lib/wrangler-exec.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..');
export const DEFAULT_ALLOWLIST = join(HERE, 'release-parity-allowlist.json');

const COMMANDS = Object.freeze({
  schema: { values: ['envs', 'allow'], flags: ['pragma-fallback'] },
  content: { values: ['from', 'to', 'allow'], flags: [] },
  served: { values: ['env', 'against-env', 'commit', 'site', 'allow', 'paths-from', 'concurrency', 'html'], flags: [] },
  workers: { values: ['env', 'commit'], flags: [] }
});

// Refs reach git as single argv entries (no shell). A leading dash, a range,
// and any brace form (a reflog entry such as HEAD@{1}, or a peel such as
// main^{tree} that names no commit) are refused, so a ref can never become an
// option. Ancestry suffixes such as HEAD~1 and HEAD^2 stay valid.
export function assertRef(ref) {
  if (typeof ref !== 'string' || ref.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/.test(ref) ||
      ref.includes('..')) throw parityError('release_parity_ref_invalid');
  return ref;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = COMMANDS[command];
  if (!spec) throw parityError('release_parity_command_required');
  const raw = {};
  for (const arg of rest) {
    const flag = /^--([a-z-]+)$/.exec(arg);
    const value = /^--([a-z-]+)=(.+)$/.exec(arg);
    const name = flag?.[1] ?? value?.[1];
    const known = flag ? spec.flags.includes(name) : value ? spec.values.includes(name) : false;
    if (!known || Object.hasOwn(raw, name)) throw parityError('release_parity_argument_invalid');
    raw[name] = flag ? true : value[2];
  }
  const options = { command, allow: raw.allow };
  if (command === 'schema') {
    const envs = (raw.envs ?? ENVIRONMENTS.join(',')).split(',');
    if (new Set(envs).size !== envs.length || envs.length < 2) throw parityError('release_parity_envs_invalid');
    envs.forEach(assertEnvironment);
    options.envs = ENVIRONMENTS.filter(env => envs.includes(env));
    options.pragmaFallback = raw['pragma-fallback'] === true;
  } else if (command === 'content') {
    if (!raw.from || !raw.to) throw parityError('release_parity_refs_required');
    options.from = assertRef(raw.from);
    options.to = assertRef(raw.to);
  } else if (command === 'workers') {
    options.env = assertEnvironment(raw.env);
    if (raw.commit) options.commit = assertRef(raw.commit);
  } else {
    options.env = assertEnvironment(raw.env);
    if (Boolean(raw['against-env']) === Boolean(raw.commit)) throw parityError('release_parity_comparison_required');
    if (raw['against-env']) {
      options.againstEnv = assertEnvironment(raw['against-env']);
      if (options.againstEnv === options.env) throw parityError('release_parity_comparison_required');
    } else {
      options.commit = assertRef(raw.commit);
      if (raw['paths-from']) throw parityError('release_parity_argument_invalid');
    }
    options.site = raw.site ?? 'both';
    if (![...SITES, 'both'].includes(options.site)) throw parityError('release_parity_site_invalid');
    options.html = raw.html ?? 'strict';
    if (!['strict', 'report'].includes(options.html)) throw parityError('release_parity_html_mode_invalid');
    options.concurrency = raw.concurrency === undefined ? 6 : Number(raw.concurrency);
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 16) {
      throw parityError('release_parity_concurrency_invalid');
    }
    if (raw['paths-from']) options.pathsFrom = raw['paths-from'].split(',').map(assertRef);
  }
  return options;
}

export function loadAllowlist(path = DEFAULT_ALLOWLIST, { cwd = process.cwd() } = {}) {
  const absolute = resolve(cwd, path);
  let bytes;
  try {
    bytes = readFileSync(absolute);
  } catch {
    throw parityError('release_parity_allowlist_unreadable');
  }
  let json;
  try {
    json = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw parityError('release_parity_allowlist_invalid');
  }
  const inRepo = relative(REPO_ROOT, absolute);
  return {
    parsed: parseAllowlist(json),
    info: { file: inRepo.startsWith('..') ? absolute : inRepo.split(sep).join('/'), sha256: sha256(bytes) }
  };
}

// ---------------------------------------------------------------------- git

function git(args, { cwd = REPO_ROOT, input, buffer = false } = {}) {
  try {
    // Without `encoding` the output stays a Buffer (blob bytes); input is
    // passed as a Buffer so no encoding applies to it either.
    return execFileSync('git', args, {
      cwd, maxBuffer: 512 * 1024 * 1024, ...(buffer ? {} : { encoding: 'utf8' }),
      ...(input === undefined ? {} : { input: Buffer.from(input, 'utf8') }),
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    });
  } catch {
    throw parityError('release_parity_git_failed', { command: args[0] });
  }
}

// A ref as this clone has it. The commit date is reported so that a stale
// local ref (no recent `git fetch`) is visible in every report.
export function resolveRef(ref, { cwd = REPO_ROOT } = {}) {
  assertRef(ref);
  const peel = suffix => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `${ref}^{${suffix}}`], { cwd }).trim();
    } catch {
      throw parityError('release_parity_ref_unknown', { ref });
    }
  };
  const commit = peel('commit');
  return { ref, commit, tree: peel('tree'), committedAt: git(['show', '-s', '--format=%cI', commit], { cwd }).trim() };
}

// Regular files of a commit (symbolic links and submodules are not served).
export function listTree(commit, { cwd = REPO_ROOT } = {}) {
  const entries = [];
  for (const entry of git(['ls-tree', '-r', '-z', '--full-tree', commit], { cwd }).split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, type, object] = entry.slice(0, tab).split(' ');
    if (type === 'blob' && mode !== '120000') entries.push({ path: entry.slice(tab + 1), object });
  }
  return entries;
}

// Blob contents by object id, through one `git cat-file --batch` process.
export function readBlobs(objects, { cwd = REPO_ROOT } = {}) {
  const unique = [...new Set(objects)];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const output = git(['cat-file', '--batch'], { cwd, input: unique.join('\n') + '\n', buffer: true });
  let offset = 0;
  for (const object of unique) {
    const newline = output.indexOf(0x0a, offset);
    const [id, type, size] = output.subarray(offset, newline).toString('utf8').split(' ');
    if (id !== object || type !== 'blob' || !/^\d+$/.test(size)) throw parityError('release_parity_git_output_invalid');
    const start = newline + 1;
    blobs.set(object, output.subarray(start, start + Number(size)));
    offset = start + Number(size) + 1;
  }
  return blobs;
}

// --------------------------------------------------------------- commands

export function runContent(options, { cwd = REPO_ROOT } = {}) {
  const from = resolveRef(options.from, { cwd }), to = resolveRef(options.to, { cwd });
  const base = { command: 'content', from, to, allowlist: options.allowlist.info };
  if (from.tree === to.tree) {
    return { ...base, ok: true, identical: true, counts: { changed: 0, differences: 0, allowed: 0 }, differences: [], allowed: [] };
  }
  const changes = parseNameStatus(git(['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', from.commit, to.commit], { cwd }));
  const { differences, allowed } = classifyContentChanges(changes, options.allowlist.parsed.content);
  return { ...base, ok: differences.length === 0, identical: false,
    counts: { changed: changes.length, differences: differences.length, allowed: allowed.length }, differences, allowed };
}

export async function runSchema(options, { query = d1Query } = {}) {
  const models = {};
  // One environment at a time; each read is a handful of fixed SELECTs.
  for (const env of options.envs) models[env] = await readSchema(env, query, { pragmaFallback: options.pragmaFallback });
  const report = schemaReport({ envs: options.envs, models, allowlist: options.allowlist.parsed });
  return { command: report.command, ok: report.ok, mode: options.pragmaFallback ? 'pragma-fallback' : 'select',
    allowlist: options.allowlist.info, environments: report.environments, counts: report.counts, pairs: report.pairs,
    violations: report.violations, notes: report.notes };
}

// The current page of a served environment, as observations of `files`.
// Reusable by deploy wait scripts together with expectedFilesAtCommit().
export function servedSnapshot({ env, site, files, ...fetchOptions }) {
  return hashServedFiles({ origin: SITE_ORIGINS[site][assertEnvironment(env)], files, ...fetchOptions });
}

// Files a site serves at `ref`, by that commit's own build configuration.
export function servedFilesAt(ref, site, { cwd = REPO_ROOT } = {}) {
  const resolved = resolveRef(ref, { cwd });
  const tree = listTree(resolved.commit, { cwd });
  const objectByPath = new Map(tree.map(entry => [entry.path, entry.object]));
  const configObject = objectByPath.get(BUILD_CONFIG_FILES[site]);
  if (!configObject) throw parityError('release_parity_build_config_unrecognized', { file: BUILD_CONFIG_FILES[site] });
  const config = siteBuildConfig(site, readBlobs([configObject], { cwd }).get(configObject).toString('utf8'));
  return { commit: resolved.commit, committedAt: resolved.committedAt, objectByPath,
    files: servedFilesForTree([...objectByPath.keys()], site, config) };
}

// Files a site serves at `commit`, with their expected observations.
export function expectedFilesAtCommit({ commit, site, cwd = REPO_ROOT }) {
  const { commit: resolved, committedAt, objectByPath, files } = servedFilesAt(commit, site, { cwd });
  const blobs = readBlobs(files.map(file => objectByPath.get(file.path)), { cwd });
  return { commit: resolved, committedAt, files,
    expected: files.map(file => expectedObservation(file, blobs.get(objectByPath.get(file.path)))) };
}

export async function runServed(options, { cwd = REPO_ROOT, fetchImpl, sleep, token } = {}) {
  const sites = options.site === 'both' ? [...SITES] : [options.site];
  const envs = [options.env, options.againstEnv].filter(Boolean);
  const fetchOptions = { concurrency: options.concurrency, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), ...(token ? { token } : {}) };
  const report = { command: 'served', ok: true, env: options.env, against: null, html: options.html,
    allowlist: options.allowlist.info, sites: {}, counts: {} };
  let refs = null;
  if (options.againstEnv) {
    // The union of the files that the branches of both environments serve
    // (or the refs of --paths-from), so a file that only one side's branch
    // has is still requested from both. Every ref must exist in this clone:
    // a missing one would silently shrink the file set. The operator's own
    // branch is not part of it: environments serve only their branches.
    refs = (options.pathsFrom ?? envs.map(env => `origin/${ENV_BRANCHES[env]}`)).map(ref => resolveRef(ref, { cwd }));
    report.against = { env: options.againstEnv };
    report.pathsFrom = refs.map(({ ref, commit, committedAt }) => ({ ref, commit, committedAt }));
  }
  for (const site of sites) {
    let files, left, right;
    if (options.againstEnv) {
      const byUrl = new Map();
      for (const ref of refs) {
        for (const file of servedFilesAt(ref.commit, site, { cwd }).files) if (!byUrl.has(file.url)) byUrl.set(file.url, file);
      }
      files = [...byUrl.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      left = await servedSnapshot({ env: options.env, site, files, ...fetchOptions });
      right = await servedSnapshot({ env: options.againstEnv, site, files, ...fetchOptions });
    } else {
      const expected = expectedFilesAtCommit({ commit: options.commit, site, cwd });
      report.against = { commit: expected.commit, ref: options.commit, committedAt: expected.committedAt };
      files = expected.files;
      left = await servedSnapshot({ env: options.env, site, files, ...fetchOptions });
      right = expected.expected;
    }
    const compared = compareServed({ files, left, right, leftLabel: options.env, rightLabel: options.againstEnv ?? 'commit',
      allowlist: options.allowlist.parsed, envs, html: options.html });
    const origins = { [options.env]: SITE_ORIGINS[site][options.env] };
    if (options.againstEnv) origins[options.againstEnv] = SITE_ORIGINS[site][options.againstEnv];
    report.sites[site] = { origins, ok: compared.ok, counts: compared.counts, differences: compared.differences,
      htmlContentReported: compared.htmlContent, allowed: compared.allowed, errors: compared.errors,
      normalized: compared.normalized };
    report.ok &&= compared.ok;
    for (const [name, value] of Object.entries(compared.counts)) report.counts[name] = (report.counts[name] || 0) + value;
  }
  return report;
}

// ---------------------------------------------------------------- workers

// Builds one Worker exactly as a deploy would bundle it, without uploading
// anything: `--dry-run` makes wrangler stop after writing the modules to
// `--outdir`. Returns [name, bytes] pairs of that directory.
export function buildWorker({ worker, env, cwd = REPO_ROOT, wrangler = runWrangler }) {
  const outdir = mkdtempSync(join(tmpdir(), 'jobhackai-worker-parity-'));
  try {
    wrangler(['deploy', '--dry-run', '--env', worker.sections[env], '--outdir', outdir],
      { cwd: join(cwd, worker.dir), timeout: 180000 });
    return readdirSync(outdir, { withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => [entry.name, readFileSync(join(outdir, entry.name))]);
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

// The modules an environment's Worker serves now: one GET of the script
// content, read only. The token is sent to the Cloudflare API host only and
// is never part of a report or an error.
export async function fetchWorkerModules({ script, token = process.env.CLOUDFLARE_API_TOKEN, fetchImpl = fetch }) {
  if (!token) throw parityError('release_parity_token_required');
  let response;
  try {
    response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script}/content/v2`,
      { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  } catch {
    throw parityError('release_parity_worker_request_failed');
  }
  if (!response.ok) throw parityError('release_parity_worker_request_failed', { status: response.status });
  return servedModules(response.headers.get('content-type'), Buffer.from(await response.arrayBuffer()));
}

// Compares, for one environment, the modules each Worker serves with the
// modules this checkout builds. The checkout is the thing compared, so it
// must hold no uncommitted change to the Worker sources, and with --commit it
// must be that commit.
export async function runWorkers(options, { cwd = REPO_ROOT, build = buildWorker, fetchServed = fetchWorkerModules } = {}) {
  const head = resolveRef('HEAD', { cwd });
  if (options.commit && resolveRef(options.commit, { cwd }).commit !== head.commit) {
    throw parityError('release_parity_checkout_mismatch', { head: head.commit });
  }
  if (git(['status', '--porcelain', '--untracked-files=no', '--', ...WORKER_SOURCE_PATHS], { cwd }).trim()) {
    throw parityError('release_parity_checkout_dirty');
  }
  const report = { command: 'workers', ok: true, env: options.env, commit: head.commit, committedAt: head.committedAt,
    workers: [], counts: { workers: WORKERS.length, identical: 0, different: 0, errors: 0 } };
  for (const worker of WORKERS) {
    const entry = { worker: worker.id, script: worker.scripts[options.env] };
    try {
      const built = builtModules(await build({ worker, env: options.env, cwd }));
      Object.assign(entry, compareWorkerModules(built, await fetchServed({ script: entry.script })));
      report.counts[entry.equal ? 'identical' : 'different'] += 1;
    } catch (error) {
      const known = /^release_parity_|^wrangler_/.test(error?.message || '');
      entry.error = known ? error.message : 'release_parity_worker_failed';
      report.counts.errors += 1;
    }
    report.ok &&= entry.equal === true;
    report.workers.push(entry);
  }
  return report;
}

export async function run(options, dependencies = {}) {
  if (options.command === 'schema') return runSchema(options, dependencies);
  if (options.command === 'content') return runContent(options, dependencies);
  if (options.command === 'workers') return runWorkers(options, dependencies);
  return runServed(options, dependencies);
}

export function exitCode(report) {
  if (report.ok) return 0;
  return report.error || report.counts?.errors ? 2 : 1;
}

export async function main(argv, { stdout = process.stdout, ...dependencies } = {}) {
  let report;
  try {
    const options = parseArgs(argv);
    options.allowlist = loadAllowlist(options.allow ?? DEFAULT_ALLOWLIST);
    report = await run(options, dependencies);
  } catch (error) {
    const known = /^release_parity_|^reconciliation_/.test(error?.message || '');
    report = { ok: false, error: known ? error.message : 'release_parity_failed', ...(known && error.detail ? { detail: error.detail } : {}) };
  }
  stdout.write(JSON.stringify(report, null, 2) + '\n');
  return exitCode(report);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
