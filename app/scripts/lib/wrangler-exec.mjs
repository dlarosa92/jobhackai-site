// Pinned, quiet wrangler for local operator scripts. LOCAL OPERATOR TOOLING:
// never imported by an HTTP route or scheduled worker.
//
// Every wrangler call from app/scripts and scripts goes through runWrangler
// here (Node) or wrangler_pinned in wrangler-env.sh (bash), so that:
//
//   * one version runs everywhere: `npx --yes wrangler@4.135.0`, never a
//     global install or whatever a nearby package.json happens to resolve;
//   * nothing is logged to disk. In wrangler 4.135.0 (src/logger.ts,
//     shouldLogToDisk) every log line is appended to
//     ~/.wrangler/logs/wrangler-<time>.log, debug lines and the JSON rows
//     that `d1 execute --json` prints included, unless WRANGLER_WRITE_LOGS
//     is "false" or "0". WRANGLER_LOG only sets the console level; it does
//     not stop the file. npx (npm 10) separately writes
//     ~/.npm/_logs/<time>-debug-0.log holding the full argv, so the SQL,
//     unless logs-max is 0. Both switches are forced below, and each call also
//     points WRANGLER_LOG_PATH and npm's logs-dir at a private temporary
//     directory that is removed afterwards, so a future pin that ignored a
//     switch would still leave nothing behind. A signal that kills Node
//     during a call (Ctrl-C while execFileSync blocks) skips that removal:
//     the directory stays in the temp dir, empty while the switches hold;
//   * a failure surfaces as a fixed code (WranglerError), never stdout,
//     stderr, argv or SQL.
//
// The operator authenticates with CLOUDFLARE_API_TOKEN (and
// CLOUDFLARE_ACCOUNT_ID) in the shell, or a prior `wrangler login`; see
// app/scripts/API_TOKEN_SETUP.md. Those variables pass through unchanged.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TARGETS } from './deletion-execution-reconcile-core.mjs';

export const WRANGLER_VERSION = '4.135.0';
export const WRANGLER_PACKAGE = `wrangler@${WRANGLER_VERSION}`;
export const CLOUDFLARE_ACCOUNT_ID = 'fabf4409ef32f8c64354a1a099bef2a2';

// Forced on every call, whatever the operator's shell holds.
export const QUIET_ENV = Object.freeze({
  // No ~/.wrangler/logs file (the switch exists in 4.135.0).
  WRANGLER_WRITE_LOGS: 'false',
  // No debug lines (request details) on the console or in captured stdout.
  WRANGLER_LOG: 'log',
  // Debug fields that wrangler sanitizes stay omitted.
  WRANGLER_LOG_SANITIZE: 'true',
  // No telemetry event and no error report (it carries the error text).
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_SEND_ERROR_REPORTS: 'false',
  // npx writes no debug log file (it records argv) and prints no verbose argv.
  npm_config_logs_max: '0',
  npm_config_loglevel: 'error',
  npm_config_update_notifier: 'false'
});

// Removed from the child environment: either one makes wrangler append
// command output to a file.
const DROPPED_ENV = Object.freeze(['WRANGLER_OUTPUT_FILE_PATH', 'WRANGLER_OUTPUT_FILE_DIRECTORY']);

export class WranglerError extends Error {
  constructor(code) {
    super(code);
    this.name = 'WranglerError';
    this.code = code;
  }
}

// Builds the child environment: a copy of base (process.env by default, so
// PATH, HOME and the Cloudflare credentials pass through) with the quiet
// settings forced. logDir, when given, receives any log file a switch failed
// to suppress.
export function wranglerEnv(base = process.env, { logDir } = {}) {
  const forced = { ...QUIET_ENV };
  if (logDir) {
    forced.WRANGLER_LOG_PATH = logDir;
    forced.npm_config_logs_dir = logDir;
  }
  const forcedNpmKeys = new Set(Object.keys(forced).filter(key => /^npm_config_/i.test(key)).map(key => key.toLowerCase()));
  const env = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (DROPPED_ENV.includes(key)) continue;
    // npm reads npm_config_* without regard to case; drop every spelling of
    // a forced key so that an inherited NPM_CONFIG_LOGS_MAX cannot win.
    if (forcedNpmKeys.has(key.toLowerCase())) continue;
    env[key] = value;
  }
  return Object.assign(env, forced);
}

