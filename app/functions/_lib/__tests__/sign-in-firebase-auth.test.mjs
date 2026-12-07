// js/firebase-auth.js: once Firebase has confirmed a sign in, the sign in call
// returns without waiting for the network. The plan lookup, every fetch and
// every timer in this harness never answer, so a sign in that still waited
// for one of them would hang the test. The real firebase-auth.js runs in a vm
// context; the Firebase SDK, sibling modules and browser globals are stubbed
// with recorders so the order of the steps can be asserted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const authSource = readFileSync(new URL('../../../../js/firebase-auth.js', import.meta.url), 'utf8')
  .replace(/^import\s[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '')
  .replace(/^export default authManager;$/m, '')
  .replace(/^export \{[^}]*\};$/m, '')
  .replace(/^export async function /m, 'async function ');
assert.ok(!/^\s*(import|export)\s/m.test(authSource), 'module syntax fully stripped');

const settle = () => new Promise(resolve => setImmediate(resolve));
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); }, key: index => [...values.keys()][index] ?? null, get length() { return values.size; } };
}
const sdkUser = (uid, provider, { emailVerified = true } = {}) => ({ uid, email: uid + '@example.test', emailVerified,
  displayName: 'Fixture Person', providerData: [{ providerId: provider }], metadata: {},
  getIdToken: async () => 'token-' + uid,
  getIdTokenResult: async () => ({ claims: { user_id: uid, firebase: { sign_in_provider: provider } } }),
  reload: async () => {} });

