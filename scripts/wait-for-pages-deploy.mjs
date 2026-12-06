// Waits until the Cloudflare Pages deployment built from one pushed commit is
// what its environment's custom domain serves, so the post deploy Playwright
// run in .github/workflows/e2e-tests.yml tests that exact commit.
//
//   node scripts/wait-for-pages-deploy.mjs --repo owner/name --sha <40 hex>
//     --env dev|qa [--before <40 hex>] [--forced true|false]
//
// Environment: GITHUB_TOKEN (checks: read, contents: read), optional
// GITHUB_API_URL, optional CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (a
// Cloudflare Access service token for Access protected Preview URLs),
// GITHUB_OUTPUT and GITHUB_STEP_SUMMARY when run in Actions.
//
// Steps:
// 1. Poll the commit's check runs until the Cloudflare Pages app check run of
//    the environment completes, plus the marketing one when the push changed
//    marketing/ (or when that cannot be computed). Any conclusion other than
//    success fails; so does waiting longer than about 20 minutes.
// 2. Prove the custom domain serves that deployment: the Next.js build id
//    (random per build) and the sha256 of a fixed set of js/ and css/ files,
//    which app/package.json postbuild copies verbatim, must equal those of the
//    deployment's own Preview URL. Retried for a few minutes for propagation.
//    When the Preview URL sits behind Cloudflare Access and no service token
//    is configured, the files are compared with the commit's own copies
//    instead (no build id), which cannot tell apart two deployments whose
//    compared files are identical. Every js/ and css/ file the push changed is
//    added to the compared set, so such a push is always told apart.
// 3. If the branch already moved past this commit and the custom domain serves
//    the deployment of a newer push, report "superseded" and tell the workflow
//    to skip the tests: the newer push's own run covers that deployment.
//
// Production is never a target: only dev and qa are known environments.

import { createHash } from 'node:crypto';
import { appendFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLOUDFLARE_APP = 'cloudflare-workers-and-pages';
export const MARKETING_PROJECT = 'jobhackai-app-marketing-seo';
export const ENVIRONMENTS = Object.freeze({
  dev: Object.freeze({ branch: 'dev0', project: 'jobhackai-app-dev', customDomain: 'https://dev.jobhackai.io' }),
  qa: Object.freeze({ branch: 'develop', project: 'jobhackai-app-qa', customDomain: 'https://qa.jobhackai.io' })
});

// Copied byte for byte into the app build by app/package.json postbuild
// (cp -r ../js out/ and cp -r ../css out/), so the deployment serves exactly
// the committed bytes. HTML is never compared: the middleware stamps a fresh
// CSP nonce into every document.
export const FIXED_ASSETS = Object.freeze([
  'js/main.js',
  'js/navigation.js',
  'js/firebase-auth.js',
  'css/main.css',
  'css/tokens.css'
]);
// Static Next.js pages whose HTML carries the per build "buildId". They are
// non production debug pages, reachable on dev and QA only. If both are ever
// removed, the comparison continues on files alone.
export const BUILD_ID_PAGES = Object.freeze(['simple-test', 'auth-test']);
export const MAX_CHANGED_ASSETS = 20;
export const MAX_NEWER_CANDIDATES = 5;
export const DEFAULTS = Object.freeze({
  pollMs: 15_000,
  deployTimeoutMs: 20 * 60_000,
  propagationTimeoutMs: 5 * 60_000,
  requestTimeoutMs: 20_000
});

const USER_AGENT = 'jobhackai-post-deploy-wait';
const SHA = /^[0-9a-f]{40}$/;
const ZERO_SHA = /^0{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ASSET_PATH = /^(?:js|css)\/[A-Za-z0-9_./-]+\.(?:js|css)$/;

export const checkName = (project) => `Cloudflare Pages: ${project}`;

const minutes = (ms) => `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? '' : 's'}`;
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function transientError(message) {
  return Object.assign(new Error(message), { transient: true });
}

export function createContext(options) {
  const target = Object.hasOwn(ENVIRONMENTS, options.env || '') ? ENVIRONMENTS[options.env] : null;
  if (!target) {
    throw new Error(`Unknown environment "${options.env}". Only ${Object.keys(ENVIRONMENTS).join(' and ')} are waited for; production is never a target.`);
  }
  if (!REPO.test(options.repo || '')) throw new Error(`Invalid repository "${options.repo}"; expected owner/name.`);
  if (!SHA.test(options.sha || '')) throw new Error(`Invalid commit "${options.sha}"; expected a full 40 character SHA.`);
  if (!options.token) throw new Error('GITHUB_TOKEN is required to read check runs.');

  const log = options.log || ((line) => console.log(line));
  const id = options.accessClientId || '';
  const secret = options.accessClientSecret || '';
  if (Boolean(id) !== Boolean(secret)) {
    log('::warning::Only one of CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET is set; ignoring the Cloudflare Access service token.');
  }
  return {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(options).filter(([key, value]) => key in DEFAULTS && value !== undefined)),
    repo: options.repo,
    sha: options.sha,
    target,
    token: options.token,
    apiUrl: (options.apiUrl || 'https://api.github.com').replace(/\/+$/, ''),
    accessHeaders: id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {},
    fetch: options.fetch || globalThis.fetch,
    now: options.now || Date.now,
    sleep: options.sleep || ((ms) => new Promise((done) => setTimeout(done, ms))),
    log,
    warn: (line) => log(`::warning::${line}`),
    assets: [...FIXED_ASSETS],
    previewBlocked: false,
    references: new Map(),
    candidates: new Map(),
    probes: 0
  };
}

function signal(ctx) {
  return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ctx.requestTimeoutMs) : undefined;
}

