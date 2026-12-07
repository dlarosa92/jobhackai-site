// Logout leaves the page at once and keeps its intent in the tab. The next
// page's auth script signs out a session that survived, and the login page
// clears the intent only once Firebase reports no session.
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
function navigationPage({ signOut = 'ok' } = {}) {
  const steps = [];
  const sessionStorage = storage({ selectedPlan: 'x' });
  const localStorage = storage({ 'user-authenticated': 'true', 'user-plan': 'pro', 'firebase:authUser:key:[DEFAULT]': '{}' });
  const ctx = {
    sessionStorage, localStorage, console: { log() {}, warn() {}, error() {} }, Promise,
    // No timer ever fires: nothing between the click and the redirect may wait for one.
    setTimeout: () => 0,
    window: { FirebaseAuthManager: signOut === 'missing' ? undefined : { signOut: async () => {
      steps.push(['sign-out', sessionStorage.getItem('logout-intent')]);
      if (signOut === 'throws') throw new Error('network');
      return { success: true };
    } } },
    location: { replace: url => steps.push(['redirect', url, sessionStorage.getItem('logout-intent')]) },
    setAuthState: (...args) => steps.push(['nav-auth-state', ...args]),
    clearUrlAuthHandoff() {}
  };
  vm.createContext(ctx);
  vm.runInContext('let logoutInProgress = false;\n' + logoutSource + '\nthis.logout = logout;', ctx);
  return { steps, sessionStorage, localStorage, logout: () => ctx.logout({ preventDefault() {} }) };
}

for (const signOut of ['ok', 'throws', 'missing']) test(`logout redirects without waiting for a timer and keeps its intent for the login page (sign out: ${signOut})`, async () => {
  const p = navigationPage({ signOut });
  const first = p.logout(), second = p.logout(); // A double click.
  await Promise.all([first, second]);
  assert.deepEqual(p.steps.filter(step => step[0] === 'redirect'), [['redirect', '/login.html', '1']]);
  assert.deepEqual(p.steps.filter(step => step[0] === 'sign-out'), signOut === 'missing' ? [] : [['sign-out', '1']]);
  assert.equal(p.sessionStorage.getItem('logout-intent'), '1', 'only the login page clears it');
  const setAt = Number(p.sessionStorage.getItem('logout-intent-at'));
  assert.ok(Math.abs(Date.now() - setAt) < 5000, 'with the time it was set');
  assert.equal(p.localStorage.getItem('user-authenticated'), 'false');
  assert.equal(p.localStorage.getItem('user-plan'), null);
  assert.equal([...p.localStorage.values.keys()].some(key => key.startsWith('firebase:authUser:')), false);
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
function authPage({ session = {}, local = {}, signOutFails = false, linkedInTokens = false } = {}) {
  const steps = [], cookies = [];
  let authListener, tokens = linkedInTokens;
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
    BroadcastChannel: class { postMessage(message) { steps.push(['broadcast', message.type]); } close() {} },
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
      // Like the SDK: its listeners hear that the session is gone.
      Promise.resolve().then(() => authListener(null));
    },
    signInWithEmailAndPassword() {}, signInWithPopup() {}, signInWithRedirect() {}, createUserWithEmailAndPassword() {},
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
    count: name => steps.filter(step => step[0] === name).length, get confirmed() { return confirmed; } };
}

test('a session that outlived the page that logged out is signed out by the next page and never handed to it', async () => {
  const p = authPage({ session: { 'logout-intent': '1' }, local: { 'auth-user': '{}', 'user-plan': 'pro' } });
  p.firebaseReports(sdkUser('survivor'));
  p.firebaseReports(sdkUser('survivor')); // Firebase may report it again meanwhile.
  assert.equal(p.count('sdk-sign-out'), 1, 'started at once, and only once');
  await Promise.resolve();
  assert.equal(p.confirmed, false, 'not signed out yet: the login page keeps the intent');
  await settle();
  assert.equal(p.count('sdk-sign-out'), 1);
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
  p.firebaseReports(null);
  await settle();
  assert.equal(p.count('linkedin-restore'), 0);
  assert.equal(p.count('tokens-cleared'), 1);
  assert.equal(p.confirmed, true);
  assert.equal(p.authManager.getCurrentUser(), null);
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
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified').at(-1), ['page-notified', 'newcomer']);
  assert.equal(p.authManager.getCurrentUser()?.uid, 'newcomer');
});

test('LinkedIn tokens kept from the logout are cleared even if a new sign in cleared the intent first', async () => {
  const p = authPage({ session: { 'logout-intent': '1', linkedin_oidc_id_token: 'oidc-fixture' }, linkedInTokens: true });
  p.sessionStorage.removeItem('logout-intent');
  p.firebaseReports(null);
  await settle();
  assert.equal(p.count('linkedin-restore'), 0);
  assert.equal(p.count('tokens-cleared'), 1);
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
