// QA-F37: an account whose address is not verified deletes itself from the
// verify email page. The shipped page, js/verify-email.js and the shared
// js/account-deletion-dialog-v2.js run intact; Firebase is a fixture and every
// API answer is synthetic. No request leaves the machine and no email is sent
// (the fixture's sendVerificationEmail throws if anything calls it).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const root = process.env.UI_SOURCE_ROOT || path.resolve(__dirname, '../../..');
const origin = 'http://localhost:4182';
const browserType = process.env.AUTH_TEST_BROWSER === 'webkit' ? webkit : chromium;
// Scripts served from the repository; every other /js/ file answers empty.
const SHIPPED = ['/js/verify-email.js', '/js/auth-tool-return.js', '/js/signup-follow-up.js', '/js/signup-receipt.js', '/js/account-deletion-dialog-v2.js'];
const DELETED = 'Your account and saved tool content have been deleted. Required billing and security records are retained.';
const UNPAID = 'Unpaid balance: $12.34. Deleting your account cancels this balance, and you will not be charged for it.';
let browser;
before(async () => { browser = await browserType.launch({ headless: true }); });
after(async () => { await browser?.close(); });

// preview: 'unpaid' | 'none' | 'missing' (404, an older server) | 'slow' (answers after the limit)
// deletion: 'complete' | 'held' | 'sign_in_again' (the live account no longer matches the token)
const SIGN_IN_AGAIN = 'Nothing was deleted. Your account has changed since you signed in. <b>Please sign in again</b>, then retry.';
async function verifyPage(t, { verified = false, preview = 'unpaid', previewDelayMs = 0, deletion = 'complete' } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(8000);
  t.after(async () => { await context.unrouteAll({ behavior: 'ignoreErrors' }); await context.close(); });
  const requests = [], errors = [], dialogs = [];
  await context.addInitScript(({ verified }) => {
    if (location.pathname !== '/verify-email.html') return;
    window.__fixture = { signOuts: 0, tokens: [] };
    // Records whether each token was asked for fresh (getIdToken(true)).
    let user = { uid: 'synthetic-user', email: 'synthetic@example.test', emailVerified: verified, provider: 'password',
      getIdToken: async force => { window.__fixture.tokens.push(force === true ? 'fresh' : 'current'); return 'synthetic-token'; }, reload: async () => {} };
    window.__authFixture = {
      getCurrentUser: () => user,
      waitForAuthReady: async () => user,
      isEmailPasswordUser: u => u?.provider === 'password',
      signOut: async () => { window.__fixture.signOuts++; user = null; },
      sendVerificationEmail: async () => { throw Error('Fixture must never send an email'); }
    };
    // Only the page's own auth module may be used by the dialog.
    window.FirebaseAuthManager = { getCurrentUser: () => { throw Error('global auth used'); }, signOut: async () => { throw Error('global auth used'); } };
  }, { verified });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      requests.push({ path: url.pathname, method: req.method(), authorization: req.headers().authorization || null });
      if (url.pathname === '/api/user/delete-preview') {
        if (previewDelayMs) await new Promise(resolve => setTimeout(resolve, previewDelayMs));
        if (preview === 'missing') return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
        const amounts = preview === 'none' ? [] : [{ currency: 'usd', amountDue: 1234 }];
        return route.fulfill({ json: { ok: true, unpaid: { known: true, amounts } } }).catch(() => {});
      }
      if (url.pathname === '/api/user/delete' && req.method() === 'POST') {
        if (deletion === 'sign_in_again') {
          return route.fulfill({ status: 401, json: { ok: false, code: 'sign_in_again', error: SIGN_IN_AGAIN } });
        }
        if (deletion === 'held') {
          return route.fulfill({ status: 202, json: { ok: true, status: 'pending', code: 'billing_unconfirmed', identityRemoved: false,
            reference: 'fixture-reference', message: 'Your deletion request is saved. Fixture held wording.' } });
        }
        return route.fulfill({ json: { ok: true, status: 'complete', identityRemoved: true, reference: 'fixture-reference', message: DELETED } });
      }
      return route.fulfill({ status: 404, json: { error: 'Unexpected fixture API request' } });
    }
    if (url.pathname === '/js/firebase-auth.js') {
      return route.fulfill({ contentType: 'application/javascript', body: 'export default window.__authFixture;' });
    }
    if (url.pathname.startsWith('/js/') && !SHIPPED.includes(url.pathname)) {
      return route.fulfill({ contentType: 'application/javascript', body: '' });
    }
    if (url.pathname !== '/verify-email.html' && !/^\/(css|js|assets)\//.test(url.pathname)) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Local destination</title>' });
    }
    const file = path.resolve(root, '.' + url.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto(origin + '/verify-email.html');
  await page.locator('#verifyEmailText').filter({ hasText: 'synthetic@example.test' }).waitFor();
  return { page, requests, errors, dialogs };
}

