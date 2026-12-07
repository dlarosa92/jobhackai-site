// js/firebase-auth.js, which every signed in page loads, sends the Terms
// acceptance this browser still holds for the signed in account: at most one
// request per page load, never awaited, never for another account, and also
// on the page a LinkedIn same window sign in completes on. The real
// firebase-auth.js and terms-acceptance.js run in a vm context; only the
// Firebase SDK, sibling modules and browser globals are stubbed. Requests
// never answer and timers never fire.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL('../../../../js/' + path, import.meta.url), 'utf8');
// Strip ES module syntax; each module's imports are provided by the context.
const stripImports = source => source.replace(/^import\s[\s\S]*?\sfrom\s+['"][^'"]+['"];[ \t]*$/gm, '');
const authSource = stripImports(read('firebase-auth.js'))
  .replace(/^export default authManager;$/m, '')
  .replace(/^export \{[^}]*\};$/m, '')
  .replace(/^export async function /m, 'async function ');
const termsSource = read('terms-acceptance.js').replace(/^export /gm, '');
assert.ok(!/^\s*(import|export)\s/m.test(authSource), 'module syntax fully stripped');

const HELD_KEY = 'jobhackai:terms-acceptance-held';
const BOUND_KEY = 'jobhackai:terms-acceptance-bound';
const settle = () => new Promise(resolve => setImmediate(resolve));

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size; }
  };
}

function sessionToken(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [encode({ alg: 'RS256' }), encode({ exp: Math.floor(Date.now() / 1000) + 600, ...claims }), 'signature'].join('.');
}

function sdkUser(uid, provider, token = 'token-' + uid) {
  return { uid, email: uid + '@example.test', emailVerified: true, displayName: null,
    providerData: [{ providerId: provider }], metadata: { creationTime: new Date().toUTCString() },
    getIdToken: async () => token, reload: async () => {} };
}

