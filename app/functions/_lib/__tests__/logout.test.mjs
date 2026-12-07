// Logout leaves the page at once and keeps its intent in the tab. The next
// page's auth script drops what the tab kept of the session before Firebase
// reads it, and the login page clears the intent only once Firebase reports
// no session.
// - js/navigation.js logout() runs in a vm with recording stubs; timers never fire.
// - The real js/firebase-auth.js runs in a vm; the Firebase SDK, sibling
//   modules and browser globals are stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); }, key: index => [...values.keys()][index] ?? null, get length() { return values.size; } };
}

// ---------------------------------------------------------------- navigation
const navigationSource = read('js/navigation.js');
const logoutSource = navigationSource.slice(navigationSource.indexOf('async function logout(e) {'), navigationSource.indexOf('// --- PLAN CONFIGURATION ---'));
assert.ok(logoutSource.startsWith('async function logout(e) {') && logoutSource.length > 500, 'logout() found in js/navigation.js');

// `signOut`: 'ok', 'throws' or 'missing' (the auth script did not load).
function navigationPage({ signOut = 'ok', hostname = 'app.jobhackai.io' } = {}) {
  const steps = [], signOutArguments = [];
  const sessionStorage = storage({ selectedPlan: 'x' });
  const localStorage = storage({ 'user-authenticated': 'true', 'user-plan': 'pro', 'firebase:authUser:key:[DEFAULT]': '{}' });
  const ctx = {
    sessionStorage, localStorage, console: { log() {}, warn() {}, error() {} }, Promise,
    // No timer ever fires: nothing between the click and the redirect may wait for one.
    setTimeout: () => 0,
    window: { FirebaseAuthManager: signOut === 'missing' ? undefined : { signOut: async (...args) => {
      steps.push(['sign-out', sessionStorage.getItem('logout-intent')]);
      signOutArguments.push(args);
      if (signOut === 'throws') throw new Error('network');
      return { success: true };
    } } },
    location: { hostname, replace: url => steps.push(['redirect', url, sessionStorage.getItem('logout-intent')]) },
    setAuthState: (...args) => steps.push(['nav-auth-state', ...args]),
    clearUrlAuthHandoff() {}
  };
  vm.createContext(ctx);
  vm.runInContext('let logoutInProgress = false;\n' + logoutSource + '\nthis.logout = logout;', ctx);
  return { steps, signOutArguments, sessionStorage, localStorage, logout: (argument = { preventDefault() {} }) => ctx.logout(argument) };
}

for (const signOut of ['ok', 'throws', 'missing']) test(`logout redirects without waiting for a timer and keeps its intent for the login page (sign out: ${signOut})`, async () => {
  const p = navigationPage({ signOut });
  const first = p.logout(), second = p.logout(); // A double click.
  await Promise.all([first, second]);
  assert.deepEqual(p.steps.filter(step => step[0] === 'redirect'), [['redirect', '/login', '1']], 'the address the host serves, not one it redirects');
  assert.deepEqual(p.steps.filter(step => step[0] === 'sign-out'), signOut === 'missing' ? [] : [['sign-out', '1']]);
  assert.equal(p.sessionStorage.getItem('logout-intent'), '1', 'only the login page clears it');
  const setAt = Number(p.sessionStorage.getItem('logout-intent-at'));
  assert.ok(Math.abs(Date.now() - setAt) < 5000, 'with the time it was set');
  assert.equal(p.localStorage.getItem('user-authenticated'), 'false');
  assert.equal(p.localStorage.getItem('user-plan'), null);
  assert.equal([...p.localStorage.values.keys()].some(key => key.startsWith('firebase:authUser:')), false);
});

