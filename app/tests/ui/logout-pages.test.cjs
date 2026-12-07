// Logout with the shipped pages and scripts, on a host that is not production.
// Only the Firebase SDK is replaced (by a stub that keeps its session in the
// tab, as the real one does); every other request is answered from the
// repository or with an empty reply. Nothing leaves the machine.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const root = process.env.UI_SOURCE_ROOT || path.resolve(__dirname, '../../..');
const origin = 'http://dev.jobhackai.test:4196';
const shard = 'firebase:authUser:stub:[DEFAULT]';
const elsewhere = 'stub:session-kept-elsewhere';
const browserType = process.env.AUTH_TEST_BROWSER === 'webkit' ? webkit : chromium;
let browser;
before(async () => { browser = await browserType.launch({ headless: true }); });
after(async () => { await browser?.close(); });

// The session lives under the SDK's own key, or (for one test) somewhere the
// auth script cannot reach while it loads. `window.__sdk` records what happened.
const sdkAuth = `
const KEY = ${JSON.stringify(shard)}, ELSEWHERE = ${JSON.stringify(elsewhere)};
let current = null; const listeners = [];
const sdk = window.__sdk = { reports: [], signOuts: 0 };
const user = data => data && ({ ...data, emailVerified: true, providerData: [{ providerId: 'password' }], displayName: 'Fixture Person',
  metadata: {}, getIdToken: async () => 'stub-token', getIdTokenResult: async () => ({ claims: {} }), reload: async () => {} });
const report = () => { sdk.reports.push(current ? current.uid : null); listeners.forEach(listener => listener(current)); };
export const auth = { get currentUser() { return current; } };
export function getAuth() { return auth; }
export const browserSessionPersistence = {}, inMemoryPersistence = {};
export async function setPersistence() {}
export function onAuthStateChanged(_auth, listener) {
  listeners.push(listener);
  if (listeners.length === 1) setTimeout(() => {
    const raw = sessionStorage.getItem(KEY) || sessionStorage.getItem(ELSEWHERE);
    current = raw ? user(JSON.parse(raw)) : null;
    report();
  }, 150);
  return () => {};
}
export async function signOut() {
  sdk.signOuts += 1;
  sessionStorage.removeItem(KEY); sessionStorage.removeItem(ELSEWHERE);
  current = null;
  Promise.resolve().then(report);
}
export async function getRedirectResult() { return null; }
export function getAdditionalUserInfo() { return null; }
export class GoogleAuthProvider { setCustomParameters() {} }
export class OAuthProvider { constructor(id) { this.id = id; } credential(value) { return value; } }
const never = () => new Promise(() => {});
export const signInWithEmailAndPassword = never, createUserWithEmailAndPassword = never, signInWithPopup = never,
  signInWithRedirect = never, sendPasswordResetEmail = never, updateProfile = never, sendEmailVerification = never,
  applyActionCode = never, checkActionCode = never, verifyPasswordResetCode = never, confirmPasswordReset = never,
  signInWithCredential = never;
`;

