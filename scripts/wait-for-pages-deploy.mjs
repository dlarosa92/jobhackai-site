// Waits until the Cloudflare Pages deployment built from one pushed commit is
// what its environment's custom domain serves, so the post deploy Playwright
// run in .github/workflows/e2e-tests.yml tests that exact commit.
//
//   node scripts/wait-for-pages-deploy.mjs --repo owner/name --sha <40 hex>
//     --env dev|qa [--before <40 hex>] [--forced true|false]
//   node scripts/wait-for-pages-deploy.mjs --mode verify --repo owner/name
//     --sha <40 hex> --env dev|qa --served-commit <sha> --build-id <id>
//
// Environment: GITHUB_TOKEN (checks: read, contents: read; verify needs none),
// optional GITHUB_API_URL, optional CF_ACCESS_CLIENT_ID and
// CF_ACCESS_CLIENT_SECRET (a Cloudflare Access service token for Access
// protected Preview URLs), GITHUB_OUTPUT and GITHUB_STEP_SUMMARY in Actions.
//
// Steps:
// 1. Poll the commit's check runs until the Cloudflare Pages app check run of
//    the environment completes, plus the marketing one when the push changed
//    marketing/ (or when that cannot be computed). Any conclusion other than
//    success fails; so does waiting longer than about 20 minutes.
// 2. Prove the custom domain serves that deployment. Every app build writes
//    the commit it was built from (CF_PAGES_COMMIT_SHA) to /deploy-commit.txt
//    (app/package.json postbuild): the deploy stamp. The custom domain's
//    stamp, its Next.js build id (random per build) and the sha256 of a fixed
//    set of js/ and css/ files, which postbuild copies verbatim, must equal
//    those of the deployment's own Preview URL. When the Preview URL sits
//    behind Cloudflare Access and no service token is configured (the default
//    on dev), the files are compared with the commit's own copies and the
//    stamp must name this commit, because files alone cannot tell two
//    deployments apart. Every js/ and css/ file the push changed joins the
//    compared set. Retried for a few minutes for propagation.
// 3. If the branch already moved past this commit and the custom domain serves
//    the deployment of a newer push, named by its stamp or matching a newer
//    push's Preview URL, report "superseded" and tell the workflow to skip the
//    tests: the newer push's own run covers that deployment.
//
// Verify mode runs after the suite: it reads the custom domain's stamp and
// build id once more and says whether the deployment changed while the suite
// ran. It only ever warns.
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

// Written by app/package.json postbuild from CF_PAGES_COMMIT_SHA, which
// Cloudflare Pages sets in every build. Missing before the stamp existed and
// empty in builds outside Cloudflare Pages.
export const DEPLOY_STAMP = 'deploy-commit.txt';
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
// removed, the comparison continues without a build id.
export const BUILD_ID_PAGES = Object.freeze(['simple-test', 'auth-test']);
export const MAX_CHANGED_ASSETS = 20;
// Newer pushes whose Preview URLs are compared with a served deployment that
// has no deploy stamp to name its commit.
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
// Next.js build ids are short [A-Za-z0-9_-] strings. Anything else is not
// trusted, and never reaches GITHUB_OUTPUT.
const BUILD_ID = /"buildId":"([A-Za-z0-9_-]{1,64})"/;

export const checkName = (project) => `Cloudflare Pages: ${project}`;

const minutes = (ms) => `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? '' : 's'}`;
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const short = (sha) => sha.slice(0, 12);
const listed = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

function transientError(message) {
  return Object.assign(new Error(message), { transient: true });
}