test('a logout that follows another tab\'s logout signs out without telling the other tabs again', async () => {
  const own = navigationPage();
  await own.logout();
  assert.deepEqual(own.signOutArguments, [[]], 'the person\'s own logout announces as before');

  const following = navigationPage();
  await following.logout({ announce: false });
  assert.deepEqual(JSON.parse(JSON.stringify(following.signOutArguments)), [[{ announce: false }]]);
  assert.deepEqual(following.steps.filter(step => step[0] === 'redirect'), [['redirect', '/login', '1']]);
});

test('on a local static server logout asks for the file name', async () => {
  for (const hostname of ['localhost', '127.0.0.1', 'jobhackai.local', '192.168.1.20', '[::1]', 'app.localhost']) {
    const p = navigationPage({ hostname });
    await p.logout();
    assert.deepEqual(p.steps.filter(step => step[0] === 'redirect'), [['redirect', '/login.html', '1']], hostname);
  }
});

test('every script that sends a tab to the login page uses one rule for a local static server', () => {
  const rule = /\/\^\(localhost\|[^\n]*?\$\//;
  const rules = ['js/login-page.js', 'js/navigation.js', 'js/static-auth-guard.js', 'js/universal-logout.js'].map(file => {
    const found = read(file).match(rule);
    assert.ok(found, file);
    return found[0];
  });
  assert.equal(new Set(rules).size, 1, rules.join('\n'));
  const local = new RegExp(rules[0].slice(1, -1));
  for (const hostname of ['localhost', '127.0.0.1', '10.0.0.5', '[::1]', 'jobhackai.local', 'app.localhost']) assert.ok(local.test(hostname), hostname);
  for (const hostname of ['app.jobhackai.io', 'dev.jobhackai.io', 'qa.jobhackai.io', 'localhost.example.com', 'mylocalhost']) assert.ok(!local.test(hostname), hostname);
});

// ------------------------------------------------------------- firebase-auth
const authSource = read('js/firebase-auth.js')
  .replace(/^import\s[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
  .replace(/^export default authManager;$/m, '')
  .replace(/^export \{[^}]*\};$/m, '')
  .replace(/^export async function /m, 'async function ');
assert.ok(!/^\s*(import|export)\s/m.test(authSource), 'module syntax fully stripped');

const sdkUser = uid => ({ uid, email: uid + '@example.test', emailVerified: true, displayName: 'Fixture Person',
  providerData: [{ providerId: 'password' }], metadata: {}, getIdToken: async () => 'token-' + uid,
  getIdTokenResult: async () => ({ claims: { user_id: uid, firebase: { sign_in_provider: 'password' } } }), reload: async () => {} });

// `signOutFails`: the SDK call rejects. `linkedInTokens`: the tab still holds LinkedIn tokens.
// `holdSignOut`: the SDK sign out stays unanswered until `releaseSignOut()`.
function authPage({ session = {}, local = {}, signOutFails = false, linkedInTokens = false, holdSignOut = false } = {}) {
  const steps = [], cookies = [];
  let authListener, tokens = linkedInTokens, releaseSignOut = () => {};
  const localStorage = storage(local), sessionStorage = storage(session);
  const window = {
    location: { href: 'https://app.jobhackai.io/login.html', search: '', hostname: 'app.jobhackai.io', origin: 'https://app.jobhackai.io', protocol: 'https:' },
    PlanCache: { getPlan: async () => ({ plan: 'free' }), invalidate() {} },
    JobHackAINavigation: { setAuthState: (...args) => steps.push(['nav-auth-state', ...args]) },
    localStorage, sessionStorage
  };
  const document = { dispatchEvent() {} };
  Object.defineProperty(document, 'cookie', { get: () => '', set: value => cookies.push(String(value)) });
  const ctx = {
    window, localStorage, sessionStorage, document, URL, URLSearchParams, atob, JSON, Promise, Date,
    console: { log() {}, warn() {}, error() {} }, navigator: { userAgent: 'fixture' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    BroadcastChannel: class { postMessage(message) { steps.push(['broadcast', message.type, ...(message.uid ? [message.uid] : [])]); } close() {} },
    fetch: () => new Promise(() => {}),
    setTimeout: callback => { Promise.resolve().then(callback); return 0; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    initializeApp: () => ({}), getAuth: () => ({ currentUser: null }),
    onAuthStateChanged: (_auth, callback) => { authListener = callback; },
    setPersistence: async () => {}, browserSessionPersistence: {}, inMemoryPersistence: {},
    getRedirectResult: async () => null, getAdditionalUserInfo: () => null,
    GoogleAuthProvider: class { setCustomParameters() {} },
    OAuthProvider: class { constructor(id) { this.id = id; } credential(value) { return { providerId: this.id, ...value }; } },
    signInWithCredential: async () => { steps.push(['linkedin-restore']); return { user: sdkUser('linkedin-user') }; },
    signOut: async () => {
      steps.push(['sdk-sign-out']);
      if (signOutFails) throw Object.assign(new Error('offline'), { code: 'auth/network-request-failed' });
      if (holdSignOut) await new Promise(resolve => { releaseSignOut = resolve; });
      // Like the SDK: its listeners hear that the session is gone.
      Promise.resolve().then(() => authListener(null));
    },
    // Like the SDK: the new account is reported to its listeners.
    signInWithEmailAndPassword: async () => { steps.push(['sdk-sign-in']); const user = sdkUser('newcomer'); authListener(user); return { user }; },
    createUserWithEmailAndPassword: async () => { steps.push(['sdk-sign-up']); const user = sdkUser('newcomer'); authListener(user); return { user }; },
    signInWithPopup() {}, signInWithRedirect() {},
    sendPasswordResetEmail() {}, updateProfile() {}, sendEmailVerification() {}, applyActionCode() {}, checkActionCode() {},
    verifyPasswordResetCode() {}, confirmPasswordReset() {},
    firebaseConfig: {}, createAuthToolReturn: () => ({ carryTo: url => url, destination: () => '/dashboard.html' }),
    storeTokens() {}, clearTokens: () => { tokens = false; steps.push(['tokens-cleared']); },
    tokenManagerIsAuthenticated: () => tokens, getIdTokenSync: () => null,
    apiFetchJSON: async () => ({ plan: 'free' }), retryPendingTermsAcceptance: user => steps.push(['terms-retry', user?.uid]),
    markSignInConfirmed() {}, holdSignupReceipt: () => false, sendHeldSignup: () => false, holdSignupFollowUp: () => false
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(authSource + '\nthis.authManager = authManager;', ctx);
  ctx.authManager.onAuthStateChange(user => steps.push(['page-notified', user?.uid ?? null]));
  let confirmed = false;
  ctx.authManager.whenSignedOut().then(() => { confirmed = true; });
  return { steps, cookies, localStorage, sessionStorage, authManager: ctx.authManager, firebaseReports: user => authListener(user),
    releaseSignOut: () => releaseSignOut(), linkedInSignsIn: () => { tokens = true; sessionStorage.setItem('linkedin_oidc_id_token', 'oidc-new'); },
    count: name => steps.filter(step => step[0] === name).length, get confirmed() { return confirmed; } };
}

const shard = 'firebase:authUser:fixture-key:[DEFAULT]';
const kept = store => [...store.values.keys()].filter(key => key.startsWith('firebase:authUser:'));

test('after a logout, what the tab kept of the session is dropped while the auth script loads: Firebase starts signed out', async () => {
  const p = authPage({ linkedInTokens: true, local: { [shard]: '{"uid":"survivor"}' },
    session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()), [shard]: '{"uid":"survivor"}', linkedin_oidc_id_token: 'oidc-fixture' } });
  // Before Firebase has reported anything.
  assert.deepEqual(kept(p.sessionStorage), []);
  assert.deepEqual(kept(p.localStorage), []);
  assert.equal(p.count('tokens-cleared'), 1);
  assert.equal(p.sessionStorage.getItem('linkedin_oidc_id_token'), null);
  assert.equal(p.confirmed, false);
  p.firebaseReports(null);
  await settle();
  assert.equal(p.confirmed, true);
  assert.equal(p.count('sdk-sign-out'), 0, 'nothing was left to sign out');
  assert.equal(p.count('broadcast'), 0, 'no other tab, and no listener on this page, is told a second time');
  assert.equal(p.count('linkedin-restore'), 0);
  assert.equal(p.sessionStorage.getItem('logout-intent'), '1', 'the auth script leaves the intent to the login page');
});

test('without a logout, or returning from a Google sign in, the kept session is left alone', async () => {
  const signedIn = authPage({ session: { [shard]: '{"uid":"member"}' }, linkedInTokens: true });
  assert.deepEqual(kept(signedIn.sessionStorage), [shard]);
  assert.equal(signedIn.count('tokens-cleared'), 0);

  // The first report on that page is the new Google account, not a kept session.
  const returning = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()), 'google-redirect-in-progress': '1', [shard]: '{"uid":"google-user"}' } });
  assert.deepEqual(kept(returning.sessionStorage), [shard]);
  returning.sessionStorage.removeItem('logout-intent'); // Cleared when that sign in started.
  returning.firebaseReports(sdkUser('google-user'));
  await settle();
  assert.equal(returning.count('sdk-sign-out'), 0);
  assert.equal(returning.authManager.getCurrentUser()?.uid, 'google-user');
});

