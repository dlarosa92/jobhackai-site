// Pinned, quiet wrangler for operator scripts (app/scripts/lib/wrangler-exec.mjs
// and app/scripts/lib/wrangler-env.sh). No network and no real wrangler: a
// fake `npx` on PATH records what it was given.
// Run: node --test app/functions/_lib/__tests__/wrangler-exec.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WRANGLER_VERSION, WRANGLER_PACKAGE, CLOUDFLARE_ACCOUNT_ID, QUIET_ENV,
  WranglerError, wranglerEnv, runWrangler, resolveDatabaseId, d1Execute
} from '../../../scripts/lib/wrangler-exec.mjs';
import { d1Query } from '../../../scripts/deletion-execution-reconcile.mjs';
import { TARGETS } from '../../../scripts/lib/deletion-execution-reconcile-core.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SHELL_HELPER = join(ROOT, 'app/scripts/lib/wrangler-env.sh');
const SQL = "SELECT email FROM users WHERE auth_id = 'fixture-sql-marker'";
const ROWS = '{"email":"fixture-row-marker"}';
const posix = process.platform !== 'win32';

// Everything a failure must never reveal.
function assertHygienic(error, secrets) {
  const surfaces = [error.message, String(error), error.stack, JSON.stringify(error),
    ...Object.getOwnPropertyNames(error).map(name => String(error[name]))];
  for (const secret of secrets) for (const surface of surfaces) {
    assert.ok(!String(surface).includes(secret), `error must not reveal ${secret}`);
  }
  assert.equal(error.cause, undefined);
}

