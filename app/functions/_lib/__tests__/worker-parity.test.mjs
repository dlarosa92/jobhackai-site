// `release-parity.mjs workers`: the deployed Worker modules against the
// modules this checkout builds. Temporary git repositories, an injected build
// and an in memory fetch: no wrangler, no credentials, no deployed Worker.
// Run: node --test app/functions/_lib/__tests__/worker-parity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  WORKERS, WORKERS_NOT_DEPLOYED, WORKER_ENVIRONMENTS, WORKER_SOURCE_PATHS, builtModules, compareWorkerModules, configScriptNames, moduleHash,
  servedModules
} from '../../../scripts/lib/worker-parity-core.mjs';
import { REPO_ROOT, buildWorker, exitCode, fetchWorkerModules, main, parseArgs, runWorkers } from '../../../scripts/release-parity.mjs';

const CRLF = '\r\n';

function multipart(parts, boundary = 'b0undary') {
  const chunks = [];
  for (const [name, bytes] of parts) {
    chunks.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${name}"${CRLF}Content-Type: application/javascript+module${CRLF}${CRLF}`));
    chunks.push(Buffer.from(bytes), Buffer.from(CRLF));
  }
  chunks.push(Buffer.from(`--${boundary}--${CRLF}`));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-parity-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet', '--initial-branch=work');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(cwd, 'workers', 'one', 'src'), { recursive: true });
  mkdirSync(join(cwd, 'app', 'functions', '_lib'), { recursive: true });
  writeFileSync(join(cwd, 'workers', 'one', 'src', 'index.js'), 'export default {};\n');
  writeFileSync(join(cwd, 'app', 'functions', '_lib', 'shared.js'), 'export const shared = 1;\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'first');
  return { cwd, git };
}

const source = id => Buffer.from(`// ${id}\nexport default {};\n`);
const buildOf = overrides => ({ worker }) => overrides[worker.id] ?? [['index.js', source(worker.id)], ['index.js.map', Buffer.from('{}')], ['README.md', Buffer.from('notes')]];
const servedOf = overrides => async ({ script }) => {
  const worker = WORKERS.find(item => Object.values(item.scripts).includes(script));
  if (overrides[worker.id] instanceof Error) throw overrides[worker.id];
  return new Map(overrides[worker.id] ?? [['index.js', moduleHash(source(worker.id))]]);
};

test('the worker table names what each config deploys, and every worker folder is accounted for', () => {
  for (const worker of WORKERS) {
    const names = configScriptNames(worker.config, readFileSync(join(REPO_ROOT, worker.dir, worker.config), 'utf8'));
    for (const env of WORKER_ENVIRONMENTS) {
      assert.equal(names[worker.sections[env]], worker.scripts[env], `${worker.id} ${env}`);
      assert.match(worker.scripts[env], new RegExp(`-${env}$`));
    }
  }
  const folders = readdirSync(join(REPO_ROOT, 'workers'), { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => `workers/${entry.name}`)
    .filter(dir => ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'].some(file => existsSync(join(REPO_ROOT, dir, file))));
  assert.deepEqual(folders.sort(), [...WORKERS.map(worker => worker.dir), ...WORKERS_NOT_DEPLOYED].sort());
});

// Relative specifiers of static imports, re-exports, side effect imports and
// dynamic imports with a literal specifier.
const IMPORTS = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\1/g;

function importedFiles(entry) {
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    const source = readFileSync(join(REPO_ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const match of source.matchAll(IMPORTS)) {
      const base = resolve(dirname(join(REPO_ROOT, file)), match[2]);
      const found = [base, `${base}.ts`, `${base}.js`, base.replace(/\.js$/, '.ts')].find(candidate => existsSync(candidate) && /\.[cm]?[jt]s$/.test(candidate));
      assert.ok(found, `unresolved import ${match[2]} in ${file}`);
      const target = relative(REPO_ROOT, found).split(sep).join('/');
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen];
}

test('every file a worker imports lies in a folder the uncommitted change check covers', () => {
  let outsideWorkerFolders = 0;
  for (const worker of WORKERS) {
    const config = readFileSync(join(REPO_ROOT, worker.dir, worker.config), 'utf8');
    const main = (/^main\s*=\s*"([^"]+)"/m.exec(config) ?? /"main":\s*"([^"]+)"/.exec(config))?.[1];
    assert.ok(main, `${worker.id} main`);
    const files = importedFiles(`${worker.dir}/${main}`);
    outsideWorkerFolders += files.filter(file => !file.startsWith('workers/')).length;
    assert.deepEqual(files.filter(file => !WORKER_SOURCE_PATHS.some(path => file.startsWith(`${path}/`))), [], worker.id);
  }
  // The walk must really leave the worker folders, or the check proves nothing.
  assert.ok(outsideWorkerFolders > 10);
});

test('config script names are read from both config formats', () => {
  const toml = 'name = "base"\nmain = "src/index.js"\n\n[env.dev]\nname = "w-dev"\nvars = { A = "1" }\n\n[env.dev.vars]\nname = "not this"\n\n[env.production]\n# note\nname = "w-prod"\n';
  assert.deepEqual(configScriptNames('wrangler.toml', toml), { dev: 'w-dev', production: 'w-prod' });
  const jsonc = '{\n  // comment\n  "name": "base",\n  "env": { "qa": { "name": "w-qa" }, "prod": { "name": "w-prod" }, "odd": {} }\n}';
  assert.deepEqual(configScriptNames('wrangler.jsonc', jsonc), { qa: 'w-qa', prod: 'w-prod' });
  assert.throws(() => configScriptNames('wrangler.jsonc', '{'), /release_parity_worker_config_unrecognized/);
});

test('served modules are read byte for byte from the multipart response, and nothing else is accepted', () => {
  const binary = Buffer.from([0, 13, 10, 45, 45, 255, 1]);
  const { contentType, body } = multipart([['index.js', 'export default 1;\r\n--not-a-boundary\r\n'], ['data.bin', binary]]);
  const modules = servedModules(contentType, body);
  assert.deepEqual([...modules.keys()], ['index.js', 'data.bin']);
  assert.equal(modules.get('index.js'), moduleHash(Buffer.from('export default 1;\r\n--not-a-boundary\r\n')));
  assert.equal(modules.get('data.bin'), moduleHash(binary));
  const quoted = multipart([['index.js', 'x']], 'q-1');
  assert.equal(servedModules('multipart/form-data; boundary="q-1"', quoted.body).get('index.js'), moduleHash(Buffer.from('x')));

  const refused = [
    ['application/json', Buffer.from('{"success":false}')],
    [contentType, Buffer.from('no parts here')],
    [contentType, body.subarray(0, body.length - 20)],
    [contentType, multipart([['index.js', 'a'], ['index.js', 'b']]).body],
    [contentType, multipart([]).body],
    [contentType, 'a string']
  ];
  for (const [type, bytes] of refused) assert.throws(() => servedModules(type, bytes), /release_parity_worker_response_unrecognized/);
});

test('built modules leave out source maps and the readme, and an empty build is an error', () => {
  const modules = builtModules([['index.js', Buffer.from('a')], ['index.js.map', Buffer.from('m')], ['README.md', Buffer.from('r')]]);
  assert.deepEqual([...modules], [['index.js', moduleHash(Buffer.from('a'))]]);
  assert.throws(() => builtModules([['index.js.map', Buffer.from('m')]]), /release_parity_worker_build_empty/);
  const compared = compareWorkerModules(new Map([['index.js', 'h1'], ['extra.js', 'h2']]), new Map([['index.js', 'h1']]));
  assert.deepEqual({ equal: compared.equal, different: compared.different }, { equal: false, different: ['extra.js'] });
});

test('workers passes only when every worker serves exactly what the checkout builds', async t => {
  const { cwd, git } = repository(t);
  const options = parseArgs(['workers', '--env=qa']);
  assert.deepEqual(options, { command: 'workers', allow: undefined, env: 'qa' });

  const same = await runWorkers(options, { cwd, build: buildOf({}), fetchServed: servedOf({}) });
  assert.equal(same.ok, true);
  assert.equal(exitCode(same), 0);
  assert.equal(same.commit, git('rev-parse', 'HEAD'));
  assert.deepEqual(same.counts, { workers: WORKERS.length, identical: WORKERS.length, different: 0, errors: 0 });
  assert.deepEqual(same.workers.map(entry => entry.script), WORKERS.map(worker => worker.scripts.qa));

  const stale = await runWorkers(options, { cwd, build: buildOf({}),
    fetchServed: servedOf({ 'retention-cleaner': [['index.js', moduleHash(Buffer.from('an older build'))]] }) });
  assert.equal(exitCode(stale), 1);
  assert.deepEqual(stale.counts, { workers: WORKERS.length, identical: WORKERS.length - 1, different: 1, errors: 0 });
  const entry = stale.workers.find(item => item.worker === 'retention-cleaner');
  assert.deepEqual({ equal: entry.equal, different: entry.different }, { equal: false, different: ['index.js'] });
  assert.notEqual(entry.built['index.js'], entry.served['index.js']);
});

test('a worker that cannot be built or read is an error, by code only, and the others are still compared', async t => {
  const { cwd } = repository(t);
  const secret = 'token-value-that-must-not-appear';
  const report = await runWorkers(parseArgs(['workers', '--env=dev']), { cwd,
    build: ({ worker }) => {
      if (worker.id === 'voice-deadlines') throw new Error(`spawn failed with ${secret}`);
      return buildOf({})({ worker });
    },
    fetchServed: servedOf({ 'analytics-delivery': Object.assign(new Error('release_parity_worker_request_failed'), { detail: { status: 403 } }) }) });
  assert.equal(exitCode(report), 2);
  assert.deepEqual(report.counts, { workers: WORKERS.length, identical: WORKERS.length - 2, different: 0, errors: 2 });
  assert.equal(report.workers.find(item => item.worker === 'voice-deadlines').error, 'release_parity_worker_failed');
  assert.equal(report.workers.find(item => item.worker === 'analytics-delivery').error, 'release_parity_worker_request_failed');
  assert.ok(!JSON.stringify(report).includes(secret));
});

test('the checkout must be the named commit and hold no uncommitted worker source', async t => {
  const { cwd, git } = repository(t);
  const dependencies = { cwd, build: buildOf({}), fetchServed: servedOf({}) };
  const first = git('rev-parse', 'HEAD');
  writeFileSync(join(cwd, 'app', 'functions', '_lib', 'shared.js'), 'export const shared = 2;\n');
  await assert.rejects(runWorkers(parseArgs(['workers', '--env=qa']), dependencies), /release_parity_checkout_dirty/);
  git('commit', '--quiet', '-am', 'second');
  await assert.rejects(runWorkers(parseArgs(['workers', '--env=qa', `--commit=${first}`]), dependencies), /release_parity_checkout_mismatch/);
  assert.equal((await runWorkers(parseArgs(['workers', '--env=qa', '--commit=HEAD']), dependencies)).ok, true);
  for (const path of WORKER_SOURCE_PATHS) {
    mkdirSync(join(cwd, path), { recursive: true });
    writeFileSync(join(cwd, path, 'tracked.js'), 'export const a = 1;\n');
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'third');
  for (const path of WORKER_SOURCE_PATHS) {
    writeFileSync(join(cwd, path, 'tracked.js'), 'export const a = 2;\n');
    await assert.rejects(runWorkers(parseArgs(['workers', '--env=qa']), dependencies), /release_parity_checkout_dirty/, path);
    git('checkout', '--', join(path, 'tracked.js'));
  }
  // Untracked files (node_modules of a worker, for example) do not count.
  writeFileSync(join(cwd, 'workers', 'one', 'untracked.txt'), 'x');
  assert.equal((await runWorkers(parseArgs(['workers', '--env=qa']), dependencies)).ok, true);

  let output = '';
  const code = await main(['workers', '--env=qa', `--commit=${first}`], { stdout: { write: text => { output += text; } }, ...dependencies });
  assert.equal(code, 2);
  assert.equal(JSON.parse(output).error, 'release_parity_checkout_mismatch');
  for (const argv of [['workers'], ['workers', '--env=staging'], ['workers', '--env=qa', '--commit=-x'], ['workers', '--env=qa', '--site=app']]) {
    assert.throws(() => parseArgs(argv), /release_parity_/);
  }
});

test('the build is always a dry run in the worker folder with that environment section', () => {
  const calls = [];
  const worker = WORKERS.find(item => item.id === 'retention-cleaner');
  const files = buildWorker({ worker, env: 'prod', cwd: '/repo', wrangler: (args, settings) => {
    calls.push({ args, settings });
    writeFileSync(join(args[args.indexOf('--outdir') + 1], 'index.js'), 'built');
    mkdirSync(join(args[args.indexOf('--outdir') + 1], 'nested'));
  } });
  assert.equal(calls.length, 1);
  const [{ args, settings }] = calls;
  assert.deepEqual(args.slice(0, 4), ['deploy', '--dry-run', '--env', 'production']);
  assert.equal(settings.cwd, join('/repo', 'workers/retention-cleaner'));
  assert.deepEqual(files.map(([name, bytes]) => [name, bytes.toString()]), [['index.js', 'built']]);
  assert.equal(existsSync(args[args.indexOf('--outdir') + 1]), false);
});

test('the deployed modules are read with one GET to the Cloudflare API, and a refusal carries no token', async () => {
  const token = 'token-value-that-must-not-appear';
  const requests = [];
  const { contentType, body } = multipart([['index.js', 'served']]);
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return new Response(body, { status: 200, headers: { 'content-type': contentType } });
  };
  const modules = await fetchWorkerModules({ script: 'jobhackai-retention-cleaner-qa', token, fetchImpl });
  assert.equal(modules.get('index.js'), moduleHash(Buffer.from('served')));
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/scripts\/jobhackai-retention-cleaner-qa\/content\/v2$/);
  assert.equal(requests[0].init.method, undefined);
  assert.equal(requests[0].init.headers.authorization, `Bearer ${token}`);

  await assert.rejects(fetchWorkerModules({ script: 'x', token: '', fetchImpl }), /release_parity_token_required/);
  const denied = await fetchWorkerModules({ script: 'x', token, fetchImpl: async () => new Response('{"errors":[]}', { status: 403 }) }).catch(error => error);
  assert.equal(denied.message, 'release_parity_worker_request_failed');
  assert.deepEqual(denied.detail, { status: 403 });
  const failed = await fetchWorkerModules({ script: 'x', token, fetchImpl: async () => { throw new Error(`network ${token}`); } }).catch(error => error);
  assert.equal(failed.message, 'release_parity_worker_request_failed');
  assert.ok(!JSON.stringify({ ...failed, message: failed.message }).includes(token));
});