async function site() {
  const context = await browser.newContext();
  const navigations = [];
  // Counts the logout messages each page hears from other 'auth' channels.
  await context.addInitScript(() => {
    window.__logoutMessages = 0;
    try { new BroadcastChannel('auth').addEventListener('message', event => { if (event.data?.type === 'logout') window.__logoutMessages += 1; }); } catch (_) {}
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    // A navigation a popup starts has no frame yet: it is not one of this context's tabs moving.
    let topLevel = false;
    try { topLevel = request.isNavigationRequest() && request.frame().parentFrame() === null; } catch (_) {}
    if (topLevel) navigations.push(url.origin + url.pathname);
    if (url.hostname === 'www.gstatic.com' && url.pathname.endsWith('/firebase-auth.js')) return route.fulfill({ contentType: 'text/javascript', body: sdkAuth });
    if (url.hostname === 'www.gstatic.com' && url.pathname.endsWith('/firebase-app.js')) return route.fulfill({ contentType: 'text/javascript', body: 'export function initializeApp() { return {}; }' });
    if (url.hostname === 'app.jobhackai.io') return route.fulfill({ contentType: 'text/html', body: '<title>production</title>' });
    if (url.origin !== origin) return route.fulfill({ status: 204, body: '' });
    if (url.pathname === '/blank') return route.fulfill({ contentType: 'text/html', body: '<title>blank</title>' });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    // Like the host, a page is also served at its address without ".html".
    const file = path.join(root, path.extname(url.pathname) ? url.pathname : url.pathname + '.html');
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.fulfill({ status: 404, body: '' });
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.json': 'application/json' }[path.extname(file)] || 'application/octet-stream';
    return route.fulfill({ contentType: type, body: fs.readFileSync(file) });
  });
  // A tab that starts on `address` with `session` already in its storage.
  async function open(address, session = {}) {
    const page = await context.newPage();
    await page.goto(origin + '/blank');
    await page.evaluate(values => { for (const [name, value] of Object.entries(values)) sessionStorage.setItem(name, value); }, session);
    await page.goto(origin + address);
    return page;
  }
  return { context, navigations, open, close: () => context.close() };
}
const member = { [shard]: JSON.stringify({ uid: 'member', email: 'member@example.test' }), 'user-authenticated': 'true' };
const signedIn = page => page.waitForFunction(() => window.__sdk?.reports.includes('member') && typeof window.JobHackAINavigation?.logout === 'function');
const firstReport = page => page.waitForFunction(() => window.__sdk?.reports.length > 0);
const stored = (page, name) => page.evaluate(key => sessionStorage.getItem(key), name);
const quiet = page => page.waitForTimeout(700);
// Started from a timer, so the call returns before the page leaves.
const logout = page => page.evaluate(() => { setTimeout(() => window.JobHackAINavigation.logout(), 0); });
// The page's own cross tab listeners may ask for the same login page again
// while it is on its way there, which restarts the navigation: poll for the
// page that finally loads instead of following one navigation.
async function arrivesAtLogin(page) {
  const until = Date.now() + 15000;
  for (;;) {
    try {
      if (page.url() === origin + '/login' && await page.evaluate(() => document.readyState === 'complete' && window.__sdk?.reports.length > 0)) return;
    } catch (_) {}
    if (Date.now() > until) throw new Error('never settled on the login page (at ' + page.url() + ')');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
const elsewhereHosts = navigations => navigations.filter(address => !address.startsWith(origin));

for (const address of ['/resume-feedback-pro.html', '/dashboard.html', '/account-setting.html']) {
  test(`logout from ${address} ends signed out on this host's login page, not production's`, async () => {
    const s = await site();
    try {
      const page = await s.open(address, member);
      await signedIn(page);
      s.navigations.length = 0;
      await logout(page);
      await arrivesAtLogin(page);
      await quiet(page);
      assert.equal(page.url(), origin + '/login');
      assert.deepEqual(s.navigations, [origin + '/login'], 'one request, for the address the host serves the login page at');
      assert.deepEqual(await page.evaluate(() => window.__sdk.reports), [null], 'the login page starts signed out');
      assert.equal(await page.evaluate(() => window.__sdk.signOuts), 0, 'and has nothing left to sign out');
      assert.equal(await stored(page, shard), null);
      assert.equal(await stored(page, 'logout-intent'), null, 'cleared once the sign out was confirmed');
      assert.equal(await stored(page, 'logout-intent-at'), null);
    } finally { await s.close(); }
  });
}

test('the login page drops a session the logout left in the tab: it stays put, signs nobody out and tells no other tab', async () => {
  const s = await site();
  try {
    const other = await s.open('/login.html');
    await firstReport(other);
    s.navigations.length = 0;
    const page = await s.open('/login.html', { ...member, 'logout-intent': '1', 'logout-intent-at': String(Date.now()) });
    await firstReport(page);
    await quiet(page);
    assert.equal(page.url(), origin + '/login.html');
    assert.deepEqual(s.navigations.filter(address => address.endsWith('/login.html')), [origin + '/login.html'], 'loaded once');
    assert.deepEqual(elsewhereHosts(s.navigations), []);
    assert.deepEqual(await page.evaluate(() => window.__sdk.reports), [null]);
    assert.equal(await page.evaluate(() => window.__sdk.signOuts), 0);
    assert.equal(await stored(page, shard), null);
    assert.equal(await stored(page, 'logout-intent'), null);
    assert.equal(await page.evaluate(() => window.__logoutMessages), 0);
    assert.equal(await other.evaluate(() => window.__logoutMessages), 0);
    assert.equal(other.url(), origin + '/login.html');
  } finally { await s.close(); }
});

test('a session Firebase kept elsewhere is signed out by the login page without a reload or a message to other tabs', async () => {
  const s = await site();
  try {
    const other = await s.open('/login.html');
    await firstReport(other);
    s.navigations.length = 0;
    const page = await s.open('/login.html', { [elsewhere]: JSON.stringify({ uid: 'member', email: 'member@example.test' }),
      'logout-intent': '1', 'logout-intent-at': String(Date.now()) });
    await page.waitForFunction(() => window.__sdk?.reports.length >= 2);
    await quiet(page);
    assert.deepEqual(await page.evaluate(() => window.__sdk.reports), ['member', null]);
    assert.equal(await page.evaluate(() => window.__sdk.signOuts), 1);
    assert.equal(page.url(), origin + '/login.html');
    assert.deepEqual(s.navigations.filter(address => address.endsWith('/login.html')), [origin + '/login.html'], 'loaded once');
    assert.deepEqual(elsewhereHosts(s.navigations), []);
    assert.equal(await stored(page, 'logout-intent'), null);
    assert.equal(await page.evaluate(() => window.__logoutMessages), 0);
    assert.equal(await other.evaluate(() => window.__logoutMessages), 0);
    assert.equal(await page.evaluate(() => window.FirebaseAuthManager.getCurrentUser()), null, 'never handed to the page');
  } finally { await s.close(); }
});

test('a logout in one tab signs the other tabs out too, and leaves a tab already at the login page alone', async () => {
  const s = await site();
  try {
    const atLogin = await s.open('/login.html');
    await firstReport(atLogin);
    const first = await s.open('/resume-feedback-pro.html', member);
    const second = await s.open('/interview-questions.html', member);
    const third = await s.open('/dashboard.html', member);
    await Promise.all([signedIn(first), signedIn(second), signedIn(third)]);
    await atLogin.evaluate(() => { window.__sameDocument = true; });
    s.navigations.length = 0;
    await logout(first);
    await Promise.all([arrivesAtLogin(first), arrivesAtLogin(second), arrivesAtLogin(third)]);
    await quiet(first);
    for (const page of [first, second, third]) {
      assert.equal(page.url(), origin + '/login', 'stays on the login page');
      assert.deepEqual(await page.evaluate(() => window.__sdk.reports), [null], 'signed out there');
      assert.equal(await stored(page, shard), null);
      assert.equal(await stored(page, 'logout-intent'), null);
    }
    assert.deepEqual(s.navigations.slice().sort(), [origin + '/login', origin + '/login', origin + '/login'], 'each tab asked for the login page once');
    assert.equal(atLogin.url(), origin + '/login.html');
    assert.equal(await atLogin.evaluate(() => window.__sameDocument), true, 'not reloaded');
    assert.equal(await atLogin.evaluate(() => window.__logoutMessages), 1, 'the tabs that followed did not announce the logout again');
  } finally { await s.close(); }
});

test('a tab signed in to another account stays signed in when one account logs out', async () => {
  const s = await site();
  try {
    const other = await s.open('/interview-questions.html', { [shard]: JSON.stringify({ uid: 'other', email: 'other@example.test' }), 'user-authenticated': 'true' });
    await other.waitForFunction(() => window.__sdk?.reports.includes('other') && typeof window.JobHackAINavigation?.logout === 'function');
    await other.evaluate(() => { window.__sameDocument = true; });
    const first = await s.open('/resume-feedback-pro.html', member);
    await signedIn(first);
    await logout(first);
    await arrivesAtLogin(first);
    await quiet(other);
    assert.equal(other.url(), origin + '/interview-questions.html');
    assert.equal(await other.evaluate(() => window.__sameDocument), true, 'not reloaded');
    assert.equal(await other.evaluate(() => window.__logoutMessages), 1, 'it heard the logout');
    assert.equal(await other.evaluate(() => window.FirebaseAuthManager.getCurrentUser()?.uid), 'other');
    assert.equal(await other.evaluate(() => window.__sdk.signOuts), 0);
    assert.ok(await stored(other, shard), 'its session is kept');
  } finally { await s.close(); }
});

// Pages that can hold a session without being tool pages.
for (const address of ['/help.html', '/features.html', '/privacy.html', '/terms.html', '/cookies.html', '/dashboard-trial.html', '/about.html']) {
  test(`a logout in another tab signs a tab on ${address} out`, async () => {
    const s = await site();
    try {
      const page = await s.open(address, member);
      await page.waitForFunction(() => window.__sdk?.reports.includes('member'));
      const first = await s.open('/dashboard.html', member);
      await signedIn(first);
      await logout(first);
      await Promise.all([arrivesAtLogin(first), arrivesAtLogin(page)]);
      await quiet(page);
      assert.equal(page.url(), origin + '/login');
      assert.deepEqual(await page.evaluate(() => window.__sdk.reports), [null], 'signed out there');
      assert.equal(await stored(page, shard), null);
    } finally { await s.close(); }
  });
}

for (const address of ['/login.html', '/pricing.html', '/index.html']) {
  test(`a signed out ${address} opened in a second tab leaves a signed in tab where it is`, async () => {
    const s = await site();
    try {
      const first = await s.open('/resume-feedback-pro.html', member);
      await signedIn(first);
      await first.evaluate(() => { window.__sameDocument = true; });
      const firstWentTo = [];
      first.on('framenavigated', frame => { if (frame === first.mainFrame()) firstWentTo.push(frame.url()); });
      const second = await s.open(address);
      await firstReport(second);
      await quiet(second);
      await quiet(first);
      assert.equal(first.url(), origin + '/resume-feedback-pro.html');
      assert.equal(await first.evaluate(() => window.__sameDocument), true, 'not reloaded');
      assert.equal(await first.evaluate(() => window.FirebaseAuthManager.getCurrentUser()?.uid), 'member');
      assert.deepEqual(firstWentTo, [], 'asked for no other page');
    } finally { await s.close(); }
  });
}

test('a tab with no session of its own stays where it is when another tab logs out', async () => {
  const s = await site();
  try {
    const member1 = await s.open('/resume-feedback-pro.html', member);
    await signedIn(member1);
    const visitor = await s.open('/pricing.html');
    await firstReport(visitor);
    await visitor.evaluate(() => { window.__sameDocument = true; });
    await logout(member1);
    await arrivesAtLogin(member1);
    await quiet(visitor);
    assert.equal(visitor.url(), origin + '/pricing.html');
    assert.equal(await visitor.evaluate(() => window.__sameDocument), true, 'not reloaded');
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ activity
// The inactivity tracker runs on some pages only. Each page here counts the
// activity messages it hears on the tracker's channel.
const hearsActivity = page => page.evaluate(() => {
  window.__activityHeard = 0;
  new BroadcastChannel('inactivity-tracker').addEventListener('message', event => { if (event.data?.type === 'activity') window.__activityHeard += 1; });
});
const activityHeard = page => page.evaluate(() => window.__activityHeard);
// Real input, as a person gives it: the pointer moves and a key goes down.
const act = async page => { await page.mouse.move(12, 14); await page.mouse.move(40, 60); await page.keyboard.press('Shift'); };
// An event a script made up.
const pretend = page => page.evaluate(() => { document.dispatchEvent(new MouseEvent('click', { bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' })); });

for (const address of ['/mock-interview.html', '/help.html']) {
  test(`a signed in tab on ${address}, which has no inactivity tracker, tells the other tabs the person is active`, async () => {
    const s = await site();
    try {
      const listener = await s.open('/blank');
      await hearsActivity(listener);
      const page = await s.open(address, member);
      await page.waitForFunction(() => window.__sdk?.reports.includes('member') && !!window.JHASessionActivity);
      await act(page);
      await quiet(listener);
      assert.equal(await activityHeard(listener), 1, 'once for a burst of activity');
      await act(page);
      await quiet(listener);
      assert.equal(await activityHeard(listener), 1, 'not again within a few seconds');
    } finally { await s.close(); }
  });
}

test('a tab with no session reports no activity, and a page can report it for a session that needs no keys or pointer', async () => {
  const s = await site();
  try {
    const listener = await s.open('/blank');
    await hearsActivity(listener);
    const visitor = await s.open('/pricing.html');
    await firstReport(visitor);
    await act(visitor);
    await visitor.evaluate(() => window.JHASessionActivity.note());
    await quiet(listener);
    assert.equal(await activityHeard(listener), 0, 'a visitor keeps nobody signed in');
    const page = await s.open('/help.html', member);
    await page.waitForFunction(() => window.__sdk?.reports.includes('member') && !!window.JHASessionActivity);
    await pretend(page);
    await quiet(listener);
    assert.equal(await activityHeard(listener), 0, 'an event a script made up is not the person');
    await page.evaluate(() => window.JHASessionActivity.note());
    await quiet(listener);
    assert.equal(await activityHeard(listener), 1);
  } finally { await s.close(); }
});

test('activity in a tab without the tracker resets the inactivity timers of a tab that has it', async () => {
  const s = await site();
  try {
    const tracked = await s.open('/dashboard.html', member);
    await signedIn(tracked);
    await quiet(tracked); await quiet(tracked);
    const resets = [];
    tracked.on('console', message => { if (/\[INACTIVITY\] Timers reset/.test(message.text())) resets.push(message.text()); });
    const page = await s.open('/mock-interview.html', member);
    await page.waitForFunction(() => window.__sdk?.reports.includes('member') && !!window.JHASessionActivity);
    await quiet(tracked); await quiet(tracked);
    resets.length = 0;
    await act(page);
    await quiet(tracked);
    assert.equal(resets.length, 1, 'the tracked tab started its timers again');
  } finally { await s.close(); }
});

test('a page with the inactivity tracker leaves the reporting to the tracker', async () => {
  const s = await site();
  try {
    const tracked = await s.open('/dashboard.html', member);
    await signedIn(tracked);
    await quiet(tracked);
    // Which script each activity report comes from.
    await tracked.evaluate(() => {
      window.__activityFrom = [];
      const post = BroadcastChannel.prototype.postMessage;
      BroadcastChannel.prototype.postMessage = function (message) {
        if (message?.type === 'activity') window.__activityFrom.push(/universal-logout/.test(new Error().stack) ? 'page' : 'tracker');
        return post.apply(this, arguments);
      };
    });
    await act(tracked);
    await quiet(tracked); await quiet(tracked);
    const from = await tracked.evaluate(() => window.__activityFrom);
    assert.ok(from.length >= 1, 'the tracker reported');
    assert.deepEqual(from.filter(source => source !== 'tracker'), []);
  } finally { await s.close(); }
});