// Fake npx: appends one JSON record per call, then behaves per scenario.
const FAKE_NPX = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
let logDirMode = null;
try { logDirMode = fs.statSync(env.WRANGLER_LOG_PATH).mode & 0o777; } catch {}
const picked = Object.fromEntries(Object.entries(env).filter(([key]) => /^(WRANGLER_|npm_config_|NPM_CONFIG_|CLOUDFLARE_|FIXTURE_)/.test(key)));
fs.appendFileSync(env.FAKE_NPX_LOG, JSON.stringify({ args, cwd: process.cwd(), env: picked, logDirMode }) + '\\n');
const scenario = env.FAKE_NPX_SCENARIO || 'ok';
if (scenario === 'fail') {
  process.stdout.write(String(env.FAKE_NPX_MARKER) + '\\n');
  process.stderr.write('wrangler exploded\\n');
  process.exit(1);
}
if (scenario === 'auth') {
  process.stderr.write('A request to the Cloudflare API failed.\\n  Authentication error [code: 10000]\\n');
  process.exit(1);
}
// As wrangler 4.135.0 does (wrangler-dist/cli.js): \`kv:key\` is no longer a
// command, and a kv command without --remote writes or reads local storage
// and still exits 0.
if (args[2] === 'kv:key') {
  process.stderr.write('Unknown arguments: kv:key\\n');
  process.exit(1);
}
if (args[2] === 'kv' && !args.includes('--remote') && !args.includes('--local')) {
  process.stdout.write('Resource location: local\\n');
  process.exit(0);
}
const at = args.indexOf('--command');
const inline = args.find(arg => arg.startsWith('--command='));
const command = inline ? inline.slice(10) : at >= 0 ? args[at + 1] : null;
if (scenario === 'sleep') {
  setTimeout(() => {}, 30000);
} else if (scenario === 'stdin') {
  process.stdout.write('stdin:' + fs.readFileSync(0, 'utf8'));
} else if (scenario === 'resume' && command !== null) {
  // check-resume-length reads a { success, results } object.
  const results = / FROM users /.test(command) ? [{ id: 7, email: null, created_at: 'fixture-created' }]
    : /FROM resume_sessions/.test(command) ? [{ id: 1, user_id: 7, created_at: 'fixture-created', raw_text_location: 'resume:fixture-resume' }] : [];
  process.stdout.write(JSON.stringify({ success: true, results }));
} else {
  if (args.includes('--json') && command !== null) {
    const results = /^PRAGMA table_info\\(users\\)/.test(command) ? [{ name: 'id' }, { name: 'current_period_start' }] : [];
    process.stdout.write(JSON.stringify([{ results, success: true, meta: {} }]));
  } else {
    process.stdout.write('ok\\n');
  }
}
`;

// The runner's shell may export WRANGLER_* or npm_config_* settings (npm run
// exports its own config; an operator may have sourced wrangler-env.sh). The
// assertions below describe what the helper does to a known environment, so
// every child starts from process.env without any spelling of those keys.
function hermeticEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WRANGLER_|npm_config_)/i.test(key)));
}

function fakeNpx(t, scenario = 'ok', extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-exec-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  writeFileSync(join(bin, 'npx'), FAKE_NPX);
  chmodSync(join(bin, 'npx'), 0o755);
  const log = join(dir, 'calls.jsonl');
  writeFileSync(log, '');
  const env = {
    ...hermeticEnv(),
    PATH: bin + delimiter + process.env.PATH,
    FAKE_NPX_LOG: log,
    FAKE_NPX_SCENARIO: scenario,
    FAKE_NPX_MARKER: ROWS,
    // Hostile inherited settings the helper must override or drop.
    WRANGLER_WRITE_LOGS: 'true',
    WRANGLER_LOG: 'debug',
    NPM_CONFIG_LOGS_MAX: '10',
    WRANGLER_OUTPUT_FILE_PATH: join(dir, 'should-not-exist.json'),
    // Operator credentials pass through untouched (fixtures, not real).
    CLOUDFLARE_API_TOKEN: 'fixture-token-not-real',
    CLOUDFLARE_ACCOUNT_ID: 'fixture-account',
    FIXTURE_PASSTHROUGH: 'kept',
    ...extra
  };
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { dir, env, calls };
}

function assertQuietChildEnv(record) {
  for (const [key, value] of Object.entries(QUIET_ENV)) assert.equal(record.env[key], value, key);
  assert.equal(record.env.NPM_CONFIG_LOGS_MAX, undefined, 'an uppercase npm_config spelling must not reach npx');
  assert.equal(record.env.WRANGLER_OUTPUT_FILE_PATH, undefined);
  assert.equal(record.env.CLOUDFLARE_API_TOKEN, 'fixture-token-not-real');
  assert.equal(record.env.CLOUDFLARE_ACCOUNT_ID, 'fixture-account');
  assert.equal(record.env.FIXTURE_PASSTHROUGH, 'kept');
  assert.ok(record.env.WRANGLER_LOG_PATH, 'a private log path is set per call');
  assert.equal(record.env.npm_config_logs_dir, record.env.WRANGLER_LOG_PATH);
  assert.equal(record.logDirMode, 0o700, 'the per call log directory is private while wrangler runs');
  assert.equal(existsSync(record.env.WRANGLER_LOG_PATH), false, 'the per call log directory is removed afterwards');
}

test('the pinned version is 4.135.0 and the package spec follows it', () => {
  assert.equal(WRANGLER_VERSION, '4.135.0');
  assert.equal(WRANGLER_PACKAGE, 'wrangler@4.135.0');
  assert.equal(CLOUDFLARE_ACCOUNT_ID, 'fabf4409ef32f8c64354a1a099bef2a2');
});

test('the environment starts from process.env and forces the log switches', () => {
  process.env.FIXTURE_FROM_PROCESS = 'present';
  try {
    const env = wranglerEnv();
    assert.equal(env.FIXTURE_FROM_PROCESS, 'present');
    assert.equal(env.PATH, process.env.PATH);
  } finally { delete process.env.FIXTURE_FROM_PROCESS; }
  const base = {
    PATH: '/fixture/bin', HOME: '/fixture/home', CLOUDFLARE_API_TOKEN: 'fixture-token-not-real', CLOUDFLARE_ACCOUNT_ID: 'fixture-account',
    WRANGLER_WRITE_LOGS: 'true', WRANGLER_LOG: 'debug', WRANGLER_LOG_SANITIZE: 'false', WRANGLER_SEND_METRICS: 'true',
    npm_config_logs_max: '10', NPM_CONFIG_LOGS_MAX: '10', Npm_Config_LogLevel: 'silly', npm_config_registry: 'https://registry.fixture.test/',
    WRANGLER_OUTPUT_FILE_PATH: '/fixture/out.json', WRANGLER_OUTPUT_FILE_DIRECTORY: '/fixture/out'
  };
  const snapshot = JSON.stringify(base);
  const env = wranglerEnv(base, { logDir: '/fixture/private-logs' });
  assert.equal(JSON.stringify(base), snapshot, 'the base environment is not mutated');
  for (const [key, value] of Object.entries(QUIET_ENV)) assert.equal(env[key], value, key);
  assert.equal(env.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(env.npm_config_logs_max, '0');
  assert.equal(env.WRANGLER_LOG_PATH, '/fixture/private-logs');
  assert.equal(env.npm_config_logs_dir, '/fixture/private-logs');
  for (const key of ['NPM_CONFIG_LOGS_MAX', 'Npm_Config_LogLevel', 'WRANGLER_OUTPUT_FILE_PATH', 'WRANGLER_OUTPUT_FILE_DIRECTORY']) {
    assert.equal(Object.hasOwn(env, key), false, key);
  }
  assert.equal(Object.keys(env).filter(key => key.toLowerCase() === 'npm_config_logs_max').length, 1);
  for (const key of ['PATH', 'HOME', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'npm_config_registry']) assert.equal(env[key], base[key], key);
});

test('runWrangler passes an argv array to npx without a shell and returns stdout', () => {
  let seen;
  const out = runWrangler(['d1', 'execute', 'DB', '--command', SQL], {
    env: { PATH: '/fixture/bin', CLOUDFLARE_API_TOKEN: 'fixture-token-not-real' },
    execute: (command, args, options) => {
      seen = { command, args, options, logDirMode: statSync(options.env.WRANGLER_LOG_PATH).mode & 0o777 };
      return 'stdout text';
    }
  });
  assert.equal(out, 'stdout text');
  assert.equal(seen.command, 'npx');
  assert.deepEqual(seen.args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'DB', '--command', SQL]);
  assert.equal(seen.options.shell, false);
  assert.deepEqual(seen.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(seen.options.encoding, 'utf8');
  assert.equal(Object.hasOwn(seen.options, 'timeout'), false, 'no timeout unless a caller sets one');
  assert.equal(Object.hasOwn(seen.options, 'cwd'), false);
  assert.equal(seen.options.env.CLOUDFLARE_API_TOKEN, 'fixture-token-not-real');
  assert.equal(seen.options.env.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(seen.logDirMode, 0o700);
  assert.equal(existsSync(seen.options.env.WRANGLER_LOG_PATH), false);

  runWrangler(['whoami'], { cwd: '/fixture/cwd', stdin: 'inherit', stdout: 'inherit', stderr: 'ignore', timeout: 1234, maxBuffer: 99,
    execute: (command, args, options) => { seen = options; return null; } });
  assert.deepEqual(seen.stdio, ['inherit', 'inherit', 'ignore']);
  assert.equal(seen.cwd, '/fixture/cwd');
  assert.equal(seen.timeout, 1234);
  assert.equal(seen.maxBuffer, 99);
});

test('runWrangler refuses malformed argv before spawning anything', () => {
  for (const args of [undefined, 'd1 execute', [], ['d1', 7], ['d1', 'a\0b']]) {
    let called = false;
    assert.throws(() => runWrangler(args, { execute: () => { called = true; } }),
      error => error instanceof WranglerError && error.message === 'wrangler_arguments_invalid');
    assert.equal(called, false);
  }
});

test('failures become fixed codes that never carry stdout, stderr, argv or SQL', () => {
  const failing = fields => () => {
    throw Object.assign(new Error(`Command failed: npx --yes wrangler@4.135.0 d1 execute DB --command ${SQL}\n${ROWS}`),
      { stdout: ROWS, stderr: `near "${SQL}": syntax error`, ...fields });
  };
  const cases = [
    [{}, 'wrangler_failed'],
    [{ status: 1, stderr: 'Authentication error [code: 10000]' }, 'wrangler_auth_failed'],
    [{ status: 1, stdout: '{"error":{"text":"A request to the Cloudflare API failed.","notes":[{"text":"Invalid access token [code: 9109]"}]}}' }, 'wrangler_auth_failed'],
    [{ status: 1, stderr: "In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN environment variable" }, 'wrangler_auth_failed'],
    [{ code: 'ETIMEDOUT', signal: 'SIGTERM' }, 'wrangler_timeout'],
    [{ code: 'ENOENT' }, 'wrangler_unavailable'],
    [{ code: 'ENOBUFS' }, 'wrangler_output_too_large']
  ];
  for (const [fields, code] of cases) {
    assert.throws(() => runWrangler(['d1', 'execute', 'DB', '--command', SQL], { execute: failing(fields) }), error => {
      assert.ok(error instanceof WranglerError);
      assert.equal(error.message, code);
      assert.equal(error.code, code);
      assertHygienic(error, [SQL, 'fixture-sql-marker', 'fixture-row-marker', 'Command failed', '--command', 'Authentication error']);
      return true;
    });
  }
});

test('a real child process receives the argv verbatim, with no shell, and the quiet environment', { skip: !posix }, t => {
  const fake = fakeNpx(t);
  const sentinel = join(fake.dir, 'shell-ran');
  const hostile = [`$(touch ${sentinel})`, `; touch ${sentinel}`, `\`touch ${sentinel}\``, '"double" \'single\'', 'a b', '*', SQL];
  const out = runWrangler(['d1', 'execute', 'DB', ...hostile], { env: fake.env });
  assert.equal(out, 'ok\n');
  const [record] = fake.calls();
  assert.deepEqual(record.args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'DB', ...hostile]);
  assert.equal(existsSync(sentinel), false, 'no shell interpreted the arguments');
  assertQuietChildEnv(record);
  assert.equal(existsSync(join(fake.dir, 'should-not-exist.json')), false);
});