test('a session Firebase still reports after the logout is signed out by the next page, quietly, and never handed to it', async () => {
  const p = authPage({ session: { 'logout-intent': '1' }, local: { 'auth-user': '{}', 'user-plan': 'pro' } });
  p.firebaseReports(sdkUser('survivor'));
  p.firebaseReports(sdkUser('survivor')); // Firebase may report it again meanwhile.
  assert.equal(p.count('sdk-sign-out'), 1, 'started at once, and only once');
  await Promise.resolve();
  assert.equal(p.confirmed, false, 'not signed out yet: the login page keeps the intent');
  await settle();
  assert.equal(p.count('sdk-sign-out'), 1);
  assert.equal(p.count('broadcast'), 0, 'other tabs heard about the logout from the page that logged out');
  assert.equal(p.confirmed, true, 'Firebase then reported no session');
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified' && step[1] !== null), [], 'the page never sees the account');
  assert.equal(p.authManager.getCurrentUser(), null);
  assert.equal(p.count('terms-retry'), 0);
  assert.equal(p.localStorage.getItem('auth-user'), null);
  assert.equal(p.localStorage.getItem('user-plan'), null);
  assert.equal(p.sessionStorage.getItem('logout-intent'), '1', 'the auth script leaves the intent to the login page');
});