test('an unverified account deletes itself from the verify page: balance shown, confirmed on screen, signed out, then login', async t => {
  const { page, requests, errors, dialogs } = await verifyPage(t, { previewDelayMs: 600 });
  const link = page.getByRole('link', { name: 'Delete this account' });
  await link.click();
  const dialog = page.locator('#delete-account-modal');
  await dialog.waitFor();
  // The balance is checked first; the button waits for the answer.
  await assert.doesNotReject(dialog.getByText('Checking for an unpaid balance...').waitFor());
  assert.equal(await page.locator('#delete-modal-confirm').isDisabled(), true);
  await dialog.getByText(UNPAID).waitFor();
  assert.equal(await page.locator('#delete-modal-confirm').isEnabled(), true);
  await page.locator('#delete-modal-confirm').click();
  await dialog.getByText(DELETED).waitFor();
  assert.equal(await page.evaluate(() => window.__fixture.signOuts), 1);
  assert.equal(await page.evaluate(() => localStorage.length), 0);
  // Only the deletion request asks for a fresh token.
  assert.deepEqual(await page.evaluate(() => window.__fixture.tokens), ['current', 'fresh']);
  // The confirmation stays until the person moves on (or a few seconds pass).
  await page.locator('#delete-modal-continue').click();
  await page.waitForURL(origin + '/login.html');
  assert.deepEqual(requests, [
    { path: '/api/user/delete-preview', method: 'GET', authorization: 'Bearer synthetic-token' },
    { path: '/api/user/delete', method: 'POST', authorization: 'Bearer synthetic-token' }
  ]);
  assert.deepEqual(dialogs, []);
  assert.deepEqual(errors, []);
});

test('a request the server asks to sign in again for says so in the dialog, signs out and goes to login, with nothing deleted', async t => {
  const { page, requests, errors, dialogs } = await verifyPage(t, { preview: 'none', deletion: 'sign_in_again' });
  await page.getByRole('link', { name: 'Delete this account' }).click();
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.locator('#delete-modal-confirm').click();
  const dialog = page.locator('#delete-account-modal');
  await dialog.getByText('Please sign in again', { exact: true }).waitFor();
  // The server's words are shown as text, never as markup.
  assert.equal(await page.locator('#delete-modal-text').textContent(), SIGN_IN_AGAIN);
  assert.equal(await page.locator('#delete-modal-text b').count(), 0);
  assert.equal(await page.locator('#delete-modal-confirm').count(), 0);
  assert.equal(await page.evaluate(() => window.__fixture.signOuts), 1);
  await page.locator('#delete-modal-continue').click();
  await page.waitForURL(origin + '/login.html');
  assert.equal(requests.filter(r => r.path === '/api/user/delete').length, 1);
  assert.deepEqual(dialogs, []);
  assert.deepEqual(errors, []);
});

test('no balance line when there is none, when the preview is missing, or when it answers too late', async t => {
  for (const [preview, previewDelayMs] of [['none', 0], ['missing', 0], ['slow', 6500]]) {
    const { page, errors } = await verifyPage(t, { preview, previewDelayMs });
    await page.getByRole('link', { name: 'Delete this account' }).click();
    const confirm = page.locator('#delete-modal-confirm');
    await confirm.waitFor();
    // Enabled once the check answers or gives up after 5 seconds.
    await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false, null, { timeout: 7000 });
    assert.equal(await page.locator('#delete-modal-balance').isVisible(), false, preview);
    assert.equal(await page.locator('#delete-account-modal').getByText(/unpaid/i).count(), 0, preview);
    // Cancel closes the dialog while nothing is running.
    await page.locator('#delete-modal-cancel').click();
    assert.equal(await page.locator('#delete-account-modal').count(), 0);
    assert.deepEqual(errors, [], preview);
  }
});

test('a held request shows its saved message and keeps the sign in, as account settings does', async t => {
  const { page, requests, errors, dialogs } = await verifyPage(t, { preview: 'none', deletion: 'held' });
  await page.getByRole('link', { name: 'Delete this account' }).click();
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.locator('#delete-modal-confirm').click();
  await page.locator('#delete-modal-confirm').filter({ hasText: 'Check Deletion Status' }).waitFor();
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /Fixture held wording[\s\S]*Reference: fixture-reference/);
  assert.equal(await page.evaluate(() => window.__fixture.signOuts), 0);
  assert.equal(new URL(page.url()).pathname, '/verify-email.html');
  assert.equal(requests.filter(r => r.path === '/api/user/delete').length, 1);
  assert.deepEqual(errors, []);
});

test('a verified account is not offered deletion on the verify page', async t => {
  const { page, requests, errors } = await verifyPage(t, { verified: true });
  assert.equal(await page.locator('#verifyDeleteAccount').isVisible(), false);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});
