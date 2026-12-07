import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULTS, DEPLOY_STAMP, FIXED_ASSETS, MAX_CHANGED_ASSETS, MAX_NEWER_CANDIDATES, changedAssets, checkName,
  createContext, describePush, isAccessChallenge, latestRun, marketingChanged, outputLines, parseArgs, parseStamp,
  previewUrl, verifyServedDeployment, waitForPagesDeploy
} from './wait-for-pages-deploy.mjs';

const REPO = 'example/site';
const sha = (char) => char.repeat(40);
const OURS = sha('a');
const BEFORE = sha('b');
const NEWER = sha('c');
const NEWEST = sha('d');

function summary(previewHost, branchHost) {
  const branch = branchHost
    ? `\n<tr><td><strong>Branch Preview URL:</strong></td><td>\n<a href='https://${branchHost}'>https://${branchHost}</a>\n</td></tr>`
    : '';
  return `<table><tr><td><strong>Latest commit:</strong> </td><td>\n<code>abc1234</code>\n</td></tr>\n<tr><td><strong>Status:</strong></td><td>&nbsp;✅&nbsp; Deploy successful!</td></tr>\n<tr><td><strong>Preview URL:</strong></td><td>\n<a href='https://${previewHost}'>https://${previewHost}</a>\n</td></tr>${branch}\n</table>\n`;
}

function checkRun(project, label, { id = 1, status = 'completed', conclusion = 'success', slug = 'cloudflare-workers-and-pages' } = {}) {
  const host = `${label}.${project}.pages.dev`;
  return {
    id,
    name: checkName(project),
    status,
    conclusion: status === 'completed' ? conclusion : null,
    app: { slug },
    external_id: `${label}-e51a-4891-ab40-aa9014fee5ad`,
    html_url: `https://github.com/${REPO}/runs/${id}`,
    details_url: `https://dash.cloudflare.com/deployments/${label}`,
    output: { summary: summary(host, project.endsWith('marketing-seo') ? `dev0.${project}.pages.dev` : null) }
  };
}

// commit is what the deployment serves as its deploy stamp: a commit, '' (an
// empty stamp, as a build outside Cloudflare Pages writes) or undefined (no
// stamp file, as before the stamp existed).
const deployment = (label, files, buildId, commit) => ({ files, buildId, commit });
const files = (version, extra = {}) => Object.fromEntries([
  ...FIXED_ASSETS.map((path) => [path, `/* ${path} ${version} */`]),
  ...Object.entries(extra)
]);

function clock() {
  let now = 1_000_000;
  return { now: () => now, sleep: async (ms) => { now += ms; }, elapsed: (start = 1_000_000) => now - start };
}

// A 200 response whose body breaks off mid download, like a reset connection.
function brokenBody() {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"total_count":'));
      controller.error(new TypeError('terminated'));
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
}