test('a page with no session confirms the sign out at once; a signed in page does not', async () => {
  const signedOut = authPage({ session: { 'logout-intent': '1' } });
  signedOut.firebaseReports(null);
  await settle();
  assert.equal(signedOut.confirmed, true);
  assert.equal(signedOut.count('sdk-sign-out'), 0);

  const signedIn = authPage();
  signedIn.firebaseReports(sdkUser('member'));
  await settle();
  assert.equal(signedIn.confirmed, false);
  assert.equal(signedIn.count('sdk-sign-out'), 0, 'no logout was asked for');
  assert.deepEqual(signedIn.steps.filter(step => step[0] === 'page-notified').at(-1), ['page-notified', 'member']);
});

test('sign out clears what the browser keeps about the account even when the SDK call fails', async () => {
  const p = authPage({ signOutFails: true, linkedInTokens: true,
    local: { 'auth-user': '{}', 'user-plan': 'pro', 'user-email': 'x', selectedPlan: '{}', 'firebase:authUser:key:[DEFAULT]': '{}' },
    session: { 'user-name': 'Fixture Person', selectedPlan: '{}' } });
  const result = await p.authManager.signOut();
  assert.equal(result.success, false);
  assert.equal(typeof result.error, 'string');
  for (const key of ['auth-user', 'user-plan', 'user-email', 'selectedPlan']) assert.equal(p.localStorage.getItem(key), null, key);
  assert.equal(p.sessionStorage.getItem('user-name'), null);
  assert.equal([...p.localStorage.values.keys()].some(key => key.startsWith('firebase:authUser:')), false);
  assert.equal(p.count('tokens-cleared'), 1);
  assert.deepEqual(p.steps.filter(step => step[0] === 'broadcast'), [['broadcast', 'logout']]);
  assert.deepEqual(p.steps.filter(step => step[0] === 'nav-auth-state').at(-1), ['nav-auth-state', false, 'visitor']);
  assert.ok(p.cookies.some(cookie => cookie.startsWith('jhai_auth=')), 'the shared cookies are cleared first');
});

