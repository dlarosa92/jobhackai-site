// The dashboard's usage request authenticates with the signed in user's token.
// It used to read a localStorage key that no production code ever wrote, so it
// never ran; the fixture used to seed that key, which hid the defect.
// Run: node --test app/tests/ui/dashboard-usage-token.test.cjs
// PREVIEW_TEST_BROWSER=webkit runs the same check in WebKit.
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {chromium, webkit} = require('@playwright/test');
const {startFixtureServer} = require('./fixture-server.cjs');
let browser, server, base;

before(async () => {
  server = startFixtureServer({port:0, bootstrap:"window.JHA_CONFIG={GA_ID:'',CLARITY_ID:''};", apiHandler(req,res,url) {
    if (url.pathname !== '/api/cookie-consent') return false;
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end(JSON.stringify({ok:true,consent:null}));
    return true;
  }});
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  const engine = process.env.PREVIEW_TEST_BROWSER || 'chromium';
  assert.ok(['chromium','webkit'].includes(engine));
  browser = await ({chromium,webkit})[engine].launch({headless:true});
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve=>server.close(resolve));
});

test('the dashboard usage request carries the signed in user token', async t => {
  const context = await browser.newContext({viewport:{width:1280,height:900}, reducedMotion:'reduce'});
  t.after(async()=>{ await context.unrouteAll({behavior:'wait'}); await context.close(); });
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const usage = page.waitForRequest(request => new URL(request.url()).pathname === '/api/usage', {timeout:15000});
  await page.goto(base + '/dashboard.html?plan=free');
  const request = await usage;
  assert.equal(request.method(), 'POST');
  assert.equal(request.headers().authorization, 'Bearer fixture-token');
  assert.equal(await page.evaluate(() => localStorage.getItem('firebase-id-token')), null);
  assert.deepEqual(errors, []);
});
