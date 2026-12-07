// Middleware security-header test suite (standalone, no framework)
// Run: node app/functions/_lib/__tests__/middleware-headers.test.mjs
//
// Guards the voice-interview header carve-out: app/functions/_middleware.js
// force-sets STANDARD_SECURITY_HEADERS on every route (overriding whatever
// the static _headers layer produced), so the same-origin microphone
// exception and the OpenAI Realtime connect-src allowance must be applied
// at the middleware layer or /voice-interview cannot getUserMedia() or POST
// the WebRTC SDP offer to api.openai.com.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequest } from '../../_middleware.js';

async function run(path, { env = {}, nextHeaders = {} } = {}) {
  const res = await onRequest({
    request: { url: `https://dev.jobhackai.io${path}` },
    next: async () => new Response('body', { headers: nextHeaders }),
    env
  });
  return res.headers;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ ${name}`);
    console.error(`     ${err.message}`);
  }
}

console.log('middleware security headers test suite\n');

await test('/voice-interview gets same-origin microphone', async () => {
  const h = await run('/voice-interview');
  assert.equal(h.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=()');
});

await test('/voice-interview.html and trailing slash get the same carve-out', async () => {
  const html = await run('/voice-interview.html');
  assert.equal(html.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=()');
  const slash = await run('/voice-interview/');
  assert.equal(slash.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=()');
});

await test('every other route keeps the locked-down default', async () => {
  for (const path of ['/', '/dashboard', '/pricing', '/api/plan/me']) {
    const h = await run(path);
    assert.equal(h.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()', `path ${path}`);
  }
});

await test('CSP connect-src permits the OpenAI Realtime endpoint', async () => {
  const h = await run('/voice-interview');
  const csp = h.get('content-security-policy') || '';
  const connect = csp.split(';').find((d) => d.trim().startsWith('connect-src')) || '';
  assert.ok(connect.includes('https://api.openai.com'), 'connect-src must include https://api.openai.com');
});

await test('production middleware retains the static analytics policy when overriding asset headers', async () => {
  const staticHeaders = readFileSync(new URL('../../../public/_headers', import.meta.url), 'utf8');
  const expected = staticHeaders.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1];
  assert.ok(expected, 'the deployable static policy exists');
  for (const path of ['/login', '/pricing', '/dashboard', '/voice-interview']) {
    const headers = await run(path, { env: { ENVIRONMENT: 'prod' }, nextHeaders: { 'content-security-policy': "default-src 'none'" } });
    assert.equal(headers.get('content-security-policy'), expected, path);
  }
});

await test('middleware overrides conflicting headers from the asset layer', async () => {
  // Simulates _headers (or an upstream) sending a different value: the
  // middleware's set() must win so behavior is deterministic per route.
  const locked = await run('/dashboard', { nextHeaders: { 'permissions-policy': 'microphone=(self)' } });
  assert.equal(locked.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  const voice = await run('/voice-interview', { nextHeaders: { 'permissions-policy': 'microphone=()' } });
  assert.equal(voice.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=()');
});

await test('silent connection check is non-production only and cannot use the microphone', async () => {
  for (const path of ['/voice-connection-check','/voice-connection-check.html','/voice-connection-check/', '/voice-coaching-check', '/voice-coaching-check.html', '/api/voice/qa-coaching']) {
    for (const environment of [undefined,'prod','production','prd','qa']) {
      let reachedAsset = false;
      const response = await onRequest({request:{url:'https://qa.jobhackai.io'+path},env:{ENVIRONMENT:environment},
        next:async()=>{reachedAsset=true;return new Response('fixture');}});
      assert.equal(response.status,environment==='qa'?200:404);
      assert.equal(reachedAsset,environment==='qa');
      assert.equal(response.headers.get('permissions-policy'),'camera=(), microphone=(), geolocation=()');
    }
  }
});

// QA has to show what production does, so the browser may keep a script
// between visits and restore a page on Back there too.
await test('QA sends the cache header production sends', async () => {
  const fixtures = [
    ['/js/firebase-auth.js', { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=0, must-revalidate' }],
    ['/css/main.css', { 'content-type': 'text/css', 'cache-control': 'public, max-age=0, must-revalidate' }],
    ['/dashboard', { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache' }],
    ['/pricing', { 'content-type': 'text/html; charset=utf-8' }],
    ['/api/plan/me', { 'content-type': 'application/json', 'cache-control': 'no-store' }],
    ['/api/role-templates', { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }],
    ['/api/voice/session', { 'content-type': 'application/json' }]
  ];
  for (const [path, nextHeaders] of fixtures) {
    const production = await run(path, { env: { ENVIRONMENT: 'production' }, nextHeaders });
    const qa = await run(path, { env: { ENVIRONMENT: 'qa' }, nextHeaders });
    assert.equal(qa.get('cache-control'), production.get('cache-control'), path);
    assert.equal(qa.get('pragma'), null, path);
    assert.equal(qa.get('expires'), null, path);
    assert.equal(qa.get('x-qa-mw'), 'hit', path);
    assert.equal(qa.get('x-robots-tag'), 'noindex, nofollow', path);
    assert.equal(production.get('x-qa-mw'), null, path);
  }
  const script = await run('/js/firebase-auth.js', { env: { ENVIRONMENT: 'qa' }, nextHeaders: { 'cache-control': 'public, max-age=0, must-revalidate' } });
  assert.equal(script.get('cache-control'), 'public, max-age=0, must-revalidate');
});

await test('an API answer without a cache header is never stored, in any environment', async () => {
  for (const environment of [undefined, 'dev', 'qa', 'production']) {
    const env = { ENVIRONMENT: environment };
    for (const path of ['/api/voice/session', '/api/accept-terms', '/api']) {
      assert.equal((await run(path, { env })).get('cache-control'), 'no-store', `${environment} ${path}`);
    }
    // A handler's own choice stands.
    assert.equal((await run('/api/role-templates', { env, nextHeaders: { 'cache-control': 'public, max-age=300' } })).get('cache-control'), 'public, max-age=300');
    // Not an API address: the asset layer decides.
    assert.equal((await run('/apiary', { env })).get('cache-control'), null);
    assert.equal((await run('/js/api/x.js', { env })).get('cache-control'), null);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