async function github(ctx, path, { raw = false } = {}) {
  let response;
  try {
    response = await ctx.fetch(`${ctx.apiUrl}${path}`, {
      headers: {
        accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
        authorization: `Bearer ${ctx.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': USER_AGENT
      },
      signal: signal(ctx)
    });
  } catch (error) {
    throw transientError(`GitHub API ${path} failed: ${error.message}`);
  }
  if (!response.ok) {
    const rateLimited = response.status === 429 ||
      (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
    const error = new Error(`GitHub API ${path} returned HTTP ${response.status}`);
    throw Object.assign(error, { status: response.status, transient: response.status >= 500 || rateLimited });
  }
  return raw ? Buffer.from(await response.arrayBuffer()) : response.json();
}

// The newest Cloudflare Pages check run with this exact name. Only the
// Cloudflare app can create these, so a workflow job that happens to use the
// same name is ignored.
export function latestRun(runs, name) {
  return (runs || [])
    .filter((run) => run?.name === name && run?.app?.slug === CLOUDFLARE_APP)
    .reduce((latest, run) => (!latest || run.id > latest.id ? run : latest), null);
}

async function fetchRun(ctx, sha, name) {
  const data = await github(ctx, `/repos/${ctx.repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100`);
  return latestRun(data.check_runs, name);
}

// The per deployment Preview URL from the check run summary, never the
// "Branch Preview URL" alias, which moves with every deployment of a branch.
// Only https://<8 hex>.<project>.pages.dev is accepted, so the optional Access
// service token is only ever sent to this project's deployments.
export function previewUrl(run, project) {
  const host = new RegExp(`^[0-9a-f]{8}\\.${escapeRegExp(project)}\\.pages\\.dev$`);
  const match = /(?<!Branch )Preview URL:\s*<\/strong>[\s\S]*?href=['"](https:\/\/[^'"\s]+)['"]/i.exec(run?.output?.summary || '');
  if (match) {
    try {
      const url = new URL(match[1]);
      if (host.test(url.hostname)) return `https://${url.hostname}`;
    } catch {}
  }
  const short = /^([0-9a-f]{8})-[0-9a-f]{4}-/.exec(run?.external_id || '');
  if (short) return `https://${short[1]}.${project}.pages.dev`;
  throw new Error(`Could not find the deployment Preview URL of ${project} in check run ${run?.html_url || run?.id}.`);
}

// What the push changed, from GitHub's compare of before...after. files is
// null whenever that cannot be known exactly; callers then act conservatively.
export async function describePush(ctx, { before, forced }) {
  if (!before || ZERO_SHA.test(before)) return { files: null, reason: 'new branch, nothing to compare with' };
  if (forced) return { files: null, reason: 'force push, the previous head may not be an ancestor' };
  if (!SHA.test(before)) return { files: null, reason: `unrecognised previous head "${before}"` };
  try {
    const data = await github(ctx, `/repos/${ctx.repo}/compare/${before}...${ctx.sha}`);
    if (data.status !== 'ahead') return { files: null, reason: `compare status "${data.status}"` };
    const files = Array.isArray(data.files) ? data.files : [];
    if (files.length >= 300) return { files: null, reason: 'compare lists 300 files or more and may be truncated' };
    return { files, reason: `${files.length} changed file${files.length === 1 ? '' : 's'}` };
  } catch (error) {
    return { files: null, reason: `compare failed: ${error.message}` };
  }
}

export function marketingChanged(files) {
  if (!files) return true;
  return files.some((file) => [file.filename, file.previous_filename]
    .some((name) => typeof name === 'string' && name.startsWith('marketing/')));
}

export function changedAssets(files) {
  if (!files) return [];
  const paths = files
    .filter((file) => file.status !== 'removed' && ASSET_PATH.test(file.filename || ''))
    .map((file) => file.filename);
  return [...new Set(paths)].slice(0, MAX_CHANGED_ASSETS);
}

export function isAccessChallenge(response) {
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    try {
      return new URL(response.location).hostname.endsWith('.cloudflareaccess.com');
    } catch {
      return false;
    }
  }
  return [401, 403].includes(response.status) && /cloudflare-access/i.test(response.wwwAuthenticate || '');
}

// Every request carries a unique query string and no-cache headers so neither
// the zone cache nor an intermediary can answer with an older copy.
async function fetchSite(ctx, url, headers = {}) {
  const probe = new URL(url);
  ctx.probes += 1;
  probe.searchParams.set('deploy_probe', `${ctx.sha.slice(0, 12)}-${ctx.now()}-${ctx.probes}`);
  try {
    const response = await ctx.fetch(probe.href, {
      redirect: 'manual',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache', 'user-agent': USER_AGENT, ...headers },
      signal: signal(ctx)
    });
    return {
      status: response.status,
      location: response.headers.get('location') || '',
      wwwAuthenticate: response.headers.get('www-authenticate') || '',
      body: Buffer.from(await response.arrayBuffer())
    };
  } catch (error) {
    return { status: 0, location: '', wwwAuthenticate: '', body: Buffer.alloc(0), error: error.message };
  }
}

export async function siteFingerprint(ctx, base, headers = {}) {
  const fingerprint = { source: base, assets: {}, buildId: null, buildIdStatuses: [], accessChallenge: false };
  for (const path of ctx.assets) {
    const response = await fetchSite(ctx, `${base}/${encodePath(path)}`, headers);
    if (isAccessChallenge(response)) return { ...fingerprint, accessChallenge: true };
    fingerprint.assets[path] = response.status === 200
      ? { status: 200, sha256: sha256(response.body) }
      : { status: response.status };
  }
  for (const page of BUILD_ID_PAGES) {
    const response = await fetchSite(ctx, `${base}/${page}`, { accept: 'text/html', ...headers });
    fingerprint.buildIdStatuses.push(response.status);
    const match = response.status === 200 && /"buildId":"([^"\\]+)"/.exec(response.body.toString('utf8'));
    if (match) {
      fingerprint.buildId = match[1];
      break;
    }
  }
  return fingerprint;
}