// A scripted GitHub API plus Cloudflare Pages hosts. Check runs, the served
// deployment and the branch head can change over (fake) time.
function world({ env = 'qa', time = clock() } = {}) {
  const project = env === 'qa' ? 'jobhackai-app-qa' : 'jobhackai-app-dev';
  const customHost = env === 'qa' ? 'qa.jobhackai.io' : 'dev.jobhackai.io';
  const w = {
    time,
    project,
    customHost,
    calls: [],
    runs: [],           // { sha, run, from }
    compares: {},       // 'base...head' -> response body or HTTP status
    head: OURS,
    deployments: {},    // pages.dev host -> { files, buildId, commit }
    serving: [],        // [from, host] pairs, latest applicable wins
    commitFiles: {},    // sha -> files
    accessProtected: false,
    failures: [],       // [url fragment, status] answered once each
    bodyFailures: []    // url fragments answered once each with a broken body
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const notFound = () => new Response('<!DOCTYPE html><html>not found</html>', { status: 404, headers: { 'content-type': 'text/html' } });
  w.servingHost = () => w.serving.filter(([from]) => from <= time.now()).at(-1)?.[1];
  w.fetch = async (url, init = {}) => {
    const u = new URL(url);
    w.calls.push({ url, host: u.hostname, headers: init.headers || {}, redirect: init.redirect });
    const failure = w.failures.findIndex(([fragment]) => url.includes(fragment));
    if (failure !== -1) {
      const [[, status]] = w.failures.splice(failure, 1);
      return json({ message: 'failure' }, status);
    }
    const bodyFailure = w.bodyFailures.findIndex((fragment) => url.includes(fragment));
    if (bodyFailure !== -1) {
      w.bodyFailures.splice(bodyFailure, 1);
      return brokenBody();
    }
    if (u.hostname === 'api.github.com') {
      let match;
      if ((match = /^\/repos\/example\/site\/commits\/([0-9a-f]{40})\/check-runs$/.exec(u.pathname))) {
        const name = u.searchParams.get('check_name');
        const runs = w.runs.filter((entry) => entry.sha === match[1] && entry.from <= time.now()).map((entry) => entry.run)
          .filter((run) => !name || run.name === name);
        return json({ total_count: runs.length, check_runs: runs });
      }
      if ((match = /^\/repos\/example\/site\/compare\/(.+)$/.exec(u.pathname))) {
        const body = w.compares[decodeURIComponent(match[1])];
        if (body === undefined) return json({ message: 'Not Found' }, 404);
        return typeof body === 'number' ? json({ message: 'error' }, body) : json(body);
      }
      if (/^\/repos\/example\/site\/branches\//.test(u.pathname)) return json({ commit: { sha: w.head } });
      if ((match = /^\/repos\/example\/site\/contents\/(.+)$/.exec(u.pathname))) {
        const body = w.commitFiles[u.searchParams.get('ref')]?.[decodeURIComponent(match[1])];
        return body === undefined ? json({ message: 'Not Found' }, 404) : new Response(body);
      }
      return json({ message: 'Not Found' }, 404);
    }
    let host = u.hostname;
    if (host === customHost) host = w.servingHost();
    else if (host.endsWith('.pages.dev') && w.accessProtected && !(init.headers || {})['CF-Access-Client-Id']) {
      return new Response('', { status: 302, headers: { location: `https://team.cloudflareaccess.com/cdn-cgi/access/login/${u.hostname}` } });
    }
    const site = w.deployments[host];
    if (!site) return new Response('missing', { status: 404 });
    const path = u.pathname.slice(1);
    if (path === DEPLOY_STAMP) return site.commit === undefined ? notFound() : new Response(`${site.commit}\n`);
    if (path === 'simple-test') {
      return site.buildId
        ? new Response(`<html><script id="__NEXT_DATA__">{"props":{},"buildId":"${site.buildId}"}</script></html>`, { headers: { 'content-type': 'text/html' } })
        : notFound();
    }
    if (path === 'auth-test') return notFound();
    return site.files[path] === undefined ? notFound() : new Response(site.files[path]);
  };
  w.options = (extra = {}) => ({
    repo: REPO, sha: OURS, env, before: BEFORE, forced: false, token: 'test-token',
    fetch: w.fetch, now: time.now, sleep: time.sleep, log: (line) => w.logs.push(line), ...extra
  });
  w.logs = [];
  w.checkRequests = (name) => w.calls.filter((call) => call.url.includes('/check-runs') && new URL(call.url).searchParams.get('check_name') === name);
  return w;
}

const pushOf = (...names) => ({ status: 'ahead', files: names.map((filename) => ({ filename, status: 'modified' })) });
const DEV_OURS = '56d5025f.jobhackai-app-dev.pages.dev';
const QA_OURS = '0ec828a4.jobhackai-app-qa.pages.dev';

test('the Preview URL is the per deployment URL, never the branch alias or a foreign host', () => {
  const marketing = checkRun('jobhackai-app-marketing-seo', 'd60d7e08');
  assert.equal(previewUrl(marketing, 'jobhackai-app-marketing-seo'), 'https://d60d7e08.jobhackai-app-marketing-seo.pages.dev');
  const app = checkRun('jobhackai-app-dev', '56d5025f');
  assert.equal(previewUrl(app, 'jobhackai-app-dev'), 'https://56d5025f.jobhackai-app-dev.pages.dev');

  const foreign = { ...app, output: { summary: summary('56d5025f.attacker.example') } };
  assert.equal(previewUrl(foreign, 'jobhackai-app-dev'), 'https://56d5025f.jobhackai-app-dev.pages.dev', 'falls back to the deployment id');
  const otherProject = { ...app, output: { summary: summary('56d5025f.jobhackai-app-qa.pages.dev') } };
  assert.equal(previewUrl(otherProject, 'jobhackai-app-dev'), 'https://56d5025f.jobhackai-app-dev.pages.dev');
  assert.throws(() => previewUrl({ ...foreign, external_id: 'not-a-uuid' }, 'jobhackai-app-dev'), /Could not find the deployment Preview URL/);
  const onlyBranch = { ...app, external_id: '', output: { summary: summary('x', 'dev0.jobhackai-app-dev.pages.dev').replace(/<tr><td><strong>Preview URL:[\s\S]*?<\/tr>/, '') } };
  assert.throws(() => previewUrl(onlyBranch, 'jobhackai-app-dev'), /Could not find/);
});

test('only the newest check run from the Cloudflare app counts', () => {
  const name = checkName('jobhackai-app-qa');
  const runs = [
    checkRun('jobhackai-app-qa', '11111111', { id: 5, conclusion: 'failure' }),
    checkRun('jobhackai-app-qa', '22222222', { id: 9 }),
    checkRun('jobhackai-app-qa', '33333333', { id: 12, slug: 'github-actions' }),
    checkRun('jobhackai-app-dev', '44444444', { id: 20 })
  ];
  assert.equal(latestRun(runs, name).id, 9);
  assert.equal(latestRun([], name), null);
});

test('only dev and qa are targets, and inputs are validated before any request', () => {
  const base = { repo: REPO, sha: OURS, token: 't', log: () => {} };
  assert.equal(createContext({ ...base, env: 'dev' }).target.branch, 'dev0');
  assert.equal(createContext({ ...base, env: 'qa' }).target.customDomain, 'https://qa.jobhackai.io');
  for (const env of ['prod', 'main', 'constructor', '', undefined]) {
    assert.throws(() => createContext({ ...base, env }), /production is never a target/);
  }
  assert.throws(() => createContext({ ...base, env: 'qa', sha: 'abc123' }), /40 character/);
  assert.throws(() => createContext({ ...base, env: 'qa', repo: 'not a repo' }), /Invalid repository/);
  assert.throws(() => createContext({ ...base, env: 'qa', token: '' }), /GITHUB_TOKEN/);
  const logs = [];
  const ctx = createContext({ ...base, env: 'qa', accessClientId: 'id-only', log: (line) => logs.push(line) });
  assert.deepEqual(ctx.accessHeaders, {});
  assert.match(logs[0], /^::warning::Only one of/);
  assert.equal(createContext({ ...base, env: 'qa', pollMs: undefined }).pollMs, DEFAULTS.pollMs);
});

test('marketing is awaited when the push touched marketing/ or when that cannot be computed', async () => {
  const w = world();
  const ctx = createContext(w.options());
  const describe = (extra) => describePush(ctx, { before: BEFORE, forced: false, ...extra });

  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/functions/api/x.js', 'js/main.js');
  assert.equal(marketingChanged((await describe()).files), false);
  w.compares[`${BEFORE}...${OURS}`] = pushOf('docs/x.md', 'marketing/blog/post.html');
  assert.equal(marketingChanged((await describe()).files), true);
  w.compares[`${BEFORE}...${OURS}`] = { status: 'ahead', files: [{ filename: 'archive/post.html', previous_filename: 'marketing/post.html', status: 'renamed' }] };
  assert.equal(marketingChanged((await describe()).files), true);

  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  for (const [extra, reason] of [
    [{ before: sha('0') }, /new branch/],
    [{ before: '' }, /new branch/],
    [{ forced: true }, /force push/],
    [{ before: 'HEAD~1' }, /unrecognised/]
  ]) {
    const push = await describe(extra);
    assert.equal(push.files, null);
    assert.match(push.reason, reason);
    assert.equal(marketingChanged(push.files), true);
  }
  w.compares[`${BEFORE}...${OURS}`] = { status: 'diverged', files: [] };
  assert.equal((await describe()).files, null);
  w.compares[`${BEFORE}...${OURS}`] = { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => ({ filename: `app/${i}.js` })) };
  assert.match((await describe()).reason, /truncated/);
  w.compares[`${BEFORE}...${OURS}`] = 502;
  assert.match((await describe()).reason, /compare failed/);
  delete w.compares[`${BEFORE}...${OURS}`];
  assert.match((await describe()).reason, /HTTP 404/);

  // GitHub may leave the file list out; that is an unknown change set, not an
  // empty one.
  w.compares[`${BEFORE}...${OURS}`] = { status: 'ahead' };
  const unlisted = await describe();
  assert.equal(unlisted.files, null);
  assert.match(unlisted.reason, /no file list/);
  assert.equal(marketingChanged(unlisted.files), true);
});

test('changed js and css files join the compared set; removed and other files do not', () => {
  const list = [
    { filename: 'js/new-feature.js', status: 'added' },
    { filename: 'css/main.css', status: 'modified' },
    { filename: 'js/old.js', status: 'removed' },
    { filename: 'js/package.json', status: 'modified' },
    { filename: 'app/js/inner.js', status: 'modified' },
    { filename: 'js/navigation.js.bak', status: 'modified' },
    { filename: 'css/main.css', status: 'modified' }
  ];
  assert.deepEqual(changedAssets(list), ['js/new-feature.js', 'css/main.css']);
  assert.deepEqual(changedAssets(null), []);
  const many = Array.from({ length: 40 }, (_, i) => ({ filename: `js/f${i}.js`, status: 'modified' }));
  assert.equal(changedAssets(many).length, MAX_CHANGED_ASSETS);
});

test('Access challenges are recognised from the redirect or the authenticate header', () => {
  assert.equal(isAccessChallenge({ status: 302, location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/x' }), true);
  assert.equal(isAccessChallenge({ status: 302, location: 'https://qa.jobhackai.io/login' }), false);
  assert.equal(isAccessChallenge({ status: 403, wwwAuthenticate: 'Cloudflare-Access resource_metadata="x"' }), true);
  assert.equal(isAccessChallenge({ status: 403, wwwAuthenticate: '' }), false);
  assert.equal(isAccessChallenge({ status: 200 }), false);
});

test('the deploy stamp names a full commit; anything else is no stamp', () => {
  const stamp = (body, status = 200) => parseStamp({ status, body: Buffer.from(body) });
  assert.equal(stamp(`${OURS}\n`), OURS);
  assert.equal(stamp(`  ${OURS.toUpperCase()}\r\n`), OURS);
  assert.equal(stamp('\n'), null, 'a build outside Cloudflare Pages writes an empty stamp');
  assert.equal(stamp('<!DOCTYPE html><html>not found</html>'), null);
  assert.equal(stamp(OURS.slice(0, 12)), null);
  assert.equal(stamp(`${OURS}\n`, 404), null);
});

test('the app build writes the deploy stamp from CF_PAGES_COMMIT_SHA', () => {
  const pkg = JSON.parse(readFileSync(new URL('../app/package.json', import.meta.url), 'utf8'));
  const step = pkg.scripts.postbuild.split(' && ').find((part) => part.includes(`out/${DEPLOY_STAMP}`));
  assert.ok(step, `app/package.json postbuild writes out/${DEPLOY_STAMP}`);
  for (const [value, expected] of [[OURS, OURS], [undefined, null]]) {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-stamp-'));
    try {
      mkdirSync(join(dir, 'out'));
      const env = { PATH: process.env.PATH, ...(value ? { CF_PAGES_COMMIT_SHA: value } : {}) };
      const run = spawnSync('sh', ['-c', step], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(parseStamp({ status: 200, body: readFileSync(join(dir, 'out', DEPLOY_STAMP)) }), expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('waits for the app deployment, then for the custom domain to serve its exact build', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/functions/api/x.js');
  w.deployments[QA_OURS] = deployment('new', files('same'), 'build-new');
  w.deployments['8548a36a.jobhackai-app-qa.pages.dev'] = deployment('old', files('same'), 'build-old');
  w.runs.push({ sha: OURS, from: w.time.now() + 60_000, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.serving.push([0, '8548a36a.jobhackai-app-qa.pages.dev'], [w.time.now() + 120_000, QA_OURS]);

  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(result.proven, true);
  assert.equal(result.deploymentUrl, 'https://0ec828a4.jobhackai-app-qa.pages.dev');
  assert.equal(result.customDomain, 'https://qa.jobhackai.io');
  assert.match(result.identity, /build id build-new and 5 files/);
  assert.ok(w.time.elapsed() >= 120_000, 'identical files alone did not end the wait; the build id did');
  assert.equal(w.checkRequests(checkName('jobhackai-app-marketing-seo')).length, 0, 'marketing unchanged, not awaited');
  assert.ok(w.logs.some((line) => /does not serve this deployment yet: Next.js build id is build-old/.test(line)));

  const siteCalls = w.calls.filter((call) => call.host !== 'api.github.com');
  const probes = siteCalls.map((call) => new URL(call.url).searchParams.get('deploy_probe'));
  assert.ok(probes.every(Boolean));
  assert.equal(new Set(probes).size, probes.length, 'every site request is cache busted uniquely');
  assert.ok(siteCalls.every((call) => call.headers['cache-control'] === 'no-cache' && call.headers.pragma === 'no-cache' && call.redirect === 'manual'));
  assert.ok(siteCalls.some((call) => new URL(call.url).pathname === `/${DEPLOY_STAMP}`), 'the deploy stamp is read');
  assert.deepEqual(outputLines(result), [
    'run_tests=true',
    'deployment_url=https://0ec828a4.jobhackai-app-qa.pages.dev',
    'custom_domain=https://qa.jobhackai.io',
    'superseded_by=',
    'served_commit=',
    'build_id=build-new'
  ]);
});

test('qa: the deploy stamp, the build id and the files must all match the Preview URL', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours', OURS);
  // An older deployment of the same files: only the stamp and build id differ.
  w.deployments['8548a36a.jobhackai-app-qa.pages.dev'] = deployment('old', files('v1'), 'build-old', BEFORE);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.serving.push([0, '8548a36a.jobhackai-app-qa.pages.dev'], [w.time.now() + 30_000, QA_OURS]);

  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.ok(w.time.elapsed() >= 30_000);
  assert.equal(result.identity, 'deploy stamp aaaaaaaaaaaa, Next.js build id build-ours and 5 files match https://0ec828a4.jobhackai-app-qa.pages.dev');
  assert.ok(w.logs.some((line) => /does not serve this deployment yet: deploy stamp is bbbbbbbbbbbb, expected aaaaaaaaaaaa; Next\.js build id is build-old/.test(line)));
  assert.deepEqual(outputLines(result).slice(4), [`served_commit=${OURS}`, 'build_id=build-ours']);
});

test('a push that changed marketing/ also waits for the marketing deployment', async () => {
  const w = world({ env: 'dev' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('marketing/index.html');
  w.deployments[DEV_OURS] = deployment('new', files('v2'), 'build-new');
  w.serving.push([0, DEV_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
  w.runs.push({ sha: OURS, from: w.time.now() + 300_000, run: checkRun('jobhackai-app-marketing-seo', 'd60d7e08', { id: 2 }) });

  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.ok(w.time.elapsed() >= 300_000);
  assert.ok(w.checkRequests(checkName('jobhackai-app-marketing-seo')).length > 1);

  const failing = world({ env: 'dev' });
  failing.compares[`${BEFORE}...${OURS}`] = pushOf('marketing/index.html');
  failing.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
  failing.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-marketing-seo', 'd60d7e08', { id: 2, conclusion: 'failure' }) });
  await assert.rejects(waitForPagesDeploy(failing.options()), /"Cloudflare Pages: jobhackai-app-marketing-seo" finished with conclusion "failure"/);
});

test('any conclusion other than success fails clearly', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral']) {
    const w = world({ env: 'qa' });
    w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4', { conclusion }) });
    await assert.rejects(waitForPagesDeploy(w.options()), (error) => {
      assert.match(error.message, new RegExp(`conclusion "${conclusion}"`));
      assert.match(error.message, /dash\.cloudflare\.com\/deployments\/0ec828a4/);
      return true;
    });
  }
});

test('gives up after about 20 minutes when the deployment never reports', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4', { status: 'in_progress' }) });
  await assert.rejects(waitForPagesDeploy(w.options()), /Timed out after 20 minutes waiting for "Cloudflare Pages: jobhackai-app-qa" \(in_progress\)/);
  assert.ok(w.time.elapsed() >= DEFAULTS.deployTimeoutMs && w.time.elapsed() <= DEFAULTS.deployTimeoutMs + DEFAULTS.pollMs);

  const silent = world({ env: 'qa' });
  silent.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  await assert.rejects(waitForPagesDeploy(silent.options()), /\(not reported yet\)/);
});

test('temporary GitHub API errors are retried while polling', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('new', files('v1'), 'build-new');
  w.serving.push([0, QA_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.failures.push(['/check-runs', 502], ['/check-runs', 429]);
  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(w.logs.filter((line) => /temporary GitHub API error/.test(line)).length, 2);

  const denied = world({ env: 'qa' });
  denied.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  denied.failures.push(['/check-runs', 401]);
  await assert.rejects(waitForPagesDeploy(denied.options()), /HTTP 401/);
});

test('a GitHub response whose body breaks off mid download is retried like any temporary error', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours', OURS);
  w.serving.push([0, QA_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.bodyFailures.push('/check-runs', '/check-runs');
  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(w.logs.filter((line) => /temporary GitHub API error: GitHub API \/repos\/example\/site\/commits\/a{40}\/check-runs\?\S+ body failed: terminated/.test(line)).length, 2);
});

test('dev: identical files are not enough; the custom domain must serve this commit as its deploy stamp', async () => {
  // The custom domain keeps serving an older deployment whose compared files
  // equal this commit's (most pushes change none of them), stamped by an
  // older commit or not stamped at all.
  for (const oldStamp of [BEFORE, undefined]) {
    const w = world({ env: 'dev' });
    w.accessProtected = true;
    w.compares[`${BEFORE}...${OURS}`] = pushOf('app/pages/dashboard.js');
    w.commitFiles[OURS] = files('same');
    w.deployments[DEV_OURS] = deployment('ours', files('same'), 'build-ours', OURS);
    w.deployments['11111111.jobhackai-app-dev.pages.dev'] = deployment('old', files('same'), 'build-old', oldStamp);
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
    w.serving.push([0, '11111111.jobhackai-app-dev.pages.dev']);
    await assert.rejects(waitForPagesDeploy(w.options()), (error) => {
      assert.match(error.message, /^https:\/\/dev\.jobhackai\.io did not serve the deployment of a{40} within 5 minutes/);
      assert.match(error.message, new RegExp(`deploy stamp is ${oldStamp ? 'b{12}' : 'missing'}, expected a{12}`));
      if (!oldStamp) assert.match(error.message, /CF_PAGES_COMMIT_SHA/);
      return true;
    });
    assert.ok(w.time.elapsed() >= DEFAULTS.propagationTimeoutMs, 'it waited instead of confirming');
  }
});

test('dev: confirms once the custom domain serves this commit, including the files the push changed', async () => {
  const w = world({ env: 'dev' });
  w.accessProtected = true;
  w.compares[`${BEFORE}...${OURS}`] = pushOf('js/new-feature.js');
  const ours = files('same', { 'js/new-feature.js': 'feature v2' });
  w.commitFiles[OURS] = ours;
  w.deployments[DEV_OURS] = deployment('ours', ours, 'build-ours', OURS);
  // Before the stamp existed, then this commit's stamp with a stale copy of
  // the changed file (a cache that ignored the probe), then the deployment.
  w.deployments['11111111.jobhackai-app-dev.pages.dev'] = deployment('old', files('same', { 'js/new-feature.js': 'feature v1' }), 'build-old');
  w.deployments['22222222.jobhackai-app-dev.pages.dev'] = deployment('stale', files('same', { 'js/new-feature.js': 'feature v1' }), 'build-ours', OURS);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
  w.serving.push(
    [0, '11111111.jobhackai-app-dev.pages.dev'],
    [w.time.now() + 30_000, '22222222.jobhackai-app-dev.pages.dev'],
    [w.time.now() + 60_000, DEV_OURS]
  );

  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(result.proven, true);
  assert.equal(result.identity, 'deploy stamp aaaaaaaaaaaa and 6 files match the files of commit aaaaaaaaaaaa');
  assert.equal(result.servedCommit, OURS);
  assert.ok(w.time.elapsed() >= 60_000, 'neither the unstamped deployment nor the stale file ended the wait');
  assert.ok(w.logs.some((line) => /does not serve this deployment yet: deploy stamp is missing, expected a{12}/.test(line)));
  assert.ok(w.logs.some((line) => /does not serve this deployment yet: js\/new-feature\.js has sha256/.test(line)));
  assert.ok(w.logs.some((line) => /^https:\/\/56d5025f\.jobhackai-app-dev\.pages\.dev is behind Cloudflare Access/.test(line)), 'expected on dev, so not a warning');
  assert.ok(!w.logs.some((line) => line.startsWith('::warning::')));
  const previewRequests = w.calls.filter((call) => call.host === DEV_OURS);
  assert.equal(previewRequests.length, 1, 'the preview is not hammered once it is known to be protected');
  assert.ok(w.calls.some((call) => call.url.includes('/contents/js/new-feature.js?ref=' + OURS) && call.headers.accept === 'application/vnd.github.raw'));
});

test('the Access service token is sent to the Preview URL only', async () => {
  const w = world({ env: 'dev' });
  w.accessProtected = true;
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[DEV_OURS] = deployment('new', files('v1'), 'build-new', OURS);
  w.serving.push([0, DEV_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });

  const result = await waitForPagesDeploy(w.options({ accessClientId: 'client-id', accessClientSecret: 'client-secret' }));
  assert.equal(result.runTests, true);
  assert.match(result.identity, /^deploy stamp a{12}, Next\.js build id build-new and 5 files match https:\/\/56d5025f/);
  for (const call of w.calls) {
    const sent = 'CF-Access-Client-Secret' in call.headers;
    assert.equal(sent, call.host === DEV_OURS, `${call.host} ${sent ? 'received' : 'missed'} the token`);
  }
  assert.ok(w.calls.every((call) => call.host !== 'api.github.com' || call.headers.authorization === 'Bearer test-token'));
  assert.ok(w.calls.every((call) => call.host === 'api.github.com' || !('authorization' in call.headers)), 'the GitHub token never reaches a site');
});

test('a deployment already replaced by a newer push is reported as superseded', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.head = NEWEST;
  w.compares[`${OURS}...${NEWEST}`] = {
    status: 'ahead',
    commits: [
      { sha: sha('e'), parents: [{ sha: OURS }] },
      { sha: NEWER, parents: [{ sha: OURS }, { sha: sha('e') }] },
      { sha: NEWEST, parents: [{ sha: NEWER }] }
    ]
  };
  w.deployments[QA_OURS] = deployment('ours', files('same'), 'build-ours');
  w.deployments['94e5d2ac.jobhackai-app-qa.pages.dev'] = deployment('newer', files('same'), 'build-newer');
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.runs.push({ sha: NEWER, from: 0, run: checkRun('jobhackai-app-qa', '94e5d2ac', { id: 2 }) });
  w.runs.push({ sha: NEWEST, from: 0, run: checkRun('jobhackai-app-qa', 'deadbeef', { id: 3, status: 'in_progress' }) });
  w.serving.push([0, '94e5d2ac.jobhackai-app-qa.pages.dev']);

  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, false);
  assert.equal(result.supersededBy, NEWER);
  assert.equal(result.supersededUrl, 'https://94e5d2ac.jobhackai-app-qa.pages.dev');
  assert.match(result.identity, /already serves https:\/\/94e5d2ac\.jobhackai-app-qa\.pages\.dev, the deployment of newer commit c{40}/);
  assert.deepEqual(outputLines(result).slice(0, 1), ['run_tests=false']);
  assert.equal(outputLines(result)[3], `superseded_by=${NEWER}`);
  assert.equal(w.checkRequests(checkName('jobhackai-app-qa')).filter((call) => call.url.includes(sha('e'))).length, 0, 'merged side branch commits are not candidates');
});

test('dev: a newer push named by the deploy stamp supersedes this one', async () => {
  // Without the Access token only the stamp can tell whose deployment is
  // served, whether or not the newer push changed a compared file.
  for (const newerFiles of [files('same'), files('same', { 'js/feature.js': 'feature v3' })]) {
    const w = world({ env: 'dev' });
    w.accessProtected = true;
    w.compares[`${BEFORE}...${OURS}`] = pushOf('js/feature.js');
    w.head = NEWER;
    w.compares[`${OURS}...${NEWER}`] = { status: 'ahead', commits: [{ sha: NEWER, parents: [{ sha: OURS }] }] };
    w.commitFiles[OURS] = files('same', { 'js/feature.js': 'feature v2' });
    w.deployments[DEV_OURS] = deployment('ours', w.commitFiles[OURS], 'build-ours', OURS);
    w.deployments['94e5d2ac.jobhackai-app-dev.pages.dev'] = deployment('newer', newerFiles, 'build-newer', NEWER);
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
    w.serving.push([0, '94e5d2ac.jobhackai-app-dev.pages.dev']);

    const result = await waitForPagesDeploy(w.options());
    assert.equal(result.runTests, false);
    assert.equal(result.supersededBy, NEWER);
    assert.equal(result.supersededUrl, '');
    assert.equal(result.identity, `https://dev.jobhackai.io already serves the deployment of newer commit ${NEWER}, named by its deploy stamp`);
    assert.equal(result.deploymentUrl, 'https://56d5025f.jobhackai-app-dev.pages.dev');
    assert.equal(w.time.elapsed(), 0);
  }
});

test('a stamped deployment that is older, or not on the branch, never supersedes this one', async () => {
  const OTHER = sha('e');
  const scenarios = [
    // served commit, compares that relate it to this commit and to the head
    ['an older push', BEFORE, { [`${OURS}...${BEFORE}`]: { status: 'behind' } }],
    ['a diverged commit', OTHER, { [`${OURS}...${OTHER}`]: { status: 'diverged' } }],
    ['a descendant the branch dropped', OTHER, { [`${OURS}...${OTHER}`]: { status: 'ahead' }, [`${OTHER}...${NEWER}`]: { status: 'diverged' } }]
  ];
  for (const [label, served, compares] of scenarios) {
    const w = world({ env: 'dev' });
    w.accessProtected = true;
    w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
    w.head = NEWER;
    w.compares[`${OURS}...${NEWER}`] = { status: 'ahead', commits: [{ sha: NEWER, parents: [{ sha: OURS }] }] };
    Object.assign(w.compares, compares);
    w.commitFiles[OURS] = files('same');
    w.deployments[DEV_OURS] = deployment('ours', files('same'), 'build-ours', OURS);
    w.deployments['22222222.jobhackai-app-dev.pages.dev'] = deployment('other', files('same'), 'build-other', served);
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-dev', '56d5025f') });
    w.serving.push([0, '22222222.jobhackai-app-dev.pages.dev'], [w.time.now() + 30_000, DEV_OURS]);

    const result = await waitForPagesDeploy(w.options());
    assert.equal(result.runTests, true, label);
    assert.equal(result.supersededBy, undefined, label);
    assert.ok(w.time.elapsed() >= 30_000, `${label}: waited for this deployment`);
  }
});

test('a moved branch whose newer deployment is not live yet still runs the tests for this commit', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.head = NEWER;
  w.compares[`${OURS}...${NEWER}`] = { status: 'ahead', commits: [{ sha: NEWER, parents: [{ sha: OURS }] }] };
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours');
  w.deployments['8548a36a.jobhackai-app-qa.pages.dev'] = deployment('old', files('v0'), 'build-old');
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.runs.push({ sha: NEWER, from: 0, run: checkRun('jobhackai-app-qa', '94e5d2ac', { id: 2, status: 'in_progress' }) });
  w.serving.push([0, '8548a36a.jobhackai-app-qa.pages.dev'], [w.time.now() + 30_000, QA_OURS]);
  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(result.supersededBy, undefined);
});

test('a newer push whose Preview URL matches on files alone does not supersede this one', async () => {
  // Without a deploy stamp or build id, equal files cannot tell whose
  // deployment is served: a newer push may restore older files.
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.head = NEWER;
  w.compares[`${OURS}...${NEWER}`] = { status: 'ahead', commits: [{ sha: NEWER, parents: [{ sha: OURS }] }] };
  w.deployments[QA_OURS] = deployment('ours', files('v1'), null);
  w.deployments['94e5d2ac.jobhackai-app-qa.pages.dev'] = deployment('newer', files('v2'), null);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.runs.push({ sha: NEWER, from: 0, run: checkRun('jobhackai-app-qa', '94e5d2ac', { id: 2 }) });
  w.serving.push([0, '94e5d2ac.jobhackai-app-qa.pages.dev'], [w.time.now() + 30_000, QA_OURS]);
  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.equal(result.supersededBy, undefined);
  assert.ok(w.time.elapsed() >= 30_000);
  assert.ok(w.calls.some((call) => call.host === '94e5d2ac.jobhackai-app-qa.pages.dev'), 'the newer Preview URL was compared');
});

test('a newer push far beyond the newest five is found by its deploy stamp; without stamps the error says how far it looked', async () => {
  const chain = ['1', '2', '3', '4', '5', '6', '7'].map(sha);
  const setup = (stamped) => {
    const w = world({ env: 'qa' });
    w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
    w.head = chain[6];
    w.compares[`${OURS}...${chain[6]}`] = {
      status: 'ahead',
      commits: chain.map((commit, i) => ({ sha: commit, parents: [{ sha: i === 0 ? OURS : chain[i - 1] }] }))
    };
    w.compares[`${OURS}...${chain[0]}`] = { status: 'ahead', commits: [{ sha: chain[0], parents: [{ sha: OURS }] }] };
    w.compares[`${chain[0]}...${chain[6]}`] = { status: 'ahead', commits: [] };
    w.deployments[QA_OURS] = deployment('ours', files('same'), 'build-ours', stamped ? OURS : undefined);
    w.deployments['94e5d2ac.jobhackai-app-qa.pages.dev'] = deployment('first newer', files('same'), 'build-first', stamped ? chain[0] : undefined);
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
    w.runs.push({ sha: chain[0], from: 0, run: checkRun('jobhackai-app-qa', '94e5d2ac', { id: 2 }) });
    w.serving.push([0, '94e5d2ac.jobhackai-app-qa.pages.dev']);
    return w;
  };

  const stamped = await waitForPagesDeploy(setup(true).options());
  assert.equal(stamped.runTests, false);
  assert.equal(stamped.supersededBy, chain[0]);

  await assert.rejects(waitForPagesDeploy(setup(false).options()), (error) => {
    assert.match(error.message, /did not serve the deployment of a{40}/);
    assert.match(error.message, new RegExp(`Only the ${MAX_NEWER_CANDIDATES} newest pushes after it were checked`));
    return true;
  });
});

test('fails after the propagation window when the custom domain never serves this deployment', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours');
  w.deployments['8548a36a.jobhackai-app-qa.pages.dev'] = deployment('old', files('v0'), 'build-old');
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.serving.push([0, '8548a36a.jobhackai-app-qa.pages.dev']);
  await assert.rejects(waitForPagesDeploy(w.options()), (error) => {
    assert.match(error.message, /https:\/\/qa\.jobhackai\.io did not serve the deployment of a{40} within 5 minutes/);
    assert.match(error.message, /js\/main\.js has sha256 [0-9a-f]{12}, expected [0-9a-f]{12}/);
    assert.match(error.message, /Next\.js build id is build-old, expected build-ours/);
    assert.doesNotMatch(error.message, /Only the \d+ newest pushes/);
    return true;
  });
  assert.ok(w.time.elapsed() <= DEFAULTS.propagationTimeoutMs + DEFAULTS.pollMs);
});

test('an unexpected Preview URL answer is retried instead of weakening the comparison', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours');
  w.serving.push([0, QA_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  w.failures.push([`${QA_OURS}/js/navigation.js`, 503], [`${QA_OURS}/${DEPLOY_STAMP}`, 502]);
  const result = await waitForPagesDeploy(w.options());
  assert.equal(result.runTests, true);
  assert.match(result.identity, /build id build-ours and 5 files/);
  assert.ok(w.logs.some((line) => /HTTP 503 for js\/navigation\.js/.test(line)));
  assert.ok(w.logs.some((line) => new RegExp(`HTTP 502 for ${DEPLOY_STAMP.replace('.', '\\.')}`).test(line)));
});

test('a Preview URL stamped with another commit is refused at once', async () => {
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('other', files('v1'), 'build-other', BEFORE);
  w.serving.push([0, QA_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  await assert.rejects(waitForPagesDeploy(w.options()), /https:\/\/0ec828a4\.jobhackai-app-qa\.pages\.dev serves deploy stamp b{40}, but the check run of a{40} names it/);
  assert.equal(w.time.elapsed(), 0);
});

test('a Preview URL that stays unreadable is reported as such, and a newer push can still supersede meanwhile', async () => {
  const breakPreview = (w) => {
    for (let i = 0; i < 100; i++) w.failures.push([`${QA_OURS}/js/main.js`, 503]);
  };
  const w = world({ env: 'qa' });
  w.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  w.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours', OURS);
  w.serving.push([0, QA_OURS]);
  w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  breakPreview(w);
  await assert.rejects(waitForPagesDeploy(w.options()), (error) => {
    assert.match(error.message, /^Could not read the deployment of a{40} at https:\/\/0ec828a4\.jobhackai-app-qa\.pages\.dev within 5 minutes/);
    assert.match(error.message, /never compared/);
    assert.match(error.message, /HTTP 503 for js\/main\.js/);
    assert.doesNotMatch(error.message, /rollback/);
    return true;
  });

  const newer = world({ env: 'qa' });
  newer.compares[`${BEFORE}...${OURS}`] = pushOf('app/x.js');
  newer.head = NEWER;
  newer.compares[`${OURS}...${NEWER}`] = { status: 'ahead', commits: [{ sha: NEWER, parents: [{ sha: OURS }] }] };
  newer.deployments[QA_OURS] = deployment('ours', files('v1'), 'build-ours', OURS);
  newer.deployments['94e5d2ac.jobhackai-app-qa.pages.dev'] = deployment('newer', files('v2'), 'build-newer', NEWER);
  newer.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
  newer.serving.push([0, '94e5d2ac.jobhackai-app-qa.pages.dev']);
  breakPreview(newer);
  const result = await waitForPagesDeploy(newer.options());
  assert.equal(result.runTests, false);
  assert.equal(result.supersededBy, NEWER);
});

test('a match on content alone is only proven when it includes a file this push changed', async () => {
  // A Preview URL without a deploy stamp or build id pages leaves only the
  // files to compare.
  for (const [changed, proven] of [['app/x.js', false], ['js/feature.js', true]]) {
    const w = world({ env: 'qa' });
    w.compares[`${BEFORE}...${OURS}`] = pushOf(changed);
    w.deployments[QA_OURS] = deployment('ours', files('v1', { 'js/feature.js': 'feature v2' }), null);
    w.serving.push([0, QA_OURS]);
    w.runs.push({ sha: OURS, from: 0, run: checkRun('jobhackai-app-qa', '0ec828a4') });
    const result = await waitForPagesDeploy(w.options());
    assert.equal(result.runTests, true, changed);
    assert.equal(result.proven, proven, changed);
    assert.match(result.identity, proven
      ? /^6 files match https:\/\/0ec828a4\S+ \(content only, including js\/feature\.js, which this push changed\)$/
      : /^5 files match https:\/\/0ec828a4\S+ \(content only: no deploy stamp or build id/);
    assert.equal(w.logs.some((line) => line.startsWith('::warning::Deployment identity not proven: ')), !proven, changed);
  }
});

test('verify mode tells whether the custom domain still serves the deployment the suite ran against', async () => {
  const w = world({ env: 'dev' });
  w.deployments[DEV_OURS] = deployment('ours', files('v1'), 'build-ours', OURS);
  w.deployments['94e5d2ac.jobhackai-app-dev.pages.dev'] = deployment('newer', files('v2'), 'build-newer', NEWER);
  w.serving.push([0, DEV_OURS]);
  const verify = (extra) => verifyServedDeployment(w.options({ servedCommit: OURS, buildId: 'build-ours', ...extra }));

  assert.equal((await verify()).status, 'unchanged');
  assert.ok(w.calls.every((call) => !/\/(?:js|css)\//.test(new URL(call.url).pathname)), 'only the stamp and the build id are read');
  assert.equal((await verify({ servedCommit: '', buildId: '' })).status, 'unchecked');

  w.serving.push([w.time.now(), '94e5d2ac.jobhackai-app-dev.pages.dev']);
  const changed = await verify();
  assert.equal(changed.status, 'changed');
  assert.match(changed.message, /deploy stamp is c{12}, expected a{12}; Next\.js build id is build-newer, expected build-ours/);
  assert.equal((await verify({ servedCommit: '' })).status, 'changed', 'a build id alone is checked too');

  w.failures.push(['dev.jobhackai.io/deploy-commit.txt', 503], ['dev.jobhackai.io/simple-test', 503], ['dev.jobhackai.io/auth-test', 503]);
  assert.equal((await verify()).status, 'unknown');
});

test('arguments are strict and the command line refuses production before any request', () => {
  assert.deepEqual(parseArgs(['--repo', REPO, '--sha', OURS, '--env', 'qa', '--before', '', '--forced', 'false']),
    { repo: REPO, sha: OURS, env: 'qa', before: '', forced: 'false' });
  assert.deepEqual(parseArgs(['--mode', 'verify', '--served-commit', OURS, '--build-id', '']),
    { mode: 'verify', 'served-commit': OURS, 'build-id': '' });
  assert.throws(() => parseArgs(['--branch', 'main']), /Unknown argument/);
  assert.throws(() => parseArgs(['--sha']), /Missing value/);
  assert.throws(() => parseArgs(['--sha', '--env']), /Missing value/);

  const script = fileURLToPath(new URL('./wait-for-pages-deploy.mjs', import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_TOKEN: 'unused' }
  });
  const run = cli('--repo', REPO, '--sha', OURS, '--env', 'prod');
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^::error title=Post deploy wait failed::Unknown environment "prod"/m);

  const odd = cli('--mode', 'later', '--repo', REPO, '--sha', OURS, '--env', 'qa');
  assert.equal(odd.status, 1);
  assert.match(odd.stdout, /Unknown mode "later"/);

  // The check after the suite only ever warns; it never fails the job.
  const verify = cli('--mode', 'verify', '--repo', REPO, '--sha', OURS, '--env', 'prod', '--served-commit', OURS);
  assert.equal(verify.status, 0);
  assert.match(verify.stdout, /^::warning title=Deployment not rechecked::Unknown environment "prod"/m);
});