test('a real failing, unauthenticated or hung child yields only a fixed code', { skip: !posix }, t => {
  for (const [scenario, code, timeout] of [['fail', 'wrangler_failed'], ['auth', 'wrangler_auth_failed'], ['sleep', 'wrangler_timeout', 500]]) {
    const fake = fakeNpx(t, scenario);
    assert.throws(() => runWrangler(['d1', 'execute', 'DB', '--command', SQL], { env: fake.env, timeout }), error => {
      assert.equal(error.message, code);
      assertHygienic(error, [SQL, 'fixture-sql-marker', 'fixture-row-marker', 'wrangler exploded', 'Authentication error']);
      return true;
    });
    assertQuietChildEnv(fake.calls()[0]);
  }
});

test('stdin reaches wrangler only when a caller opts in', { skip: !posix }, t => {
  const fake = fakeNpx(t, 'stdin');
  assert.equal(runWrangler(['pages', 'secret', 'put', 'X'], { env: fake.env }), 'stdin:');
  const out = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { runWrangler } from ${JSON.stringify(new URL('../../../scripts/lib/wrangler-exec.mjs', import.meta.url).href)};
     process.stdout.write(runWrangler(['pages', 'secret', 'put', 'X'], { stdin: 'inherit' }));`],
  { env: fake.env, input: 'piped-value', encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, 'stdin:piped-value');
});

test('d1Execute pins account and database in a private temporary config and returns rows', () => {
  let configPath, configMode, seen;
  const rows = d1Execute('qa', SQL, { execute: (command, args, options) => {
    seen = { command, args, options };
    configPath = args[args.indexOf('--config') + 1];
    configMode = statSync(configPath).mode & 0o777;
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(config.account_id, CLOUDFLARE_ACCOUNT_ID);
    assert.deepEqual(config.d1_databases, [{ binding: 'RECOVERY_DB', database_name: 'reconciliation-target', database_id: TARGETS.qa }]);
    return JSON.stringify([{ success: true, results: [{ probe: 1 }] }]);
  } });
  assert.deepEqual(rows, [{ probe: 1 }]);
  assert.equal(seen.command, 'npx');
  assert.deepEqual(seen.args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'RECOVERY_DB', '--remote', '--json', '--config', configPath, '--command', SQL]);
  assert.equal(seen.args.includes('--file'), false);
  assert.equal(seen.options.timeout, 60000);
  assert.equal(seen.options.maxBuffer, 2 * 1024 * 1024);
  assert.equal(seen.options.env.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(configMode, 0o600);
  assert.equal(existsSync(configPath), false, 'the temporary config is removed');

  // A database id selects the same target; anything else is refused unspawned.
  assert.equal(resolveDatabaseId(TARGETS.prod), TARGETS.prod);
  assert.equal(resolveDatabaseId('dev'), TARGETS.dev);
  for (const target of ['staging', '00000000-0000-0000-0000-000000000000', undefined, 'constructor', '__proto__']) {
    assert.throws(() => d1Execute(target, SQL, { execute: () => assert.fail('must not spawn') }), { message: 'wrangler_database_invalid' });
  }
  for (const sql of ['', '   ', undefined, 7]) {
    assert.throws(() => d1Execute('dev', sql, { execute: () => assert.fail('must not spawn') }), { message: 'wrangler_arguments_invalid' });
  }
});

test('d1Execute rejects malformed output without echoing it', () => {
  for (const output of ['{not json ' + ROWS, JSON.stringify([{ success: false, results: [JSON.parse(ROWS)] }]),
    JSON.stringify([{ success: true, results: [] }, { success: true, results: [] }]), JSON.stringify({ results: [JSON.parse(ROWS)] }), null]) {
    assert.throws(() => d1Execute('dev', SQL, { execute: () => output }), error => {
      assert.equal(error.message, 'wrangler_output_invalid');
      assertHygienic(error, [SQL, 'fixture-row-marker']);
      return true;
    });
  }
});

test('d1Query keeps its name, signature, synchronous return shape and error contract', () => {
  assert.equal(d1Query.length, 2);
  let seen;
  const result = d1Query('dev', SQL, { execute: (command, args, options) => {
    seen = { command, args, options };
    return JSON.stringify([{ success: true, results: [{ n: 1 }] }]);
  } });
  assert.ok(Array.isArray(result), 'returns rows directly, not a promise');
  assert.deepEqual(result, [{ n: 1 }]);
  assert.equal(seen.command, 'npx');
  assert.deepEqual(seen.args.slice(0, 7), ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'RECOVERY_DB', '--remote', '--json']);
  assert.equal(seen.args[seen.args.indexOf('--command') + 1], SQL);
  assert.deepEqual(seen.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(seen.options.timeout, 60000);
  assert.equal(seen.options.maxBuffer, 2 * 1024 * 1024);
  for (const [key, value] of Object.entries(QUIET_ENV)) assert.equal(seen.options.env[key], value, key);

  // An unknown environment is refused before any spawn, as before.
  assert.throws(() => d1Query('staging', SQL, { execute: () => assert.fail('must not spawn') }), { message: 'reconciliation_environment_required' });
  // Every transport failure keeps the one fixed message.
  const failures = [
    () => { throw Object.assign(new Error(`Command failed ${SQL}`), { stdout: ROWS, stderr: 'Authentication error [code: 10000]' }); },
    () => { throw Object.assign(new Error('spawnSync npx ETIMEDOUT'), { code: 'ETIMEDOUT' }); },
    () => `{"partial": ${ROWS}`,
    () => JSON.stringify([{ success: false, results: [] }])
  ];
  for (const execute of failures) {
    assert.throws(() => d1Query('qa', SQL, { execute }), error => {
      assert.equal(error.message, 'reconciliation_database_request_failed');
      assertHygienic(error, [SQL, 'fixture-row-marker', 'Authentication error']);
      return true;
    });
  }
});

test('billing-reconcile runs every wrangler call pinned and quiet, and fails with a fixed code', { skip: !posix }, t => {
  const script = join(ROOT, 'app/scripts/billing-reconcile.mjs');
  const ok = fakeNpx(t);
  const run = spawnSync(process.execPath, [script, '--verify', '--env=dev'], { cwd: ROOT, env: ok.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /"readyForUniqueIndex": true/);
  const calls = ok.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'jobhackai-dev-db', '--remote', '--json', '--command=PRAGMA table_info(users)']);
  assert.deepEqual(calls[1].args.slice(0, 7), ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'jobhackai-dev-db', '--remote', '--json']);
  assert.match(calls[1].args[7], /^--command=SELECT id, auth_id, plan/);
  for (const call of calls) { assertQuietChildEnv(call); assert.equal(call.cwd, ROOT.replace(/\/$/, '')); }

  const bad = fakeNpx(t, 'fail');
  const failed = spawnSync(process.execPath, [script, '--verify', '--env=dev'], { cwd: ROOT, env: bad.env, encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /billing-reconcile failed: wrangler_failed/);
  for (const secret of ['fixture-row-marker', 'PRAGMA', 'npx', 'wrangler@']) {
    assert.ok(!(failed.stdout + failed.stderr).includes(secret), `output must not reveal ${secret}`);
  }
});

test('check-resume-length runs the pinned wrangler with argv arrays and fails with a fixed code', { skip: !posix }, t => {
  const resume = fakeNpx(t, 'fail');
  const checked = spawnSync(process.execPath, [join(ROOT, 'app/scripts/check-resume-length.js'), 'fixture-uid', 'dev'], { env: resume.env, encoding: 'utf8' });
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /Error: wrangler_failed/);
  assert.ok(!(checked.stdout + checked.stderr).includes('fixture-row-marker'));
  const [lookup] = resume.calls();
  assert.deepEqual(lookup.args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', TARGETS.dev, '--command',
    "SELECT id, auth_id, email, created_at FROM users WHERE auth_id = 'fixture-uid' LIMIT 1", '--json']);
  assert.equal(lookup.cwd, resolve(ROOT, '..'), 'same working directory as before the migration');
  assertQuietChildEnv(lookup);
});

// The migration changes how wrangler is launched, never the arguments. Both
// scripts keep their `kv:key` spelling, which wrangler 4 rejects, so they fail
// loudly as they already did before the pin. Respelling it `kv key` without
// --remote made wrangler 4.135.0 write the dictionary to local storage and
// the loader report success while the remote namespace stayed empty.
test('the kv callers keep their arguments and never report a local write as success', { skip: !posix }, t => {
  const kv = fakeNpx(t, 'ok', { KV_NAMESPACE_ID: 'fixture-namespace' });
  const loaded = spawnSync(process.execPath, [join(ROOT, 'scripts/load-dictionaries-to-kv.mjs')], { env: kv.env, encoding: 'utf8', input: '' });
  const [put] = kv.calls();
  assert.deepEqual(put.args, ['--yes', 'wrangler@4.135.0', 'kv:key', 'put', '--namespace-id=fixture-namespace', 'dictionary:english-words',
    `--path=${join(ROOT, 'app/functions/dictionaries/english-words.txt')}`]);
  assert.equal(put.cwd, join(ROOT, 'app'));
  assertQuietChildEnv(put);
  assert.equal(loaded.status, 1, 'the loader fails loudly');
  assert.ok(!loaded.stdout.includes('successfully'), 'the loader never reports success');
  assert.match(loaded.stderr, /Failed to load dictionary into KV: wrangler_failed/);

  const resume = fakeNpx(t, 'resume');
  const checked = spawnSync(process.execPath, [join(ROOT, 'app/scripts/check-resume-length.js'), 'fixture-uid', 'dev'], { env: resume.env, encoding: 'utf8' });
  const calls = resume.calls();
  assert.equal(calls.length, 3, 'the KV step is reached');
  assert.deepEqual(calls[2].args, ['--yes', 'wrangler@4.135.0', 'kv:key', 'get', 'resume:fixture-resume', '--env=dev']);
  assert.equal(calls[2].cwd, resolve(ROOT, '..'));
  assertQuietChildEnv(calls[2]);
  assert.equal(checked.status, 1);
  assert.match(checked.stderr, /Error: wrangler_failed/);
  assert.ok(!checked.stdout.includes('Resume data retrieved'));
});

test('the shell helper exports the same quiet settings and runs the same pinned version', { skip: !posix }, t => {
  const fake = fakeNpx(t);
  const sentinel = join(fake.dir, 'shell-ran');
  const script = `set -euo pipefail
source ${JSON.stringify(SHELL_HELPER)}
test "$JOBHACKAI_WRANGLER_VERSION" = ${JSON.stringify(WRANGLER_VERSION)}
env | grep -E '^(WRANGLER_|npm_config_|NPM_CONFIG_)' | sort > "$FAKE_NPX_LOG.sourced"
wrangler_pinned d1 execute "a b" --command "$1"
printf 'piped' | FAKE_NPX_SCENARIO=stdin wrangler_pinned pages secret put X
env | grep -E '^(WRANGLER_|npm_config_|NPM_CONFIG_)' | sort > "$FAKE_NPX_LOG.after"
FAKE_NPX_SCENARIO=fail wrangler_pinned whoami
echo not-reached`;
  const run = spawnSync('bash', ['-c', script, 'bash', `${SQL}; $(touch ${sentinel})`], { env: fake.env, encoding: 'utf8' });
  assert.equal(run.status, 1, 'the exit status of wrangler is kept and set -e still stops the script');
  assert.ok(!run.stdout.includes('not-reached'));
  assert.match(run.stdout, /stdin:piped/);
  assert.equal(existsSync(sentinel), false);
  // The sourcing shell gets the WRANGLER_* switches, which only wrangler
  // reads. npm's settings stay inside wrangler_pinned: exported into the
  // caller, logs-max 0 would make every later npm command there delete the
  // existing debug logs in npm's default logs dir, and loglevel error would
  // hide its warnings.
  for (const stage of ['sourced', 'after']) {
    const exported = Object.fromEntries(readFileSync(`${fake.env.FAKE_NPX_LOG}.${stage}`, 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s).slice(0, 2)));
    for (const [key, value] of Object.entries(QUIET_ENV)) {
      if (key.startsWith('WRANGLER_')) assert.equal(exported[key], value, `${stage}: sourcing exports ${key}`);
      else assert.equal(exported[key], undefined, `${stage}: ${key} must not reach the calling shell`);
    }
    assert.equal(exported.npm_config_logs_dir, undefined, `${stage}: npm logs dir`);
    assert.equal(exported.NPM_CONFIG_LOGS_MAX, '10', `${stage}: the caller's own npm setting is left alone`);
    assert.equal(exported.WRANGLER_LOG_PATH, undefined, `${stage}: the per call log path stays inside wrangler_pinned`);
    assert.equal(exported.WRANGLER_OUTPUT_FILE_PATH, undefined);
  }
  const calls = fake.calls();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, ['--yes', 'wrangler@4.135.0', 'd1', 'execute', 'a b', '--command', `${SQL}; $(touch ${sentinel})`]);
  assert.deepEqual(calls[1].args, ['--yes', 'wrangler@4.135.0', 'pages', 'secret', 'put', 'X']);
  assert.deepEqual(calls[2].args, ['--yes', 'wrangler@4.135.0', 'whoami']);
  for (const call of calls) assertQuietChildEnv(call);
});