// Credential failures that wrangler 4.135.0 and the Cloudflare API report.
// Used only to choose a code; the matched text is never kept.
const AUTH_FAILURE = /\[code: (?:9106|9109|10000|10001)\]|Authentication error|Unable to authenticate|Invalid access token|Could not authenticate|not authenticated|Not logged in|necessary to set a CLOUDFLARE_API_TOKEN|auth token has expired/i;

function failureCode(error) {
  if (error?.code === 'ETIMEDOUT') return 'wrangler_timeout';
  if (error?.code === 'ENOENT') return 'wrangler_unavailable';
  if (error?.code === 'ENOBUFS') return 'wrangler_output_too_large';
  const captured = [error?.stdout, error?.stderr].filter(value => value != null).map(String).join('\n');
  return AUTH_FAILURE.test(captured) ? 'wrangler_auth_failed' : 'wrangler_failed';
}

// Runs `npx --yes wrangler@<pinned> ...args` without a shell and returns its
// stdout (a string when stdout is 'pipe'). execute is execFileSync compatible
// and injectable for tests. stdout and stderr are 'pipe' (captured, never
// shown) unless a caller opts into 'inherit' or 'ignore'; stdin is 'ignore'
// unless a caller opts in. No timeout unless given.
export function runWrangler(args, {
  execute = execFileSync,
  env = process.env,
  cwd,
  stdin = 'ignore',
  stdout = 'pipe',
  stderr = 'pipe',
  timeout,
  maxBuffer = 64 * 1024 * 1024
} = {}) {
  if (!Array.isArray(args) || args.length === 0 || !args.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
    throw new WranglerError('wrangler_arguments_invalid');
  }
  // mkdtemp creates the directory with mode 0700.
  const logDir = mkdtempSync(join(tmpdir(), 'jobhackai-wrangler-'));
  try {
    const options = {
      encoding: 'utf8',
      stdio: [stdin, stdout, stderr],
      env: wranglerEnv(env, { logDir }),
      maxBuffer,
      shell: false,
      windowsHide: true
    };
    if (cwd !== undefined) options.cwd = cwd;
    if (timeout !== undefined) options.timeout = timeout;
    return execute('npx', ['--yes', WRANGLER_PACKAGE, ...args], options);
  } catch (error) {
    // Deliberately no cause: the original error holds stdout, stderr and argv.
    throw new WranglerError(failureCode(error));
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
}

// An environment name (dev, qa, prod) or one of their database ids.
export function resolveDatabaseId(target) {
  if (typeof target === 'string') {
    if (Object.hasOwn(TARGETS, target)) return TARGETS[target];
    if (Object.values(TARGETS).includes(target)) return target;
  }
  throw new WranglerError('wrangler_database_invalid');
}

// Executes one SQL command against a pinned remote D1 database and returns
// its result rows. A private temporary wrangler.jsonc pins the account and
// the database id, so no repository config or database name lookup is
// involved; it is removed afterwards, unless a signal kills Node during the
// call, which leaves that file (the two ids only, no SQL) in the temp dir.
export function d1Execute(target, sql, { execute, env, timeout = 60000, maxBuffer = 2 * 1024 * 1024 } = {}) {
  const databaseId = resolveDatabaseId(target);
  if (typeof sql !== 'string' || sql.trim() === '') throw new WranglerError('wrangler_arguments_invalid');
  const dir = mkdtempSync(join(tmpdir(), 'jobhackai-d1-'));
  try {
    const config = join(dir, 'wrangler.jsonc');
    writeFileSync(config, JSON.stringify({ name: 'jobhackai-reconciliation-local', account_id: CLOUDFLARE_ACCOUNT_ID,
      d1_databases: [{ binding: 'RECOVERY_DB', database_name: 'reconciliation-target', database_id: databaseId }] }), { mode: 0o600 });
    // --file uses remote bulk import and returns import statistics, not
    // SELECT rows. Execute one statement through the query path instead; argv
    // is an array (no shell interpolation) and holds no credentials.
    const output = runWrangler(['d1', 'execute', 'RECOVERY_DB', '--remote', '--json', '--config', config, '--command', sql],
      { execute, env, timeout, maxBuffer });
    let parsed;
    try { parsed = JSON.parse(output); } catch { throw new WranglerError('wrangler_output_invalid'); }
    if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0]?.success !== true || !Array.isArray(parsed[0].results)) {
      throw new WranglerError('wrangler_output_invalid');
    }
    return parsed[0].results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