export function createContext(options, { requireToken = true } = {}) {
  const target = Object.hasOwn(ENVIRONMENTS, options.env || '') ? ENVIRONMENTS[options.env] : null;
  if (!target) {
    throw new Error(`Unknown environment "${options.env}". Only ${Object.keys(ENVIRONMENTS).join(' and ')} are waited for; production is never a target.`);
  }
  if (!REPO.test(options.repo || '')) throw new Error(`Invalid repository "${options.repo}"; expected owner/name.`);
  if (!SHA.test(options.sha || '')) throw new Error(`Invalid commit "${options.sha}"; expected a full 40 character SHA.`);
  if (requireToken && !options.token) throw new Error('GITHUB_TOKEN is required to read check runs.');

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
    changed: [],
    previewBlocked: false,
    references: new Map(),
    candidates: new Map(),
    candidatesTruncated: false,
    descendants: new Map(),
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
  // The body can still fail after the headers arrived (a reset connection, the
  // request timeout, cut off JSON), which is as temporary as a failed request.
  try {
    return raw ? Buffer.from(await response.arrayBuffer()) : await response.json();
  } catch (error) {
    throw transientError(`GitHub API ${path} body failed: ${error.message}`);
  }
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
  const deployment = /^([0-9a-f]{8})-[0-9a-f]{4}-/.exec(run?.external_id || '');
  if (deployment) return `https://${deployment[1]}.${project}.pages.dev`;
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
    if (!Array.isArray(data.files)) return { files: null, reason: 'compare returned no file list' };
    if (data.files.length >= 300) return { files: null, reason: 'compare lists 300 files or more and may be truncated' };
    return { files: data.files, reason: `${data.files.length} changed file${data.files.length === 1 ? '' : 's'}` };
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

// The commit named by a deploy stamp answer, or null: missing (404), empty,
// or anything that is not one full SHA, such as an HTML error page.
export function parseStamp(response) {
  if (response.status !== 200) return null;
  const text = response.body.toString('utf8').trim().toLowerCase();
  return SHA.test(text) ? text : null;
}

// Every request carries a unique query string and no-cache headers so neither
// the zone cache nor an intermediary can answer with an older copy.
async function fetchSite(ctx, url, headers = {}) {
  const probe = new URL(url);
  ctx.probes += 1;
  probe.searchParams.set('deploy_probe', `${short(ctx.sha)}-${ctx.now()}-${ctx.probes}`);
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

async function readBuildId(ctx, base, headers = {}) {
  const result = { buildId: null, buildIdStatuses: [] };
  for (const page of BUILD_ID_PAGES) {
    const response = await fetchSite(ctx, `${base}/${page}`, { accept: 'text/html', ...headers });
    result.buildIdStatuses.push(response.status);
    const match = response.status === 200 && BUILD_ID.exec(response.body.toString('utf8'));
    if (match) {
      result.buildId = match[1];
      break;
    }
  }
  return result;
}

// What a site serves: its deploy stamp, the compared files and its build id.
// Stops at the first Cloudflare Access challenge.
export async function siteFingerprint(ctx, base, headers = {}) {
  const fingerprint = { source: base, stamp: null, stampStatus: null, assets: {}, buildId: null, buildIdStatuses: [], accessChallenge: false };
  const stamp = await fetchSite(ctx, `${base}/${DEPLOY_STAMP}`, headers);
  if (isAccessChallenge(stamp)) return { ...fingerprint, accessChallenge: true };
  fingerprint.stampStatus = stamp.status;
  fingerprint.stamp = parseStamp(stamp);
  for (const path of ctx.assets) {
    const response = await fetchSite(ctx, `${base}/${encodePath(path)}`, headers);
    if (isAccessChallenge(response)) return { ...fingerprint, accessChallenge: true };
    fingerprint.assets[path] = response.status === 200
      ? { status: 200, sha256: sha256(response.body) }
      : { status: response.status };
  }
  return Object.assign(fingerprint, await readBuildId(ctx, base, headers));
}

// The commit's own copies of the compared files. Two deployments can serve
// identical files, so the served deploy stamp must name the commit as well.
async function gitFingerprint(ctx, sha) {
  const fingerprint = { source: `the files of commit ${short(sha)}`, stamp: sha, assets: {}, buildId: null, git: true };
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

// The expected fingerprint of the deployment built from sha, or null for a
// newer push whose Preview URL cannot be read (its stamp alone names it then).
// Only complete answers are cached: an unexpected status from the Preview URL
// is retried so that a passing blip never weakens the comparison.
async function referenceFingerprint(ctx, sha, run) {
  if (ctx.references.has(sha)) return ctx.references.get(sha);
  const url = previewUrl(run, ctx.target.project);
  let reference = null;
  if (!ctx.previewBlocked) {
    const fingerprint = await siteFingerprint(ctx, url, ctx.accessHeaders);
    if (fingerprint.accessChallenge) {
      ctx.previewBlocked = true;
      const instead = 'Comparing the custom domain with each commit\'s own files instead; it must also serve that commit as its deploy stamp.';
      if (Object.keys(ctx.accessHeaders).length) ctx.warn(`Cloudflare Access rejected the service token for ${url}. ${instead}`);
      else ctx.log(`${url} is behind Cloudflare Access and no CF_ACCESS_CLIENT_ID/CF_ACCESS_CLIENT_SECRET is configured. ${instead}`);
    } else {
      const broken = [[DEPLOY_STAMP, fingerprint.stampStatus], ...Object.entries(fingerprint.assets).map(([path, asset]) => [path, asset.status])]
        .filter(([, status]) => ![200, 404].includes(status));
      if (broken.length) {
        throw transientError(`${url} answered ${broken.map(([path, status]) => `HTTP ${status} for ${path}`).join(', ')}`);
      }
      if (!fingerprint.buildId && fingerprint.buildIdStatuses.some((status) => status !== 404)) {
        throw transientError(`${url} did not return a Next.js build id (HTTP ${fingerprint.buildIdStatuses.join(', ')})`);
      }
      if (fingerprint.stamp && fingerprint.stamp !== sha) {
        throw new Error(`${url} serves deploy stamp ${fingerprint.stamp}, but the check run of ${sha} names it as that commit's deployment.`);
      }
      reference = fingerprint;
    }
  }
  if (!reference) {
    if (sha !== ctx.sha) return null;
    reference = await gitFingerprint(ctx, sha);
  }
  if (!Object.values(reference.assets).some((asset) => asset.status === 200)) {
    throw new Error(`${reference.source} contains none of ${ctx.assets.join(', ')}; there is nothing to compare the custom domain with.`);
  }
  reference.url = url;
  ctx.references.set(sha, reference);
  return reference;
}

export function compareFingerprints(expected, actual) {
  const differences = [];
  if (expected.stamp && actual.stamp !== expected.stamp) {
    differences.push([200, 404].includes(actual.stampStatus)
      ? `deploy stamp is ${actual.stamp ? short(actual.stamp) : 'missing'}, expected ${short(expected.stamp)}`
      : `${DEPLOY_STAMP} answered HTTP ${actual.stampStatus ?? 'none'}`);
  }
  if (expected.buildId && actual.buildId !== expected.buildId) {
    differences.push(`Next.js build id is ${actual.buildId || 'missing'}, expected ${expected.buildId}`);
  }
  for (const [path, want] of Object.entries(expected.assets)) {
    if (want.status !== 200) continue;
    const got = actual.assets[path];
    if (!got || got.status !== 200) differences.push(`${path} answered HTTP ${got ? got.status : 'none'}`);
    else if (got.sha256 !== want.sha256) differences.push(`${path} has sha256 ${short(got.sha256)}, expected ${short(want.sha256)}`);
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
// this commit, newest first: the pushes that may have replaced this
// deployment. At most MAX_NEWER_CANDIDATES; truncated tells if more exist.
async function newerCandidates(ctx, head) {
  if (ctx.candidates.has(head)) return ctx.candidates.get(head);
  const result = { commits: [head], truncated: false };
  try {
    const data = await github(ctx, `/repos/${ctx.repo}/compare/${ctx.sha}...${head}`);
    if (data.status === 'ahead') {
      const parents = new Map((data.commits || []).map((commit) => [commit.sha, commit.parents?.[0]?.sha]));
      const chain = [];
      for (let sha = head; sha && sha !== ctx.sha && parents.has(sha); sha = parents.get(sha)) {
        if (chain.length === MAX_NEWER_CANDIDATES) {
          result.truncated = true;
          break;
        }
        chain.push(sha);
      }
      if (chain.length) result.commits = chain;
    }
  } catch (error) {
    ctx.log(`Could not list the commits after ${short(ctx.sha)} (${error.message}); checking the branch head only.`);
    return result;
  }
  ctx.candidates.set(head, result);
  return result;
}

// Whether head contains base and has commits base lacks (compare "ahead").
// A commit GitHub does not know is no newer push of this branch.
async function descends(ctx, base, head) {
  const key = `${base}...${head}`;
  if (!ctx.descendants.has(key)) {
    try {
      const data = await github(ctx, `/repos/${ctx.repo}/compare/${key}`);
      ctx.descendants.set(key, data.status === 'ahead');
    } catch (error) {
      if (error.status !== 404) throw error;
      ctx.descendants.set(key, false);
    }
  }
  return ctx.descendants.get(key);
}

// The newer push whose deployment the custom domain serves, if any. A deploy
// stamp names the served commit exactly: it supersedes this commit only when
// it descends from it and the branch still contains it. Without a stamp, the
// newest pushes' Preview URLs are compared, and only an exact match (a stamp
// or a build id, not files alone) counts.
async function findNewerServingDeployment(ctx, actual) {
  const branch = await github(ctx, `/repos/${ctx.repo}/branches/${encodeURIComponent(ctx.target.branch)}`);
  const head = branch?.commit?.sha;
  if (!SHA.test(head || '') || head === ctx.sha) return null;
  if (actual.stamp) {
    const served = actual.stamp;
    if (served === ctx.sha || !(await descends(ctx, ctx.sha, served))) return null;
    if (served !== head && !(await descends(ctx, served, head))) return null;
    return { sha: served, url: '' };
  }
  const candidates = await newerCandidates(ctx, head);
  ctx.candidatesTruncated = candidates.truncated;
  for (const sha of candidates.commits) {
    const run = await fetchRun(ctx, sha, checkName(ctx.target.project));
    if (run?.status !== 'completed' || run.conclusion !== 'success') continue;
    const reference = await referenceFingerprint(ctx, sha, run);
    if (!reference || !(reference.stamp || reference.buildId)) continue;
    if (compareFingerprints(reference, actual).match) return { sha, url: reference.url };
  }
  return null;
}

function confirmed(ctx, reference, actual) {
  const files = Object.keys(reference.assets).filter((path) => reference.assets[path].status === 200);
  const changed = ctx.changed.filter((path) => files.includes(path));
  const exact = Boolean(reference.stamp || reference.buildId);
  const proven = exact || changed.length > 0;
  let identity = `${listed([
    ...(reference.stamp ? [`deploy stamp ${short(reference.stamp)}`] : []),
    ...(reference.buildId ? [`Next.js build id ${reference.buildId}`] : []),
    `${files.length} files`
  ])} match ${reference.git ? reference.source : reference.url}`;
  if (!exact) {
    identity += changed.length
      ? ` (content only, including ${changed.join(', ')}, which this push changed)`
      : ' (content only: no deploy stamp or build id, and this push changed none of the compared files)';
  }
  if (!proven) {
    ctx.warn(`Deployment identity not proven: ${identity}. ${ctx.target.customDomain} may still serve an older deployment with the same files; the suite runs anyway.`);
  }
  return {
    runTests: true,
    proven,
    deploymentUrl: reference.url,
    customDomain: ctx.target.customDomain,
    identity,
    servedCommit: actual.stamp || '',
    buildId: actual.buildId || ''
  };
}

async function waitForCustomDomain(ctx, run) {
  const domain = ctx.target.customDomain;
  const ours = previewUrl(run, ctx.target.project);
  const deadline = ctx.now() + ctx.propagationTimeoutMs;
  let reference = null;
  let unreadable = 'nothing read yet';
  let differences = ['nothing compared yet'];
  for (;;) {
    if (!reference) {
      try {
        reference = await referenceFingerprint(ctx, ctx.sha, run);
      } catch (error) {
        if (!error.transient) throw error;
        unreadable = error.message;
        ctx.log(`Could not read this deployment yet: ${error.message}`);
      }
    }
    const actual = await siteFingerprint(ctx, domain);
    if (reference) {
      const result = compareFingerprints(reference, actual);
      if (result.match) return confirmed(ctx, reference, actual);
      differences = result.differences;
    }
    // Checked even while this deployment cannot be read: a newer push's
    // deployment may be what the custom domain serves.
    const newer = await findNewerServingDeployment(ctx, actual).catch((error) => {
      ctx.log(`Could not check for a newer deployment: ${error.message}`);
      return null;
    });
    if (newer) {
      return {
        runTests: false,
        deploymentUrl: ours,
        customDomain: domain,
        supersededBy: newer.sha,
        supersededUrl: newer.url,
        identity: newer.url
          ? `${domain} already serves ${newer.url}, the deployment of newer commit ${newer.sha}`
          : `${domain} already serves the deployment of newer commit ${newer.sha}, named by its deploy stamp`
      };
    }
    if (ctx.now() >= deadline) {
      const within = `within ${minutes(ctx.propagationTimeoutMs)} of it finishing`;
      if (!reference) {
        const what = ctx.previewBlocked ? `the files of commit ${ctx.sha} from GitHub` : `the deployment of ${ctx.sha} at ${ours}`;
        throw new Error(`Could not read ${what} ${within}, so ${domain} was never compared with it, and no newer push's deployment is served either. Last problem: ${unreadable}.`);
      }
      const hints = [];
      if (reference.stamp && !actual.stamp && [200, 404].includes(actual.stampStatus)) {
        hints.push(`The served deployment has no deploy stamp: it predates the stamp, or its build ran without CF_PAGES_COMMIT_SHA, which app/package.json postbuild writes to ${DEPLOY_STAMP}.`);
      }
      if (!actual.stamp && ctx.candidatesTruncated) {
        hints.push(`Only the ${MAX_NEWER_CANDIDATES} newest pushes after it were checked for the served deployment, which has no deploy stamp to name its commit.`);
      }
      throw new Error(`${domain} did not serve the deployment of ${ctx.sha} ${within}, and no newer push's deployment is served either. Last differences: ${differences.join('; ')}. ${hints.map((hint) => `${hint} `).join('')}A rollback or a promoted older deployment in Cloudflare Pages would cause this.`);
    }
    if (reference) ctx.log(`${domain} does not serve this deployment yet: ${differences.join('; ')}`);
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
  ctx.changed = changedAssets(push.files);
  ctx.assets = [...new Set([...FIXED_ASSETS, ...ctx.changed])];
  ctx.log(`Waiting for ${names.map((name) => `"${name}"`).join(' and ')} on ${ctx.sha}, then for ${ctx.target.customDomain} to serve it (comparing ${DEPLOY_STAMP}, the build id and ${ctx.assets.join(', ')}).`);
  const runs = await waitForChecks(ctx, names);
  return waitForCustomDomain(ctx, runs[names[0]]);
}

// After the suite: is the deployment it was confirmed against still served?
// Reads the deploy stamp and the build id once, without retrying.
export async function verifyServedDeployment(options) {
  const ctx = createContext(options, { requireToken: false });
  const commit = options.servedCommit || '';
  const buildId = options.buildId || '';
  if (commit && !SHA.test(commit)) throw new Error(`Invalid served commit "${commit}"; expected a full 40 character SHA or nothing.`);
  const domain = ctx.target.customDomain;
  if (!commit && !buildId) {
    return { status: 'unchecked', message: `Nothing to recheck on ${domain}: the deployment was confirmed without a deploy stamp or build id` };
  }
  const differences = [];
  const unread = [];
  if (commit) {
    const response = await fetchSite(ctx, `${domain}/${DEPLOY_STAMP}`);
    const stamp = parseStamp(response);
    if (![200, 404].includes(response.status)) unread.push(`HTTP ${response.status} for ${DEPLOY_STAMP}`);
    else if (stamp !== commit) differences.push(`deploy stamp is ${stamp ? short(stamp) : 'missing'}, expected ${short(commit)}`);
  }
  if (buildId) {
    const served = await readBuildId(ctx, domain);
    if (!served.buildId && served.buildIdStatuses.some((status) => status !== 404)) {
      unread.push(`HTTP ${served.buildIdStatuses.join(', ')} for ${BUILD_ID_PAGES.join(', ')}`);
    } else if (served.buildId !== buildId) {
      differences.push(`Next.js build id is ${served.buildId || 'missing'}, expected ${buildId}`);
    }
  }
  if (differences.length) {
    return { status: 'changed', message: `${domain} no longer serves the deployment the suite started against: ${differences.join('; ')}` };
  }
  if (unread.length) return { status: 'unknown', message: `Could not recheck ${domain}: ${unread.join('; ')}` };
  return { status: 'unchanged', message: `${domain} still serves the deployment the suite started against` };
}

export function outputLines(result) {
  return [
    `run_tests=${result.runTests ? 'true' : 'false'}`,
    `deployment_url=${result.deploymentUrl || ''}`,
    `custom_domain=${result.customDomain || ''}`,
    `superseded_by=${result.supersededBy || ''}`,
    `served_commit=${result.servedCommit || ''}`,
    `build_id=${result.buildId || ''}`
  ];
}

export function parseArgs(argv) {
  const allowed = new Set(['mode', 'repo', 'sha', 'env', 'before', 'forced', 'served-commit', 'build-id']);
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
const summarize = (line) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

async function waitCommand(args) {
  const result = await waitForPagesDeploy({
    ...args,
    forced: args.forced === 'true',
    token: process.env.GITHUB_TOKEN,
    apiUrl: process.env.GITHUB_API_URL,
    accessClientId: process.env.CF_ACCESS_CLIENT_ID,
    accessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET
  });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${outputLines(result).join('\n')}\n`);
  if (!result.runTests) {
    console.log(`::notice title=Superseded by a newer push::${escapeCommand(`${result.identity}. Skipping the end to end tests for ${args.sha}; the run for the newer push covers that deployment.`)}`);
    summarize(`Superseded by a newer push: ${result.identity}. End to end tests skipped for \`${args.sha}\`.`);
  } else if (result.proven) {
    console.log(`Deployment confirmed: ${result.identity}.`);
    summarize(`Post deploy target confirmed for \`${args.sha}\`: ${result.identity}.`);
  } else {
    summarize(`Post deploy target NOT proven for \`${args.sha}\`: ${result.identity}. The suite ran anyway.`);
  }
}

// The check after the suite only ever warns: it never fails the job.
async function verifyCommand(args) {
  try {
    const result = await verifyServedDeployment({ ...args, servedCommit: args['served-commit'], buildId: args['build-id'] });
    if (result.status === 'unchanged') console.log(`${result.message}.`);
    else if (result.status === 'unchecked') console.log(`::notice title=Deployment not rechecked::${escapeCommand(result.message)}`);
    else if (result.status === 'changed') {
      console.log(`::warning title=Deployment changed during the suite::${escapeCommand(`${result.message}. Another deployment went live while the suite ran, so some results may come from it.`)}`);
    } else console.log(`::warning title=Deployment not rechecked::${escapeCommand(result.message)}`);
    summarize(`After the suite: ${result.message}.`);
  } catch (error) {
    console.log(`::warning title=Deployment not rechecked::${escapeCommand(error.message)}`);
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  const mode = args.mode || 'wait';
  if (mode === 'verify') return verifyCommand(args);
  if (mode !== 'wait') throw new Error(`Unknown mode "${mode}"; expected wait or verify.`);
  return waitCommand(args);
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.log(`::error title=Post deploy wait failed::${escapeCommand(error.message)}`);
    process.exitCode = 1;
  });
}
