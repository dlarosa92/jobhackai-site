// Worker parity: does an environment's deployed Worker run the code that this
// checkout builds? Pure helpers for `release-parity.mjs workers`. LOCAL
// OPERATOR TOOLING: never imported by an HTTP route or scheduled worker.
//
// A Worker bundle holds shared modules from app/functions/_lib, so a change
// there makes a deployed Worker stale even when workers/<name>/ did not
// change. Only the bytes of the built and served modules are compared;
// bindings, variables and schedules are not part of a module.
import { createHash } from 'node:crypto';

export const WORKER_ENVIRONMENTS = Object.freeze(['dev', 'qa', 'prod']);

// Every deployed Worker of this repository: its folder, its config file, the
// name of its section for each environment and the script that section names.
// A test reads each config and fails when this table and the config disagree,
// or when a Worker folder is neither listed here nor declared not deployed.
export const WORKERS = Object.freeze([
  { id: 'analytics-delivery', dir: 'workers/analytics-delivery', config: 'wrangler.jsonc',
    sections: { dev: 'dev', qa: 'qa', prod: 'prod' },
    scripts: { dev: 'jobhackai-analytics-delivery-dev', qa: 'jobhackai-analytics-delivery-qa', prod: 'jobhackai-analytics-delivery-prod' } },
  { id: 'inactive-account-cleaner', dir: 'workers/inactive-account-cleaner', config: 'wrangler.toml',
    sections: { dev: 'dev', qa: 'qa', prod: 'production' },
    scripts: { dev: 'jobhackai-inactive-account-cleaner-dev', qa: 'jobhackai-inactive-account-cleaner-qa', prod: 'jobhackai-inactive-account-cleaner-prod' } },
  { id: 'retention-cleaner', dir: 'workers/retention-cleaner', config: 'wrangler.toml',
    sections: { dev: 'dev', qa: 'qa', prod: 'production' },
    scripts: { dev: 'jobhackai-retention-cleaner-dev', qa: 'jobhackai-retention-cleaner-qa', prod: 'jobhackai-retention-cleaner-prod' } },
  { id: 'voice-deadlines', dir: 'workers/voice-deadlines', config: 'wrangler.jsonc',
    sections: { dev: 'dev', qa: 'qa', prod: 'prod' },
    scripts: { dev: 'jobhackai-voice-deadlines-dev', qa: 'jobhackai-voice-deadlines-qa', prod: 'jobhackai-voice-deadlines-prod' } }
].map(worker => Object.freeze({ ...worker, sections: Object.freeze(worker.sections), scripts: Object.freeze(worker.scripts) })));

// Worker folders in git that no environment runs.
export const WORKERS_NOT_DEPLOYED = Object.freeze(['workers/role-template-refresh', 'workers/voice-followup-email']);

// Every folder a Worker bundle takes source from. An uncommitted change to a
// tracked file there would make the build differ from the commit the report
// names. A test walks each Worker's imports and fails when one lies elsewhere.
export const WORKER_SOURCE_PATHS = Object.freeze(['workers', 'app/functions/_lib', 'shared']);

// Files a dry run writes next to the modules that are not part of the upload.
const BUILD_EXTRAS = /(?:\.map|^README\.md)$/;

export const moduleHash = bytes => createHash('sha256').update(bytes).digest('hex');

export function workerError(code, detail) {
  const error = new Error(code);
  if (detail) error.detail = detail;
  return error;
}

// The modules of a dry run output directory, given as [name, bytes] pairs.
export function builtModules(entries) {
  const modules = new Map();
  for (const [name, bytes] of entries) if (!BUILD_EXTRAS.test(name)) modules.set(name, moduleHash(bytes));
  if (!modules.size) throw workerError('release_parity_worker_build_empty');
  return modules;
}

function indexOfBytes(buffer, needle, from = 0) {
  return buffer.indexOf(needle, from);
}

// The modules of a script content response (multipart/form-data, one part per
// module), as a Map of module name to sha256. Only the part name is read from
// the headers; a response in any other shape is refused.
export function servedModules(contentType, body) {
  const boundary = /^multipart\/form-data;\s*boundary=("?)([^";]+)\1\s*$/i.exec(String(contentType || '').trim())?.[2];
  if (!boundary || !Buffer.isBuffer(body)) throw workerError('release_parity_worker_response_unrecognized');
  const delimiter = Buffer.from(`--${boundary}`);
  const modules = new Map();
  let at = indexOfBytes(body, delimiter);
  if (at === -1) throw workerError('release_parity_worker_response_unrecognized');
  for (;;) {
    at += delimiter.length;
    if (body.subarray(at, at + 2).toString('latin1') === '--') break;
    const headerEnd = indexOfBytes(body, Buffer.from('\r\n\r\n'), at);
    const next = indexOfBytes(body, Buffer.from(`\r\n--${boundary}`), headerEnd === -1 ? at : headerEnd + 2);
    if (headerEnd === -1 || next === -1) throw workerError('release_parity_worker_response_unrecognized');
    const headers = body.subarray(at, headerEnd).toString('utf8');
    const name = /^content-disposition:[^\r\n]*?\bname="([^"\r\n]+)"/im.exec(headers)?.[1];
    if (!name || modules.has(name)) throw workerError('release_parity_worker_response_unrecognized');
    modules.set(name, moduleHash(body.subarray(headerEnd + 4, next)));
    at = next + 2;
  }
  if (!modules.size) throw workerError('release_parity_worker_response_unrecognized');
  return modules;
}

const sorted = modules => Object.fromEntries([...modules].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// Equal only when both sides hold the same module names with the same bytes.
export function compareWorkerModules(built, served) {
  const names = [...new Set([...built.keys(), ...served.keys()])].sort();
  const different = names.filter(name => built.get(name) !== served.get(name));
  return { equal: different.length === 0, different, built: sorted(built), served: sorted(served) };
}

// The script name each environment section of a Worker config declares.
// wrangler.toml: `[env.<section>]` followed by its own `name = "..."`.
// wrangler.jsonc: env.<section>.name (line comments are removed first).
export function configScriptNames(file, source) {
  const names = {};
  if (/\.toml$/.test(file)) {
    const pattern = /^\[env\.([A-Za-z0-9_-]+)\]\s*\n(?:(?!\[)[^\n]*\n)*?name\s*=\s*"([^"]+)"/gm;
    for (const match of source.matchAll(pattern)) names[match[1]] = match[2];
    return names;
  }
  let parsed;
  try {
    parsed = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''));
  } catch {
    throw workerError('release_parity_worker_config_unrecognized', { file });
  }
  for (const [section, value] of Object.entries(parsed?.env || {})) if (typeof value?.name === 'string') names[section] = value.name;
  return names;
}