// One page load: a fresh context runs firebase-auth.js with its real Terms module.
function page({ local = {}, session = {}, tokenSession = false, credential = null } = {}) {
  const localStorage = storage(local), sessionStorage = storage(session);
  const requests = [], notified = [];
  let authListener;
  const window = {
    location: { href: 'https://app.jobhackai.io/dashboard.html', search: '', hostname: 'app.jobhackai.io', origin: 'https://app.jobhackai.io' },
    // The plan lookup answers; only the Terms request never does.
    PlanCache: { getPlan: async () => ({ plan: 'free' }), invalidate() {} }
  };
  const ctx = {
    window, localStorage, sessionStorage, URL, URLSearchParams, atob, JSON, Promise, Date,
    console: { log() {}, warn() {}, error() {} },
    navigator: { userAgent: 'fixture' },
    document: { cookie: '', dispatchEvent() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    BroadcastChannel: class { postMessage() {} close() {} },
    fetch: (url, init) => { requests.push({ url, init }); return new Promise(() => {}); },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    // Firebase SDK
    initializeApp: () => ({}), getAuth: () => ({ currentUser: null }),
    onAuthStateChanged: (_auth, callback) => { authListener = callback; },
    setPersistence: async () => {}, browserSessionPersistence: {}, inMemoryPersistence: {},
    getRedirectResult: async () => null, getAdditionalUserInfo: () => null,
    GoogleAuthProvider: class { setCustomParameters() {} },
    OAuthProvider: class { constructor(id) { this.id = id; } credential(value) { return { providerId: this.id, ...value }; } },
    signInWithCredential: async () => {
      if (!credential) throw Object.assign(new Error('credential rejected'), { code: 'auth/invalid-credential' });
      return { user: credential };
    },
    signOut: async () => {},
    signInWithEmailAndPassword() {}, createUserWithEmailAndPassword() {}, signInWithPopup() {}, signInWithRedirect() {},
    sendPasswordResetEmail() {}, updateProfile() {}, sendEmailVerification() {}, applyActionCode() {}, checkActionCode() {},
    verifyPasswordResetCode() {}, confirmPasswordReset() {},
    // Sibling modules
    firebaseConfig: {}, createAuthToolReturn: () => ({ carryTo: url => url, destination: () => '/dashboard.html' }),
    storeTokens() {}, clearTokens() { sessionStorage.removeItem('firebase_id_token'); },
    tokenManagerIsAuthenticated: () => tokenSession, getIdTokenSync: () => sessionStorage.getItem('firebase_id_token'),
    apiFetchJSON: async () => ({ plan: 'free' }),
    recordVerifiedSignup: async () => false, recordLinkedInRedirectSignup: async () => false
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // terms-acceptance.js keeps its own module scope, as in the browser.
  vm.runInContext(`const { retryPendingTermsAcceptance } = (() => {\n${termsSource}\nreturn { retryPendingTermsAcceptance };\n})();`, ctx);
  vm.runInContext(authSource + '\nthis.authManager = authManager;', ctx);
  ctx.authManager.onAuthStateChange(user => notified.push(user?.uid ?? null));
  return {
    requests, notified, localStorage, sessionStorage, authManager: ctx.authManager,
    terms: () => requests.filter(r => r.url === '/api/accept-terms'),
    signedIn: user => authListener(user),
    bound: () => JSON.parse(localStorage.getItem(BOUND_KEY) || 'null'),
    held: () => JSON.parse(localStorage.getItem(HELD_KEY) || 'null')
  };
}

const pending = (...uids) => ({ [BOUND_KEY]: JSON.stringify(Object.fromEntries(uids.map(uid => [uid, { at: Date.now() - 60000 }]))) });

test('a signed in page sends the pending acceptance once, and the page carries on while it is unanswered', async () => {
  const p = page({ local: pending('owner') });
  const owner = sdkUser('owner', 'google.com');
  const first = p.signedIn(owner);
  const second = p.signedIn(owner); // Firebase may report the same user again.
  await Promise.all([first, second]);
  await settle();
  const terms = p.terms();
  assert.equal(terms.length, 1, 'one request per page load');
  assert.equal(terms[0].init.method, 'POST');
  assert.equal(terms[0].init.keepalive, true);
  assert.equal(terms[0].init.headers.Authorization, 'Bearer token-owner');
  assert.deepEqual(p.notified, ['owner', 'owner'], 'auth listeners ran although the request never answered and no timer fired');
  assert.ok(p.bound().owner, 'kept until the server confirms it');

  // A page whose account has nothing pending sends nothing.
  const other = page({ local: pending('owner') });
  await other.signedIn(sdkUser('someone-else', 'password'));
  await settle();
  assert.equal(other.terms().length, 0);
  assert.deepEqual(other.notified, ['someone-else']);
});

test('a pending acceptance survives logout and is sent only once its own account signs in again', async () => {
  const p = page({ local: pending('account-a') });
  await p.signedIn(sdkUser('account-b', 'password'));
  await settle();
  assert.equal(p.terms().length, 0, 'never sent for another account');
  await p.authManager.signOut();
  await p.signedIn(null);
  assert.ok(p.bound()['account-a'], 'logout keeps it, bound to its account');

  const next = page({ local: { [BOUND_KEY]: p.localStorage.getItem(BOUND_KEY) } });
  await next.signedIn(sdkUser('account-a', 'password'));
  await settle();
  assert.equal(next.terms().length, 1);
  assert.equal(next.terms()[0].init.headers.Authorization, 'Bearer token-account-a');

  // While a logout is in progress Firebase may still report the user: no request.
  const leaving = page({ local: pending('account-a'), session: { 'logout-intent': '1' } });
  await leaving.signedIn(sdkUser('account-a', 'password'));
  await settle();
  assert.equal(leaving.terms().length, 0);
});

for (const restore of ['sdk', 'plain']) {
  test(`a LinkedIn same window sign in records the held acceptance on the page it completes on (${restore} session)`, async () => {
    // The callback page stored these tokens, then navigated here.
    const token = sessionToken({ user_id: 'linkedin-user', sub: 'linkedin-user', email: 'member@example.test',
      firebase: { sign_in_provider: 'oidc.linkedin.com' } });
    const p = page({
      local: { [HELD_KEY]: JSON.stringify({ provider: 'oidc.linkedin.com', at: Date.now() - 60000 }) },
      session: { firebase_id_token: token, linkedin_oidc_id_token: 'oidc-fixture', linkedin_pending_init: '1' },
      tokenSession: true,
      credential: restore === 'sdk' ? sdkUser('linkedin-user', 'oidc.linkedin.com', 'sdk-token') : null
    });
    await p.signedIn(null); // Firebase starts without an SDK session; the stored tokens restore it.
    await settle();
    const terms = p.terms();
    assert.equal(terms.length, 1);
    assert.equal(terms[0].init.keepalive, true);
    assert.equal(terms[0].init.headers.Authorization, 'Bearer ' + (restore === 'sdk' ? 'sdk-token' : token));
    assert.equal(p.held(), null, 'the held acceptance is now bound to the account');
    assert.ok(p.bound()['linkedin-user']);
    assert.deepEqual(p.notified, ['linkedin-user']);
  });
}