async function gitFingerprint(ctx, sha) {
  const fingerprint = { source: `the files of commit ${sha.slice(0, 12)}`, assets: {}, buildId: null };
  for (const path of ctx.assets) {
    try {
      const body = await github(ctx, `/repos/${ctx.repo}/contents/${encodePath(path)}?ref=${sha}`, { raw: true });
      fingerprint.assets[path] = { status: 200, sha256: sha256(body) };
    } catch (error) {
      if (error.status !== 404) throw error;
      fingerprint.assets[path] = { status: 404 };
    }
  }
  return fingerprint;
}

// The expected fingerprint of the deployment built from sha. Only complete
// answers are cached: an unexpected status from the Preview URL is retried so
// that a passing blip never weakens the comparison for the rest of the wait.
async function referenceFingerprint(ctx, sha, run) {
  if (ctx.references.has(sha)) return ctx.references.get(sha);
  const url = previewUrl(run, ctx.target.project);
  let reference = null;
  if (!ctx.previewBlocked) {
    const fingerprint = await siteFingerprint(ctx, url, ctx.accessHeaders);
    if (fingerprint.accessChallenge) {
      ctx.previewBlocked = true;
      ctx.warn(Object.keys(ctx.accessHeaders).length
        ? `Cloudflare Access rejected the service token for ${url}. Comparing the custom domain with each commit's own files instead; this cannot tell apart two deployments whose compared files are identical.`
        : `${url} is behind Cloudflare Access and no CF_ACCESS_CLIENT_ID/CF_ACCESS_CLIENT_SECRET is configured. Comparing the custom domain with each commit's own files instead; this cannot tell apart two deployments whose compared files are identical.`);
    } else {
      const broken = Object.entries(fingerprint.assets).filter(([, asset]) => ![200, 404].includes(asset.status));
      if (broken.length) {
        throw transientError(`${url} answered ${broken.map(([path, asset]) => `HTTP ${asset.status} for ${path}`).join(', ')}`);
      }
      if (!fingerprint.buildId && fingerprint.buildIdStatuses.some((status) => status !== 404)) {
        throw transientError(`${url} did not return a Next.js build id (HTTP ${fingerprint.buildIdStatuses.join(', ')})`);
      }
      reference = fingerprint;
    }
  }
  if (!reference) reference = await gitFingerprint(ctx, sha);
  if (!Object.values(reference.assets).some((asset) => asset.status === 200)) {
    throw new Error(`${reference.source} contains none of ${ctx.assets.join(', ')}; there is nothing to compare the custom domain with.`);
  }
  reference.url = url;
  ctx.references.set(sha, reference);
  return reference;
}