test('LinkedIn tokens left by an unfinished sign out are cleared, not used to restore the session', async () => {
  const p = authPage({ session: { 'logout-intent': '1', linkedin_oidc_id_token: 'oidc-fixture' }, linkedInTokens: true });
  assert.equal(p.count('tokens-cleared'), 1, 'while the auth script loads');
  p.firebaseReports(null);
  await settle();
  assert.equal(p.count('linkedin-restore'), 0);
  assert.equal(p.count('tokens-cleared'), 1);
  assert.equal(p.confirmed, true);
  assert.equal(p.authManager.getCurrentUser(), null);
});

test('the logout message names the account that logged out', async () => {
  const p = authPage();
  p.firebaseReports(sdkUser('member'));
  await settle();
  await p.authManager.signOut();
  assert.deepEqual(p.steps.filter(step => step[0] === 'broadcast'), [['broadcast', 'logout', 'member']]);

  const quiet = authPage();
  quiet.firebaseReports(sdkUser('member'));
  await settle();
  await quiet.authManager.signOut({ announce: false });
  assert.deepEqual(quiet.steps.filter(step => step[0] === 'broadcast'), []);
});

test('a sign out started by the person clears the LinkedIn sign in token too', async () => {
  const p = authPage({ session: { linkedin_oidc_id_token: 'oidc-fixture' }, linkedInTokens: true });
  await p.authManager.signOut();
  assert.equal(p.sessionStorage.getItem('linkedin_oidc_id_token'), null);
  assert.deepEqual(p.steps.filter(step => step[0] === 'broadcast'), [['broadcast', 'logout']], 'and other tabs are told');
});

test('a session kept from the logout is signed out even if a new sign in cleared the intent before Firebase reported it', async () => {
  const p = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()) } });
  // The person clicked a sign in button at once: the login page clears the intent.
  p.sessionStorage.removeItem('logout-intent');
  p.sessionStorage.removeItem('logout-intent-at');
  p.firebaseReports(sdkUser('survivor'));
  assert.equal(p.count('sdk-sign-out'), 1);
  await settle();
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified' && step[1] !== null), []);
  // The sign in they started then completes: that account is handed to the page.
  p.firebaseReports(sdkUser('newcomer'));
  await settle();
  assert.equal(p.count('sdk-sign-out'), 1, 'only the first report on a page is the kept session');
  assert.equal(p.count('broadcast'), 0);
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified').at(-1), ['page-notified', 'newcomer']);
  assert.equal(p.authManager.getCurrentUser()?.uid, 'newcomer');
});

