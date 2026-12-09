// QA-F40: account settings shows its Delete button from the cached session, so
// the dialog can open before Firebase has restored the signed in user. The
// shared dialog (js/account-deletion-dialog-v2.js) runs intact on a fixture
// page that opens it the way account settings does (no options). Firebase is a
// fixture whose user loads when the test says so, and every API answer is
// synthetic. No request leaves the machine.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const root = process.env.UI_SOURCE_ROOT || path.resolve(__dirname, '../../..');
const origin = 'http://localhost:4183';
const browserType = process.env.AUTH_TEST_BROWSER === 'webkit' ? webkit : chromium;
const DIALOG = '/js/account-deletion-dialog-v2.js';
const UNPAID = 'Unpaid balance: $12.34. Deleting your account cancels this balance, and you will not be charged for it.';
const CHECKING = 'Checking for an unpaid balance...';
let browser;
before(async () => { browser = await browserType.launch({ headless: true }); });
after(async () => { await browser?.close(); });

// Opens the dialog with account settings' own call, before any user has loaded.
// ready: 'loads' (Firebase's wait ends when the test loads the user) |
//        'gives-up' (the wait ends at once with no user, as after its timeout) |
//        'signed-out' (Firebase answers that nobody is signed in) |
//        'never' (the wait never ends)
// manager: 'present' | 'late' (the sign in module loads when the test says so) | 'missing'
// preview: amounts per account, by uid: 'unpaid' | 'none'; previewDelayMs delays each answer
// clock: install Playwright's clock so the test moves the page's timers
async function settingsPage(t, { ready = 'loads', manager = 'present', preview = { a: 'unpaid', b: 'unpaid' }, previewDelayMs = 0, clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(8000);
  t.after(async () => { await context.unrouteAll({ behavior: 'ignoreErrors' }); await context.close(); });
  const requests = [], errors = [], dialogs = [];
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      const authorization = req.headers().authorization || null;
      requests.push({ path: url.pathname, method: req.method(), authorization });
      if (url.pathname === '/api/user/delete-preview') {
        if (previewDelayMs) await new Promise(resolve => setTimeout(resolve, previewDelayMs));
        const who = String(authorization || '').replace('Bearer token-', '');
        const amounts = preview[who] === 'unpaid' ? [{ currency: 'usd', amountDue: 1234 }] : [];
        return route.fulfill({ json: { ok: true, unpaid: { known: true, amounts } } });
      }
      if (url.pathname === '/api/user/delete' && req.method() === 'POST') {
        return route.fulfill({ json: { ok: true, status: 'complete', identityRemoved: true, message: 'Deleted' } });
      }
      return route.fulfill({ status: 404, json: { error: 'Unexpected fixture API request' } });
    }
    if (url.pathname === '/settings.html') {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Settings fixture</title>
<button id="delete-account-link" type="button">Delete Account</button>
<script>
  (function () {
    var users = {
      a: { uid: 'a', getIdToken: async function () { return 'token-a'; } },
      b: { uid: 'b', getIdToken: async function () { return 'token-b'; } }
    };
    var user = null, resolveReady, ready = new Promise(function (r) { resolveReady = r; });
    window.__fixture = { signOuts: 0, waits: [] };
    window.__loadUser = function (id) { user = users[id]; resolveReady(user); };
    var manager = {
      getCurrentUser: function () { return user; },
      waitForAuthReady: async function (ms) {
        window.__fixture.waits.push(ms);
        if (${JSON.stringify(ready)} === 'gives-up') return { _authPending: true };
        if (${JSON.stringify(ready)} === 'signed-out') return null;
        if (${JSON.stringify(ready)} === 'never') return new Promise(function () {});
        return ready;
      },
      signOut: async function () { window.__fixture.signOuts++; user = null; }
    };
    window.__installManager = function () { window.FirebaseAuthManager = manager; };
    if (${JSON.stringify(manager)} === 'present') window.__installManager();
  })();
</script>
<script src="${DIALOG}"></script>
<script>
  // As account-setting.html does.
  document.getElementById('delete-account-link').addEventListener('click', function (e) {
    e.preventDefault();
    window.JobHackAIAccountDeletion.open();
  });
</script>` });
    }
    if (url.pathname === DIALOG) {
      return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(path.join(root, DIALOG)) });
    }
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Local destination</title>' });
  });
  const page = await context.newPage();
  if (clock) await page.clock.install();
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.goto(origin + '/settings.html');
  await page.locator('#delete-account-link').click();
  await page.locator('#delete-account-modal').waitFor();
  const deletes = () => requests.filter(r => r.path === '/api/user/delete');
  const previews = () => requests.filter(r => r.path === '/api/user/delete-preview');
  return { page, requests, errors, dialogs, deletes, previews };
}

const confirmEnabled = page => page.locator('#delete-modal-confirm').isEnabled();

test('a dialog opened before the sign in loads waits for it, then shows the unpaid balance before the button works', async t => {
  const { page, errors, dialogs, deletes, previews } = await settingsPage(t);
  const dialog = page.locator('#delete-account-modal');
  // No user yet: the check waits, and so does the button.
  await page.waitForTimeout(400);
  assert.equal(await dialog.getByText(CHECKING).isVisible(), true);
  assert.equal(await confirmEnabled(page), false);
  assert.equal(previews().length, 0);
  await page.evaluate(() => window.__loadUser('a'));
  await dialog.getByText(UNPAID).waitFor();
  assert.equal(await confirmEnabled(page), true);
  assert.deepEqual(previews().map(r => r.authorization), ['Bearer token-a']);
  await page.locator('#delete-modal-confirm').click();
  await page.waitForURL(origin + '/index.html');
  assert.equal(deletes().length, 1);
  assert.deepEqual(dialogs, []);
  assert.deepEqual(errors, []);
});

test('a sign in that loads after the wait gave up is checked at the press: the balance shows, and only the next press deletes', async t => {
  const { page, errors, dialogs, deletes, previews } = await settingsPage(t, { ready: 'gives-up' });
  const dialog = page.locator('#delete-account-modal');
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  assert.equal(await page.locator('#delete-modal-balance').isVisible(), false);
  await page.evaluate(() => window.__loadUser('a'));
  await page.locator('#delete-modal-confirm').click();
  await dialog.getByText(UNPAID).waitFor();
  assert.equal(previews().length, 1);
  assert.equal(deletes().length, 0, 'nothing is deleted on the press that showed the balance');
  assert.equal(await confirmEnabled(page), true);
  await page.locator('#delete-modal-confirm').click();
  await page.waitForURL(origin + '/index.html');
  assert.equal(deletes().length, 1);
  assert.equal(previews().length, 1, 'the balance is not asked again for the same account');
  assert.deepEqual(dialogs, []);
  assert.deepEqual(errors, []);
});

test('with no balance found at the press, the same press goes on to delete', async t => {
  const { page, errors, deletes, previews } = await settingsPage(t, { ready: 'gives-up', preview: { a: 'none' } });
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.evaluate(() => window.__loadUser('a'));
  await page.locator('#delete-modal-confirm').click();
  await page.waitForURL(origin + '/index.html');
  assert.equal(previews().length, 1);
  assert.equal(deletes().length, 1);
  assert.deepEqual(errors, []);
});

test('another account signed in at the press is checked again before anything is deleted', async t => {
  const { page, errors, deletes, previews } = await settingsPage(t, { preview: { a: 'none', b: 'unpaid' } });
  await page.evaluate(() => window.__loadUser('a'));
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  assert.equal(await page.locator('#delete-modal-balance').isVisible(), false);
  // The page now holds another account (signed in again in another tab).
  await page.evaluate(() => window.__loadUser('b'));
  await page.locator('#delete-modal-confirm').click();
  await page.locator('#delete-account-modal').getByText(UNPAID).waitFor();
  assert.deepEqual(previews().map(r => r.authorization), ['Bearer token-a', 'Bearer token-b']);
  assert.equal(deletes().length, 0);
  assert.deepEqual(errors, []);
});

test('still signed out: nothing is checked, and a press sends the person to log in with nothing deleted', async t => {
  const { page, requests, errors, dialogs } = await settingsPage(t, { ready: 'signed-out' });
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  assert.equal(await page.locator('#delete-modal-balance').isVisible(), false);
  await page.locator('#delete-modal-confirm').click();
  await page.waitForURL(origin + '/login.html');
  assert.deepEqual(requests, []);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /log in again/i);
  assert.deepEqual(errors, []);
});

test('a dialog opened before the sign in module has loaded waits for it too', async t => {
  const { page, errors, deletes, previews } = await settingsPage(t, { manager: 'late' });
  const dialog = page.locator('#delete-account-modal');
  await page.waitForTimeout(400);
  assert.equal(await dialog.getByText(CHECKING).isVisible(), true);
  assert.equal(await confirmEnabled(page), false);
  await page.evaluate(() => window.__installManager());
  await page.waitForTimeout(300);
  assert.equal(await confirmEnabled(page), false, 'still waiting for the user');
  await page.evaluate(() => window.__loadUser('a'));
  await dialog.getByText(UNPAID).waitFor();
  assert.equal(await confirmEnabled(page), true);
  assert.equal(previews().length, 1);
  assert.equal(deletes().length, 0);
  assert.deepEqual(errors, []);
});

test('a wait that never ends gives up at 10 seconds; a press then checks the user who loaded meanwhile', async t => {
  const { page, errors, deletes, previews } = await settingsPage(t, { ready: 'never', clock: true });
  await page.clock.runFor(9000);
  assert.equal(await confirmEnabled(page), false);
  await page.clock.runFor(1500);
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  assert.equal(previews().length, 0);
  assert.ok((await page.evaluate(() => window.__fixture.waits))[0] <= 10000);
  await page.evaluate(() => window.__loadUser('a'));
  await page.locator('#delete-modal-confirm').click();
  await page.locator('#delete-account-modal').getByText(UNPAID).waitFor();
  assert.equal(deletes().length, 0);
  assert.deepEqual(errors, []);
});

test('with no sign in module at all, the dialog gives up at 10 seconds and a press goes to log in with nothing sent', async t => {
  const { page, requests, errors, dialogs } = await settingsPage(t, { manager: 'missing', clock: true });
  await page.clock.runFor(9000);
  assert.equal(await confirmEnabled(page), false);
  await page.clock.runFor(1500);
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.locator('#delete-modal-confirm').click();
  await page.waitForURL(origin + '/login.html');
  assert.deepEqual(requests, []);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(errors, []);
});

test('an account that changes during the press check is checked again before anything is deleted', async t => {
  const { page, errors, deletes, previews } = await settingsPage(t, { ready: 'gives-up', preview: { a: 'none', b: 'unpaid' }, previewDelayMs: 800 });
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.evaluate(() => window.__loadUser('a'));
  await page.locator('#delete-modal-confirm').click();
  await page.waitForTimeout(200);
  await page.evaluate(() => window.__loadUser('b'));
  await page.waitForFunction(() => document.getElementById('delete-modal-confirm')?.disabled === false);
  await page.waitForTimeout(300);
  assert.equal(deletes().length, 0, 'the press that checked a does not delete b');
  await page.locator('#delete-modal-confirm').click();
  await page.locator('#delete-account-modal').getByText(UNPAID).waitFor();
  assert.deepEqual(previews().map(r => r.authorization), ['Bearer token-a', 'Bearer token-b']);
  assert.equal(deletes().length, 0);
  assert.deepEqual(errors, []);
});