export function compareFingerprints(expected, actual) {
  const differences = [];
  for (const [path, want] of Object.entries(expected.assets)) {
    if (want.status !== 200) continue;
    const got = actual.assets[path];
    if (!got || got.status !== 200) differences.push(`${path} answered HTTP ${got ? got.status : 'none'}`);
    else if (got.sha256 !== want.sha256) differences.push(`${path} has sha256 ${got.sha256.slice(0, 12)}, expected ${want.sha256.slice(0, 12)}`);
  }
  if (expected.buildId && actual.buildId !== expected.buildId) {
    differences.push(`Next.js build id is ${actual.buildId || 'missing'}, expected ${expected.buildId}`);
  }
  return { match: differences.length === 0, differences };
}

async function waitForChecks(ctx, names) {
  const deadline = ctx.now() + ctx.deployTimeoutMs;
  const runs = Object.fromEntries(names.map((name) => [name, null]));
  for (;;) {
    for (const name of names) {
      if (runs[name]?.status === 'completed') continue;
      try {
        runs[name] = await fetchRun(ctx, ctx.sha, name);
      } catch (error) {
        if (!error.transient) throw error;
        ctx.log(`Retrying after a temporary GitHub API error: ${error.message}`);
      }
    }
    for (const name of names) {
      const run = runs[name];
      if (run?.status === 'completed' && run.conclusion !== 'success') {
        throw new Error(`"${name}" finished with conclusion "${run.conclusion}" for ${ctx.sha}, so this commit is not deployed and its end to end run cannot start. Details: ${run.details_url || run.html_url}`);
      }
    }
    const pending = names.filter((name) => runs[name]?.status !== 'completed');
    if (!pending.length) return runs;
    const state = pending.map((name) => `"${name}" (${runs[name]?.status || 'not reported yet'})`).join(' and ');
    if (ctx.now() >= deadline) {
      throw new Error(`Timed out after ${minutes(ctx.deployTimeoutMs)} waiting for ${state} on ${ctx.sha}. The Cloudflare Pages build may be stuck, skipped or still queued; check the project in the Cloudflare dashboard.`);
    }
    ctx.log(`Waiting for ${state}.`);
    await ctx.sleep(Math.min(ctx.pollMs, Math.max(0, deadline - ctx.now())));
  }
}

// Commits on the branch's first parent chain from head back to (excluding)
// this commit, newest first: the pushes that may have replaced this deployment.
async function newerCandidates(ctx, head) {
  if (ctx.candidates.has(head)) return ctx.candidates.get(head);
  let candidates = [head];
  try {
    const data = await github(ctx, `/repos/${ctx.repo}/compare/${ctx.sha}...${head}`);
    if (data.status === 'ahead') {
      const parents = new Map((data.commits || []).map((commit) => [commit.sha, commit.parents?.[0]?.sha]));
      const chain = [];
      for (let sha = head; sha && sha !== ctx.sha && parents.has(sha) && chain.length < MAX_NEWER_CANDIDATES; sha = parents.get(sha)) {
        chain.push(sha);
      }
      if (chain.length) candidates = chain;
    }
  } catch (error) {
    ctx.log(`Could not list the commits after ${ctx.sha.slice(0, 12)} (${error.message}); checking the branch head only.`);
    return candidates;
  }
  ctx.candidates.set(head, candidates);
  return candidates;
}

async function findNewerServingDeployment(ctx, actual) {
  const branch = await github(ctx, `/repos/${ctx.repo}/branches/${encodeURIComponent(ctx.target.branch)}`);
  const head = branch?.commit?.sha;
  if (!SHA.test(head || '') || head === ctx.sha) return null;
  for (const sha of await newerCandidates(ctx, head)) {
    const run = await fetchRun(ctx, sha, checkName(ctx.target.project));
    if (run?.status !== 'completed' || run.conclusion !== 'success') continue;
    const reference = await referenceFingerprint(ctx, sha, run);
    if (compareFingerprints(reference, actual).match) return { sha, url: reference.url, head };
  }
  return null;
}