test('a LinkedIn sign in that finishes before Firebase first reports keeps its tokens', async () => {
  const p = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()), linkedin_oidc_id_token: 'oidc-kept' }, linkedInTokens: true });
  assert.equal(p.count('tokens-cleared'), 1, 'the kept ones went while the auth script loaded');
  // The person signs in with LinkedIn at once: the login page clears the intent, the sign in stores its tokens.
  p.sessionStorage.removeItem('logout-intent');
  p.sessionStorage.removeItem('logout-intent-at');
  p.linkedInSignsIn();
  p.firebaseReports(null); // Firebase's first report on this page arrives late.
  await settle();
  assert.equal(p.count('tokens-cleared'), 1, 'the new tokens are not taken for kept ones');
  assert.equal(p.sessionStorage.getItem('linkedin_oidc_id_token'), 'oidc-new');
  assert.equal(p.count('linkedin-restore'), 1);
  assert.equal(p.authManager.getCurrentUser()?.uid, 'linkedin-user');
});

for (const method of ['signIn', 'signUp']) test(`an email ${method} never overtakes the sign out of a kept session`, async () => {
  const sdkCall = method === 'signIn' ? 'sdk-sign-in' : 'sdk-sign-up';
  const start = p => p.authManager[method]('new@example.test', 'correct horse', 'New', 'Person');
  // Firebase is slow to report, and when it does it still has the session: its sign out takes a while.
  const p = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()) }, holdSignOut: true });
  p.sessionStorage.removeItem('logout-intent'); // The login page, as the person submits the form.
  const signedIn = start(p);
  await settle();
  assert.equal(p.count(sdkCall), 0, 'waits for Firebase to report what the tab kept');
  p.firebaseReports(sdkUser('survivor'));
  await settle();
  assert.equal(p.count('sdk-sign-out'), 1);
  assert.equal(p.count(sdkCall), 0, 'and for that session to be signed out');
  p.releaseSignOut();
  const result = await signedIn;
  await settle();
  assert.equal(result.success, true);
  assert.equal(p.count(sdkCall), 1);
  assert.equal(p.count('sdk-sign-out'), 1);
  assert.equal(p.authManager.getCurrentUser()?.uid, 'newcomer', 'the new account stays signed in');
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified').at(-1), ['page-notified', 'newcomer']);

  // The usual case: nothing was kept. The first report releases it.
  const usual = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': String(Date.now()) } });
  usual.sessionStorage.removeItem('logout-intent');
  const usualSignIn = start(usual);
  await settle();
  assert.equal(usual.count(sdkCall), 0);
  usual.firebaseReports(null);
  assert.equal((await usualSignIn).success, true);
  assert.equal(usual.count('sdk-sign-out'), 0);

  // No logout before this page: nothing to wait for, even if Firebase never reports.
  const plain = authPage();
  const plainSignIn = start(plain);
  assert.equal(plain.count(sdkCall), 1, 'asked at once');
  assert.equal((await plainSignIn).success, true);
});

test('a logout intent that never reached the login page lapses and signs nobody out', async () => {
  const old = String(Date.now() - 6 * 60 * 1000);
  const p = authPage({ session: { 'logout-intent': '1', 'logout-intent-at': old } });
  assert.equal(p.sessionStorage.getItem('logout-intent'), null, 'dropped when the auth script starts');
  assert.equal(p.sessionStorage.getItem('logout-intent-at'), null);
  p.firebaseReports(sdkUser('member'));
  await settle();
  assert.equal(p.count('sdk-sign-out'), 0);
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified').at(-1), ['page-notified', 'member']);

  // Still within its lifetime, or set by an earlier copy of the navigation script (no time): it holds.
  for (const session of [{ 'logout-intent': '1', 'logout-intent-at': String(Date.now() - 4 * 60 * 1000) }, { 'logout-intent': '1' }, { 'logout-intent': '1', 'logout-intent-at': 'x' }]) {
    const fresh = authPage({ session });
    assert.equal(fresh.sessionStorage.getItem('logout-intent'), '1');
    fresh.firebaseReports(sdkUser('survivor'));
    assert.equal(fresh.count('sdk-sign-out'), 1);
    await settle();
  }
});