// `planAnswers`: whether the plan lookup ever answers (it never does by default).
// `redirectResult`: what Firebase returns for a Google redirect on this load.
// `isNewUser`: what Firebase says about the account a provider signed in.
function page({ planAnswers = false, redirectResult = null, isNewUser = true, session = {} } = {}) {
  const steps = [], cookies = [];
  let authListener, answerRedirect;
  const redirect = new Promise(resolve => { answerRedirect = () => resolve(redirectResult); });
  const localStorage = storage(), sessionStorage = storage(session);
  const emailUser = sdkUser('email-user', 'password'), googleUser = sdkUser('google-user', 'google.com');
  const planLookup = label => { steps.push(['plan-request', label]); return planAnswers ? Promise.resolve({ plan: 'pro' }) : new Promise(() => {}); };
  const window = {
    location: { href: 'https://app.jobhackai.io/login.html', search: '', hostname: 'app.jobhackai.io', origin: 'https://app.jobhackai.io', protocol: 'https:' },
    PlanCache: { getPlan: () => planLookup('PlanCache'), invalidate() {} },
    JobHackAINavigation: { setAuthState: (...args) => steps.push(['nav-auth-state', ...args]) }
  };
  const document = { dispatchEvent() {} };
  Object.defineProperty(document, 'cookie', { get: () => '', set: value => cookies.push(String(value).split(';')[0]) });
  const ctx = {
    window, localStorage, sessionStorage, document, URL, URLSearchParams, atob, JSON, Promise, Date,
    console: { log() {}, warn() {}, error() {} },
    navigator: { userAgent: 'fixture' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    BroadcastChannel: class { postMessage() {} close() {} },
    fetch: url => { steps.push(['fetch', String(url)]); return new Promise(() => {}); },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    // Firebase SDK
    initializeApp: () => ({}), getAuth: () => ({ currentUser: null }),
    onAuthStateChanged: (_auth, callback) => { authListener = callback; },
    setPersistence: async () => {}, browserSessionPersistence: {}, inMemoryPersistence: {},
    getRedirectResult: () => redirect,
    getAdditionalUserInfo: () => ({ isNewUser }),
    GoogleAuthProvider: class { setCustomParameters() {} },
    OAuthProvider: class { constructor(id) { this.id = id; } credential(value) { return { providerId: this.id, ...value }; } },
    signInWithCredential: async () => ({ user: emailUser }), signOut: async () => {},
    signInWithEmailAndPassword: async () => { steps.push(['firebase', 'email']); return { user: emailUser }; },
    signInWithPopup: async () => { steps.push(['firebase', 'google-popup']); return { user: googleUser }; },
    signInWithRedirect() {}, createUserWithEmailAndPassword() {},
    sendPasswordResetEmail() {}, updateProfile() {}, sendEmailVerification() {}, applyActionCode() {}, checkActionCode() {},
    verifyPasswordResetCode() {}, confirmPasswordReset() {},
    // Sibling modules
    firebaseConfig: {}, createAuthToolReturn: () => ({ carryTo: url => url, destination: () => '/dashboard.html' }),
    storeTokens() {}, clearTokens() {}, tokenManagerIsAuthenticated: () => false, getIdTokenSync: () => null,
    apiFetchJSON: () => planLookup('apiFetchJSON'), retryPendingTermsAcceptance() {},
    markSignInConfirmed: path => steps.push(['confirmed', path]),
    holdSignupReceipt: (user, isNew, method) => { steps.push(['receipt-held', user?.uid, isNew, method]); return true; },
    sendHeldSignup: user => { steps.push(['receipt-sent', user?.uid ?? null]); return false; },
    holdSignupFollowUp: () => false
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(authSource + '\nthis.authManager = authManager;', ctx);
  ctx.authManager.onAuthStateChange(user => steps.push(['page-notified', user?.uid ?? null]));
  return { steps, cookies, emailUser, googleUser, authManager: ctx.authManager, signedIn: user => authListener(user), answerRedirect,
    names: () => steps.map(step => step[0]) };
}

test('an email sign in returns as soon as Firebase confirms it: no plan lookup, no request, no plan guessed', async () => {
  const p = page();
  const result = await p.authManager.signIn('email-user@example.test', 'Test-only-password-1');
  assert.equal(result.success, true);
  assert.equal(result.user.uid, 'email-user');
  assert.deepEqual(p.steps.filter(step => step[0] === 'plan-request' || step[0] === 'fetch'), []);
  assert.deepEqual(p.steps.filter(step => step[0] === 'confirmed'), [['confirmed', 'email-login']]);
  // Signed in, plan unknown: the navigation is told so, and no plan cookie is written.
  assert.deepEqual(p.steps.filter(step => step[0] === 'nav-auth-state'), [['nav-auth-state', true]]);
  assert.equal(p.cookies.some(cookie => cookie.startsWith('jhai_plan=')), false);
  assert.equal(p.cookies.some(cookie => cookie.startsWith('jhai_auth=')), true);
});

for (const isNewUser of [true, false]) test(`a Google popup sign in returns at once and leaves the sign_up decision to the receipt (new account: ${isNewUser})`, async () => {
  const p = page({ isNewUser });
  const result = await p.authManager.signInWithGoogle();
  assert.equal(result.success, true);
  assert.equal(result.user.uid, 'google-user');
  assert.deepEqual(p.steps.filter(step => step[0] === 'plan-request' || step[0] === 'fetch'), []);
  // Confirmed first, then the receipt: held on this page, never sent from it.
  assert.deepEqual(p.names().filter(name => ['firebase', 'confirmed', 'receipt-held', 'receipt-sent'].includes(name)), ['firebase', 'confirmed', 'receipt-held']);
  assert.deepEqual(p.steps.find(step => step[0] === 'receipt-held'), ['receipt-held', 'google-user', isNewUser, 'google']);
  assert.equal(p.cookies.some(cookie => cookie.startsWith('jhai_plan=')), false);
});

test('a Google redirect return holds its receipt before the page is told it may navigate', async () => {
  const user = sdkUser('redirect-user', 'google.com');
  const p = page({ planAnswers: true, redirectResult: { user }, session: { 'google-redirect-in-progress': '1' } });
  const handling = p.authManager._handleRedirectResult();
  // Firebase reports the restored user while the redirect result is still on
  // its way: the page is not told yet.
  await p.signedIn(user);
  await settle();
  assert.deepEqual(p.steps.filter(step => step[0] === 'page-notified' && step[1]), []);
  p.answerRedirect();
  await handling;
  await settle();
  const order = p.steps.filter(step => step[0] === 'confirmed' || step[0] === 'receipt-held' || (step[0] === 'page-notified' && step[1]));
  assert.deepEqual(order, [['confirmed', 'google-redirect'], ['receipt-held', 'redirect-user', true, 'google'], ['page-notified', 'redirect-user']]);
});

test('every signed in page asks for the held receipt once its auth state is settled, after the page was notified', async () => {
  const p = page({ planAnswers: true });
  await p.signedIn(p.googleUser);
  await settle();
  const order = p.names().filter(name => ['page-notified', 'receipt-sent'].includes(name));
  assert.deepEqual(order, ['page-notified', 'receipt-sent']);
  assert.deepEqual(p.steps.find(step => step[0] === 'receipt-sent'), ['receipt-sent', 'google-user']);
});

test('a signed out page asks for no receipt', async () => {
  const p = page();
  await p.signedIn(null);
  await settle();
  assert.deepEqual(p.steps.filter(step => step[0] === 'receipt-sent' && step[1]), []);
});