async function waitForCustomDomain(ctx, run) {
  const domain = ctx.target.customDomain;
  const deadline = ctx.now() + ctx.propagationTimeoutMs;
  let last = ['nothing compared yet'];
  for (;;) {
    try {
      const reference = await referenceFingerprint(ctx, ctx.sha, run);
      const actual = await siteFingerprint(ctx, domain);
      const result = compareFingerprints(reference, actual);
      if (result.match) {
        const files = Object.values(reference.assets).filter((asset) => asset.status === 200).length;
        return {
          runTests: true,
          deploymentUrl: reference.url,
          customDomain: domain,
          identity: reference.buildId
            ? `Next.js build id ${reference.buildId} and ${files} files match ${reference.url}`
            : `${files} files match ${reference.source} (content only, no build id)`
        };
      }
      last = result.differences;
      const newer = await findNewerServingDeployment(ctx, actual).catch((error) => {
        ctx.log(`Could not check for a newer deployment: ${error.message}`);
        return null;
      });
      if (newer) {
        return {
          runTests: false,
          deploymentUrl: reference.url,
          customDomain: domain,
          supersededBy: newer.sha,
          supersededUrl: newer.url,
          identity: `${domain} already serves ${newer.url}, the deployment of newer commit ${newer.sha}`
        };
      }
    } catch (error) {
      if (!error.transient) throw error;
      last = [error.message];
    }
    if (ctx.now() >= deadline) {
      throw new Error(`${domain} did not serve the deployment of ${ctx.sha} within ${minutes(ctx.propagationTimeoutMs)} of it finishing, and no newer push's deployment is served either. Last differences: ${last.join('; ')}. A rollback or a promoted older deployment in Cloudflare Pages would cause this.`);
    }
    ctx.log(`${domain} does not serve this deployment yet: ${last.join('; ')}`);
    await ctx.sleep(Math.min(ctx.pollMs, Math.max(0, deadline - ctx.now())));
  }
}

export async function waitForPagesDeploy(options) {
  const ctx = createContext(options);
  const push = await describePush(ctx, options);
  const names = [checkName(ctx.target.project)];
  if (marketingChanged(push.files)) {
    names.push(checkName(MARKETING_PROJECT));
    ctx.log(`Also waiting for the marketing deployment: ${push.files ? 'the push changed marketing/' : push.reason}.`);
  } else {
    ctx.log(`Not waiting for the marketing deployment: the push (${push.reason}) left marketing/ unchanged.`);
  }
  ctx.assets = [...new Set([...FIXED_ASSETS, ...changedAssets(push.files)])];
  ctx.log(`Waiting for ${names.map((name) => `"${name}"`).join(' and ')} on ${ctx.sha}, then for ${ctx.target.customDomain} to serve it (comparing ${ctx.assets.join(', ')}).`);
  const runs = await waitForChecks(ctx, names);
  return waitForCustomDomain(ctx, runs[names[0]]);
}

export function outputLines(result) {
  return [
    `run_tests=${result.runTests ? 'true' : 'false'}`,
    `deployment_url=${result.deploymentUrl || ''}`,
    `custom_domain=${result.customDomain || ''}`,
    `superseded_by=${result.supersededBy || ''}`
  ];
}

export function parseArgs(argv) {
  const allowed = new Set(['repo', 'sha', 'env', 'before', 'forced']);
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index] || '';
    const value = argv[index + 1];
    if (!key.startsWith('--') || !allowed.has(key.slice(2))) throw new Error(`Unknown argument "${key}".`);
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${key}.`);
    args[key.slice(2)] = value;
  }
  return args;
}

const escapeCommand = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await waitForPagesDeploy({
    ...args,
    forced: args.forced === 'true',
    token: process.env.GITHUB_TOKEN,
    apiUrl: process.env.GITHUB_API_URL,
    accessClientId: process.env.CF_ACCESS_CLIENT_ID,
    accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET
  });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputLines(result).join('\n')}\n`);
  if (result.runTests) {
    console.log(`Deployment confirmed: ${result.identity}.`);
  } else {
    console.log(`::notice title=Superseded by a newer push::${escapeCommand(`${result.identity}. Skipping the end to end tests for ${args.sha}; the run for the newer push covers that deployment.`)}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.runTests
      ? `Post deploy target confirmed for \`${args.sha}\`: ${result.identity}.\n`
      : `Superseded by a newer push: ${result.identity}. End to end tests skipped for \`${args.sha}\`.\n`);
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::error title=Post deploy wait failed::${escapeCommand(error.message)}`);
    process.exitCode = 1;
  });
}
