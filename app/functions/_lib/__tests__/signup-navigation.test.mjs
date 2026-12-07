import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../../../js/login-page.js', import.meta.url), 'utf8');
const toolReturnSource = readFileSync(new URL('../../../../js/auth-tool-return.js', import.meta.url), 'utf8').replace(/^export /gm, '');
function section(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

// Run the actual page handlers together. Firebase publishes the signed-in user
// before verification mail/profile work resolves, as it did in production.
// Timers fire only when a test runs them, and the Terms request, the plan
// lookup, the analytics flush and (unless a test answers it) the checkout
// request never answer.
// `emailSent`: what signUp reports about the verification email. null (the
// default) is the usual case: it left the email to the verify email page.
// `plan`: a plan chosen before sign in; any plan but free needs a checkout.
// `syncUser`: the auth manager already knows the session when the page
// subscribes, so it calls back before onAuthStateChange returns.
// `receiptHeld`: false stands for a receipt module that neither held nor sent
// the sign_up event (an earlier copy kept by the browser).
// `afterLogout`: this page was opened by a logout, which left its intent in
// the tab. The page's own load check then runs as in the browser.
// `confirmsSignOut`: false stands for an earlier copy of the auth script,
// which cannot say when Firebase reports no session.
// `ownLinkedIn`: only `linkedin` answers a LinkedIn sign in, not `oauth`.
// `host`: the origin the page is served from.
function harness({ fail = false, search = '', plan = null, syncUser = false, emailSent = null, receiptHeld = true, afterLogout = false, confirmsSignOut = true, ownLinkedIn = false, host = 'https://app.jobhackai.io' } = {}) {
  const signedOut = deferred();
  const signup = deferred(), authReady = deferred(), login = deferred(), oauth = deferred(), checkout = deferred(), linkedin = deferred();
  const events = [], redirects = [], clicks = {}, marks = [], heldSignups = [], tokenRefreshes = [], pageListeners = {};
  let unsubscribed = 0;
  let timers = [], nextTimer = 1;
  let authListener, submit, loginSubmit, signups = 0;
  const values = new Map();
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const fields = Object.fromEntries(Object.entries({
    firstName: 'Staff', lastName: 'Test', signupEmail: 'staff@example.test',
    signupPassword: 'Test-only-password-1', signupContinueBtn: '', acceptTerms: '',
    loginEmail: 'staff@example.test', loginPassword: 'Test-only-password-1', loginContinueBtn: ''
  }).map(([id, value]) => [id, { value, checked: true, style: {}, textContent: 'Sign Up' }]));
  const providerButton = provider => {
    const button = { textContent: provider, disabled: false };
    button.addEventListener = (_event, callback) => { clicks[provider] = () => callback.call(button, { preventDefault() {} }); };
    return button;
  };
  const user = { uid: 'staff-fixture', email: 'staff@example.test', getIdToken: async refresh => { tokenRefreshes.push(refresh); return 'token'; } };
  let currentUser = user;
  if (plan) values.set('selectedPlan', JSON.stringify({ planId: plan, timestamp: Date.now() }));
  if (afterLogout) values.set('logout-intent', '1');
  const location = { search, replace: v => redirects.push(v) };
  Object.defineProperty(location, 'href', { get: () => host + '/login' + search, set: v => redirects.push(v) });
  const ctx = {
    URL, URLSearchParams, console: { log() {}, warn() {}, error: (...args) => events.push(['console.error', String(args[0])]) },
    document: { getElementById: id => fields[id] ?? null, body: { style: {} } },
    window: { location, sessionStorage: storage, FirebaseAuthManager: { isAuthReady: () => true },
      addEventListener: (type, callback) => { pageListeners[type] = callback; }, JHA: {
      trackEventSafe: (...args) => events.push(args),
      cookieConsent: { flushAnalyticsBeforeNavigate: () => { events.push(['flush-call']); return new Promise(() => {}); } }
    } },
    location, sessionStorage: storage, localStorage: storage,
    setTimeout: callback => { timers.push({ id: nextTimer, callback }); return nextTimer++; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    waitForAuthReady: () => authReady.promise, AUTH_PENDING: Symbol('pending'),
    authManager: {
      onAuthStateChange: callback => {
        authListener = callback;
        if (syncUser) callback(user); // Before the unsubscribe function exists.
        return () => { unsubscribed++; };
      },
      getCurrentUser: () => currentUser,
      ...(confirmsSignOut ? { whenSignedOut: () => signedOut.promise } : {}),
      isEmailPasswordUser: () => true,
      signUp: async () => {
        signups++;
        events.push(['signup-call']);
        authListener(user);
        await signup.promise;
        if (fail) throw new Error('signup failed');
        return { success: true, user, verificationEmailSent: emailSent };
      },
      // Firebase also notifies listeners before a sign in call resolves.
      signIn: async () => {
        events.push(['login-call']);
        authListener(user);
        await login.promise;
        return { success: true, user };
      },
      signInWithGoogle: async () => { events.push(['oauth-call', 'Google']); authListener(user); return oauth.promise; },
      // `linkedin` answers this one alone, for a test that runs both providers at once.
      signInWithLinkedIn: async () => { events.push(['oauth-call', 'LinkedIn']); authListener(user); return ownLinkedIn ? linkedin.promise : Promise.race([oauth.promise, linkedin.promise]); }
    },
    signupForm: { addEventListener: (_event, callback) => { submit = callback; } },
    loginForm: { addEventListener: (_event, callback) => { loginSubmit = callback; } },
    googleSignInBtn: providerButton('Google'), linkedinSignInBtn: providerButton('LinkedIn'),
    selectedPlan: plan, signupError: {}, loginError: {}, hasLogoutIntent: afterLogout,
    fetch: (url, init) => { events.push(['fetch', url, JSON.parse(init.body).plan]); return checkout.promise; },
    // js/auth-timing.js and js/signup-receipt.js: browser storage only.
    markNavigation: url => marks.push(['navigate', url]),
    markSessionFound: path => marks.push(['found', path]),
    holdSignupReceipt: (heldUser, isNew, method, details) => { events.push(['signup-receipt', heldUser?.uid, isNew, method, details?.plan]); return receiptHeld; },
    sendHeldSignup: (heldUser, options) => { heldSignups.push([heldUser?.uid, options?.fromThisPage === true]); return false; },
    // The Terms request never answers: no navigation may wait for it.
    // Each flow's hold has its own nonce; a flow releases and records only its own.
    holdTermsAcceptance: provider => { events.push(['terms-hold', provider]); return 'flow-' + provider; },
    releaseHeldTermsAcceptance: nonce => events.push(['terms-release', nonce]),
    clearHeldTermsAcceptance: () => events.push(['terms-clear']),
    hideError() {}, showError: (_target, message) => events.push(['error', message]),
    isValidEmail: () => true, isStrongPassword: () => true,
    planRequiresPayment: chosen => !!chosen && chosen !== 'free',
    recordTermsAcceptance: (recordUser, nonce) => { events.push(['terms', recordUser?.uid, nonce]); return new Promise(() => {}); },
    // js/firebase-auth.js owns the retry now; the login page must not call it.
    retryPendingTermsAcceptance: retryUser => { events.push(['terms-retry', retryUser?.uid]); return new Promise(() => {}); },
    identifyUser: uid => events.push(['identity', uid])
  };
  vm.createContext(ctx);
  vm.runInContext(toolReturnSource + '\n' + section('const toolReturn =', 'function getResolvedStoredAuthFlagValue') +
    section('// Unified post-auth redirect helper', '// Safe fallback initialization'), ctx);
  vm.runInContext(section('    let loginInProgress = false;', '    // Get DOM elements') +
    section('  const checkAuth = async () => {', '  // UX FIX: Run auth check') +
    section('  // The callback can run before onAuthStateChange returns', '  // ===== FORM TOGGLING') +
    section('  googleSignInBtn?.addEventListener', '  // ===== EMAIL/PASSWORD LOGIN') +
    section('  loginForm?.addEventListener', '  // ===== EMAIL/PASSWORD SIGNUP') +
    section('  signupForm?.addEventListener', '  // ===== FORGOT PASSWORD') +
    '\nthis.backgroundCheck = checkAuth;' +
    (afterLogout ? section('  // UX FIX: Run auth check', "  // Don't return early") : ''), ctx);
  return { signup, authReady, login, oauth, linkedin, checkout, events, redirects, fields, marks, heldSignups, tokenRefreshes,
    get pendingTimers() { return timers.length; },
    get unsubscribed() { return unsubscribed; },
    // The browser restored this page from its back/forward cache.
    pageShow: persisted => pageListeners.pageshow({ persisted }),
    returnWithBack: () => pageListeners.pageshow({ persisted: true }),
    googleButton: ctx.googleSignInBtn,
    submit: () => submit({ preventDefault() {} }),
    loginSubmit: () => loginSubmit({ preventDefault() {} }),
    signInWith: provider => clicks[provider](),
    publishAuth: () => authListener(user),
    runTimers: () => { const due = timers; timers = []; due.forEach(timer => timer.callback()); },
    backgroundCheck: ctx.backgroundCheck,
    // js/navigation.js logout(): intent first, then sign out, then clear the
    // intent just before it navigates to /login.html.
    startLogout: () => storage.setItem('logout-intent', '1'),
    get logoutIntent() { return storage.getItem('logout-intent'); },
    get logoutIntentAt() { return storage.getItem('logout-intent-at'); },
    rememberLogoutTime: () => storage.setItem('logout-intent-at', String(Date.now())),
    // Firebase reported no session on this page.
    confirmSignedOut: () => signedOut.resolve(),
    finishLogout: () => { currentUser = null; storage.removeItem('logout-intent'); },
    // Another tab signed in a different account: Firebase shares the session.
    switchAccount: () => { currentUser = { uid: 'other-fixture', email: 'other@example.test' }; },
    body: ctx.document.body,
    get signups() { return signups; }, user };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

for (const search of ['', '?redirect=%2Flinkedin-optimizer.html']) test('signup leaves as soon as the account exists, with its sign_up event held for the verify page: ' + (search || 'default route'), async () => {
  const h = harness({ search });
  const check = h.backgroundCheck(); // A restore check already waiting on Firebase.
  const attempt = h.submit();
  const duplicate = h.submit(); // A duplicate submit must not create a second account.
  h.authReady.resolve(h.user);
  await check;
  h.runTimers();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.signups, 1);
  h.signup.resolve();
  await Promise.all([attempt, duplicate]); // Nothing else is answered: no flush, no Terms reply, no timer.
  assert.equal(h.redirects.length, 1);
  assert.equal(h.pendingTimers, 0);
  assert.deepEqual(h.events.filter(x => x[0] === 'flush-call'), []);
  // This page is leaving, so it sends no event itself: one receipt, for this account.
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
  assert.deepEqual(h.events.filter(x => x[0] === 'signup-receipt'), [['signup-receipt', 'staff-fixture', true, 'email', 'free']]);
  assert.deepEqual(h.events.filter(x => x[0] === 'identity'), [['identity', 'staff-fixture']]);
  const destination = new URL(h.redirects[0], 'https://app.jobhackai.io');
  assert.equal(destination.pathname, '/verify-email');
  // The address stays out of the URL: analytics and logs see page addresses.
  assert.equal(destination.searchParams.get('email'), null);
  assert.equal(h.redirects[0].includes('example.test'), false);
  // The verification email is the verify page's job now: no claim that it was sent.
  assert.equal(destination.searchParams.get('sent'), null);
  assert.equal(destination.searchParams.get('redirect'), search ? '/linkedin-optimizer.html' : null);
});

for (const [emailSent, sent] of [[true, '1'], [false, '0']]) test(`a device that could not keep the follow up note tells the verify page what signUp did itself: sent=${sent}`, async () => {
  const h = harness({ emailSent });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').searchParams.get('sent'), sent);
});

test('a receipt module that neither holds nor sends the event leaves it to the login page, once', async () => {
  const h = harness({ receiptHeld: false });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  assert.equal(JSON.stringify(h.events.filter(x => x[0] === 'sign_up')), JSON.stringify([['sign_up', { method: 'email', transport_type: 'beacon' }]]));
  assert.deepEqual(h.events.filter(x => x[0] === 'flush-call'), [], 'still no wait before leaving');
  assert.equal(h.redirects.length, 1);
});

test('a signup with a plan chosen reports that plan on its receipt', async () => {
  const h = harness({ plan: 'monthly' });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  assert.deepEqual(h.events.filter(x => x[0] === 'signup-receipt'), [['signup-receipt', 'staff-fixture', true, 'email', 'monthly']]);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email');
});

test('failed signup unlocks retry, produces no signup conversion and releases its held Terms acceptance', async () => {
  const h = harness({ fail: true });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.events.filter(x => x[0] === 'sign_up' || x[0] === 'signup-receipt').length, 0);
  assert.deepEqual(h.events.filter(x => x[0].startsWith('terms')), [['terms-hold', 'password'], ['terms-release', 'flow-password']]);
  assert.equal(h.fields.signupContinueBtn.disabled, false);
  await h.submit();
  assert.equal(h.signups, 2);
});

test('an ordinary restored login redirects at once, with no timer and no dimming, and reports no signup', () => {
  const h = harness();
  h.publishAuth();
  assert.deepEqual(h.redirects, ['/dashboard']); // Before anything is awaited.
  assert.equal(h.pendingTimers, 0);
  assert.equal(h.body.style.opacity, undefined);
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
  assert.deepEqual(h.marks, [['found', 'already-signed-in'], ['navigate', '/dashboard']]);
  assert.equal(h.unsubscribed, 1);
});

// The Terms request never answers in this harness, and no test below runs a
// timer before it checks the navigation. Every flow still navigates: the login page stores the
// acceptance and starts its request, and never waits for it. The retry of an
// unconfirmed acceptance belongs to js/firebase-auth.js, not this page.

test('signup stores the Terms acceptance before the account is created and navigates without waiting for it', async () => {
  const h = harness();
  const attempt = h.submit();
  assert.deepEqual(h.events.slice(0, 2), [['terms-hold', 'password'], ['signup-call']], 'on the device before any network call');
  h.signup.resolve();
  await attempt;
  assert.deepEqual(h.events.filter(x => x[0] === 'terms'), [['terms', 'staff-fixture', 'flow-password']]);
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email');
  assert.deepEqual(h.events.filter(x => x[0] === 'terms-retry' || x[0] === 'terms-release'), []);
});

for (const [provider, providerId] of [['Google', 'google.com'], ['LinkedIn', 'oidc.linkedin.com']]) test(`a ${provider} sign in holds the Terms acceptance first and navigates without waiting for it`, async () => {
  const h = harness();
  const attempt = h.signInWith(provider);
  assert.deepEqual(h.events.slice(0, 2), [['terms-hold', providerId], ['oauth-call', provider]], 'on the device before any network call');
  h.oauth.resolve({ success: true, user: h.user });
  await attempt; // No timer has fired; the Terms request is still unanswered.
  assert.deepEqual(h.redirects, ['/dashboard']);
  assert.equal(h.pendingTimers, 0, 'its fallback timer is cleared');
  assert.equal(h.body.style.opacity, undefined);
  assert.deepEqual(h.events.filter(x => x[0] === 'terms'), [['terms', 'staff-fixture', 'flow-' + providerId]]);
  assert.deepEqual(h.events.filter(x => x[0] === 'fetch'), []);
});

test('a LinkedIn same window sign in keeps its held Terms acceptance for the page that completes it', async () => {
  const h = harness();
  const attempt = h.signInWith('LinkedIn');
  h.oauth.resolve({ success: false, error: 'Redirecting to authentication...', redirecting: true });
  await attempt;
  assert.deepEqual(h.events.filter(x => x[0].startsWith('terms')), [['terms-hold', 'oidc.linkedin.com']]);
  for (const outcome of [{ success: false, error: 'Popup was closed. Please try again.' }, { success: false, error: null }]) {
    const other = harness();
    const closed = other.signInWith('LinkedIn');
    other.oauth.resolve(outcome);
    await closed;
    assert.deepEqual(other.events.filter(x => x[0].startsWith('terms')), [['terms-hold', 'oidc.linkedin.com'], ['terms-release', 'flow-oidc.linkedin.com']]);
  }
});

test('an email login drops any Terms acceptance an earlier attempt in this tab still holds, before signing in', async () => {
  const h = harness();
  const attempt = h.loginSubmit();
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.events.filter(x => x[0].startsWith('terms') || x[0] === 'login-call'), [['terms-clear'], ['login-call']]);
  assert.deepEqual(h.redirects, ['/dashboard']);
});

test('a restored sign in redirects at once and leaves the Terms retry to js/firebase-auth.js', async () => {
  const h = harness();
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  assert.equal(await check, true);
  assert.deepEqual(h.redirects, ['/dashboard']);
  const passive = harness();
  passive.publishAuth();
  assert.deepEqual(passive.redirects, ['/dashboard']);
  assert.deepEqual([...h.events, ...passive.events].filter(x => x[0].startsWith('terms')), []);
});

// Navigation guards: a restore check whose auth result is already stale, and
// the page's auth listener, stand down for a flow or logout. Every navigation
// goes through one gate, and the first one wins.

test('a signup started as Firebase reports the restored user keeps navigation', async () => {
  const h = harness();
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  const attempt = h.submit(); // Before the restore check resumes.
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
  h.signup.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email');
});

for (const [label, act] of [
  ['a logout started', h => h.startLogout()],
  ['a logout that finished', h => { h.startLogout(); h.finishLogout(); }],
  ['another account signed in', h => h.switchAccount()]
]) test(`${label} before the restore check resumes stops its redirect`, async () => {
  const h = harness();
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  act(h);
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
  assert.deepEqual(h.events.filter(x => x[0] === 'console.error'), []); // Stood down, not through its catch.
});

test('a signup started before Firebase is ready keeps its own navigation', async () => {
  const h = harness();
  const check = h.backgroundCheck(); // Still waiting on Firebase.
  const attempt = h.submit();
  h.authReady.resolve(h.user);
  await settle();
  h.signup.resolve();
  await attempt;
  assert.equal(await check, false);
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email');
});

test('a flow counted before the restore check waits keeps navigation even after it has handed off', async () => {
  const h = harness({ fail: true });
  const check = h.backgroundCheck(); // Counts the flows, then waits on Firebase.
  const attempt = h.submit();
  h.signup.resolve();
  await attempt; // The signup failed and handed navigation back.
  h.authReady.resolve(h.user);
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
});

test('Firebase publishing the user during an email login leaves navigation to the login, and nothing navigates again', async () => {
  const h = harness();
  const attempt = h.loginSubmit(); // signIn notifies the page's listener before it resolves.
  assert.deepEqual(h.redirects, []);
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard']);
  h.publishAuth(); // A later notification.
  h.authReady.resolve(h.user);
  assert.equal(await h.backgroundCheck(), true); // It ran, and the gate refused it.
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard']);
  assert.deepEqual(h.marks.filter(x => x[0] === 'navigate'), [['navigate', '/dashboard']]);
});

for (const provider of ['Google', 'LinkedIn']) test(`Firebase publishing the user during a ${provider} sign in leaves navigation to the sign in`, async () => {
  const h = harness();
  const attempt = h.signInWith(provider);
  h.publishAuth();
  assert.deepEqual(h.redirects, []);
  h.oauth.resolve({ success: true, user: h.user });
  await attempt;
  h.publishAuth();
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard']);
});

test('an already signed in visit navigates first: a signup submitted afterwards cannot navigate again', async () => {
  const h = harness();
  h.publishAuth();
  assert.deepEqual(h.redirects, ['/dashboard']);
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard']);
});

test('a session the auth manager already knows redirects from inside the subscription, and the page still unsubscribes', () => {
  const h = harness({ syncUser: true }); // Called back before onAuthStateChange returned.
  assert.deepEqual(h.redirects, ['/dashboard']);
  assert.deepEqual(h.events.filter(x => x[0] === 'console.error'), []);
  assert.equal(h.unsubscribed, 1);
  h.publishAuth();
  assert.deepEqual(h.redirects, ['/dashboard']);
});

test('a logout started before Firebase publishes the user keeps navigation', () => {
  const h = harness();
  h.startLogout();
  h.publishAuth();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.unsubscribed, 0); // Still listening for the next sign in.
});

for (const [label, act] of [
  ['a logout that finished', h => { h.startLogout(); h.finishLogout(); }],
  ['another account signed in', h => h.switchAccount()]
]) test(`a notification for the earlier account after ${label} redirects nobody`, () => {
  const h = harness();
  act(h);
  h.publishAuth(); // Still names the earlier account.
  assert.deepEqual(h.redirects, []);
});

// A paid plan chosen before sign in is the one path that waits: for its
// checkout session, and for nothing else.

for (const [label, start, finish] of [
  ['an email login', h => h.loginSubmit(), h => h.login.resolve()],
  ['a Google sign in', h => h.signInWith('Google'), h => h.oauth.resolve({ success: true, user: h.user })],
  ['a LinkedIn sign in', h => h.signInWith('LinkedIn'), h => h.oauth.resolve({ success: true, user: h.user })]
]) test(`${label} with a paid plan chosen waits only for its checkout session`, async () => {
  const h = harness({ plan: 'pro' });
  const attempt = start(h);
  h.publishAuth(); // The listener leaves a paid plan to the flow.
  finish(h);
  await settle();
  assert.deepEqual(h.events.filter(x => x[0] === 'fetch'), [['fetch', '/api/stripe-checkout', 'pro']]);
  assert.deepEqual(h.redirects, []);
  assert.deepEqual(h.tokenRefreshes, [false], 'a token issued by this sign in is not refreshed');
  assert.deepEqual(h.heldSignups, [['staff-fixture', true]], 'this page sends the signup event of an account it created');
  h.checkout.resolve({ json: async () => ({ ok: true, url: 'https://checkout.stripe.test/session' }) });
  await attempt;
  assert.deepEqual(h.redirects, ['https://checkout.stripe.test/session']);
});

test('a restored session with a paid plan chosen refreshes its token, and a failed checkout falls back to pricing', async () => {
  const h = harness({ plan: 'pro' });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  assert.deepEqual(h.tokenRefreshes, [true]);
  assert.deepEqual(h.redirects, []);
  h.checkout.resolve({ json: async () => ({ ok: false }) });
  assert.equal(await check, true);
  assert.deepEqual(h.redirects, ['/pricing']);
});

// Returning with Back can restore the page as it was left, mid sign in.

for (const [label, start, finish, button] of [
  ['an email login', h => h.loginSubmit(), h => h.login.resolve(), h => h.fields.loginContinueBtn],
  ['a Google sign in', h => h.signInWith('Google'), h => h.oauth.resolve({ success: true, user: h.user }), h => h.googleButton]
]) test(`returning with Back after ${label} restores its button and lets the page navigate again`, async () => {
  const h = harness();
  const original = button(h).textContent;
  const attempt = start(h);
  finish(h);
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard']);
  assert.equal(button(h).disabled, true);
  h.returnWithBack();
  assert.equal(button(h).disabled, false);
  assert.equal(button(h).textContent, original);
  const again = start(h);
  await again;
  assert.equal(h.redirects.length, 2);
});

test('an ordinary page show leaves a running sign in alone', async () => {
  const h = harness();
  const attempt = h.loginSubmit();
  h.pageShow(false);
  await h.loginSubmit(); // Still refused: the first login is running.
  assert.equal(h.events.filter(x => x[0] === 'login-call').length, 1);
  assert.equal(h.fields.loginContinueBtn.disabled, true);
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard']);
});

function initialFormFor(search) {
  const shown = [];
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = {
    URL, URLSearchParams, Date,
    window: { location: { search, href: 'https://app.jobhackai.io/login' + search }, sessionStorage: storage },
    sessionStorage: storage, localStorage: storage,
    resetPasswordSuccess: null,
    console: { log() {}, warn() {} },
    hideSelectedPlanBanner: () => {},
    showSelectedPlanBanner: () => {},
    showSignupForm: (...args) => shown.push(['signup', ...args]),
    showLoginForm: () => shown.push(['login']),
    getStoredFirebaseAuthRecord: () => null
  };
  vm.runInNewContext(toolReturnSource + '\n' + section('const toolReturn =', 'function getResolvedStoredAuthFlagValue') + '\n' + section('  // === PLAN DETECTION', '  // === AUTH CHECK'), ctx);
  return shown;
}

test('after a logout the login page keeps the intent until Firebase reports no session, and navigates nowhere meanwhile', async () => {
  const h = harness({ afterLogout: true });
  await settle();
  assert.equal(h.logoutIntent, '1', 'the sign out is not confirmed yet');
  // A session that survived the logout is still reported to the page.
  h.publishAuth();
  h.authReady.resolve(h.user);
  assert.equal(await h.backgroundCheck(), false);
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, [], 'the account that logged out is not brought back');
  assert.equal(h.logoutIntent, '1');
  h.confirmSignedOut();
  await settle();
  assert.equal(h.logoutIntent, null);
  assert.deepEqual(h.redirects, []);
});

test('a sign in started while a logout is still being confirmed replaces it', async () => {
  const h = harness({ afterLogout: true });
  await settle();
  const attempt = h.loginSubmit();
  assert.equal(h.logoutIntent, null, 'cleared at the click, before Firebase is asked');
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard']);
  h.confirmSignedOut(); // The earlier sign out is confirmed late: nothing to undo.
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard']);
});

test('with an earlier copy of the auth script the intent is cleared after the load check, as before', async () => {
  const h = harness({ afterLogout: true, confirmsSignOut: false });
  await settle();
  assert.equal(h.logoutIntent, null);
  assert.deepEqual(h.redirects, []);
});

test('starting a sign in clears the logout intent and the time it was set', async () => {
  const h = harness({ afterLogout: true });
  h.rememberLogoutTime();
  await settle();
  h.signInWith('Google');
  assert.equal(h.logoutIntent, null);
  assert.equal(h.logoutIntentAt, null);
});

// The page found a session while its buttons were already usable; the click
// took over from the session check, then ended without a sign in.
for (const [provider, outcome] of [['Google', { success: false }], ['Google', { success: false, error: 'Popup was blocked.' }],
  ['LinkedIn', { success: false, error: null }], ['LinkedIn', { success: false, error: 'Popup was closed. Please try again.' }]]) {
  test(`a ${provider} sign in that ends without one (${outcome.error || 'closed silently'}) acts on the session the browser already had`, async () => {
    const h = harness();
    const check = h.backgroundCheck();
    const attempt = h.signInWith(provider);
    h.authReady.resolve(h.user);
    assert.equal(await check, false, 'the click owns navigation while it runs');
    assert.deepEqual(h.redirects, []);
    h.oauth.resolve(outcome);
    await attempt;
    await settle();
    assert.deepEqual(h.redirects, ['/dashboard']);
    assert.deepEqual(h.marks.filter(mark => mark[0] === 'found'), [['found', 'already-signed-in']]);
  });

  test(`a ${provider} sign in that ends without one (${outcome.error || 'closed silently'}) stays on the form when there is no session`, async () => {
    const h = harness();
    h.finishLogout(); // No signed in account.
    h.authReady.resolve(null);
    const attempt = h.signInWith(provider);
    h.oauth.resolve(outcome);
    await attempt;
    await settle();
    assert.deepEqual(h.redirects, []);
    assert.equal(h.pendingTimers, 0);
  });
}

test('a LinkedIn same window sign in that is leaving the page does not act on an earlier session', async () => {
  const h = harness();
  h.authReady.resolve(h.user);
  const attempt = h.signInWith('LinkedIn');
  h.oauth.resolve({ success: false, error: 'Redirecting to authentication...', redirecting: true });
  await attempt;
  await settle();
  assert.deepEqual(h.redirects, []);
});

test('a sign in that ends while a newer one owns the page neither rechecks the session nor frees the page', async () => {
  const h = harness({ plan: 'pro' });
  h.authReady.resolve(h.user);
  const google = h.signInWith('Google'); // Its popup is open.
  h.signInWith('LinkedIn');              // A second sign in, started before the first ended.
  h.linkedin.resolve({ success: true, user: h.user }); // It completes and asks for its checkout.
  await settle();
  h.oauth.resolve({ success: false });   // Then the Google popup is closed.
  await google; await settle();
  assert.equal(h.events.filter(event => event[0] === 'fetch').length, 1, 'one checkout, not a second from a recheck');
  h.publishAuth(); // Firebase reports the account again: the LinkedIn sign in still owns navigation.
  await settle();
  assert.equal(h.events.filter(event => event[0] === 'fetch').length, 1);
  assert.deepEqual(h.redirects, []);
});

test('a newer sign in that ends without one joins the checkout an older one already asked for', async () => {
  const h = harness({ plan: 'pro', ownLinkedIn: true });
  h.authReady.resolve(h.user);
  h.signInWith('Google');                 // Its popup is open.
  const linkedIn = h.signInWith('LinkedIn'); // A second one, the newest on the page.
  h.oauth.resolve({ success: true, user: h.user }); // Google completes and asks for its checkout.
  await settle();
  assert.equal(h.events.filter(event => event[0] === 'fetch').length, 1);
  h.linkedin.resolve({ success: false }); // The LinkedIn popup is closed: it rechecks the session.
  await linkedIn; await settle();
  assert.equal(h.events.filter(event => event[0] === 'fetch').length, 1, 'still one checkout request');
  h.checkout.resolve({ ok: true, json: async () => ({ ok: true, url: 'https://checkout.stripe.test/session' }) });
  await settle();
  assert.deepEqual(h.redirects, ['https://checkout.stripe.test/session'], 'and one navigation');
});

test('the page asks for the address the host serves, not the ".html" one it would redirect', async () => {
  // A tool to return to keeps its own query; the checkout address on another origin is left alone.
  const tool = harness({ search: '?redirect=%2Flinkedin-optimizer.html' });
  tool.authReady.resolve(tool.user);
  assert.equal(await tool.backgroundCheck(), true);
  assert.deepEqual(tool.redirects, ['/linkedin-optimizer']);

  const paid = harness({ plan: 'pro' });
  const attempt = paid.loginSubmit();
  paid.login.resolve();
  await settle();
  paid.checkout.resolve({ ok: true, json: async () => ({ ok: true, url: 'https://checkout.stripe.test/session.html?x=1' }) });
  await attempt;
  assert.deepEqual(paid.redirects, ['https://checkout.stripe.test/session.html?x=1']);

  // A local static server only knows the file names, however it is reached.
  for (const host of ['http://localhost:8788', 'http://127.0.0.1:8788', 'http://jobhackai.local', 'http://192.168.1.20:8080', 'http://[::1]:8080', 'http://app.localhost:8788']) {
    const local = harness({ host });
    local.authReady.resolve(local.user);
    assert.equal(await local.backgroundCheck(), true);
    assert.deepEqual(local.redirects, ['/dashboard.html'], host);
  }
});

test('the direct address keeps the query and the hash, and never names another host', () => {
  const source = readFileSync(new URL('../../../../js/login-page.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function directAddress(target) {'), source.indexOf('// Once Firebase has confirmed a sign in'));
  const directAddress = new Function('window', 'URL', body + '; return directAddress;')({ location: { href: 'https://app.jobhackai.io/login?plan=free' } }, URL);
  const same = target => assert.equal(directAddress(target), target, target);
  assert.equal(directAddress('/verify-email.html?sent=1&redirect=%2Fdashboard.html'), '/verify-email?sent=1&redirect=%2Fdashboard.html');
  assert.equal(directAddress('/linkedin-optimizer.html#results'), '/linkedin-optimizer#results');
  assert.equal(directAddress('https://app.jobhackai.io/dashboard.html?paid=1'), '/dashboard?paid=1');
  assert.equal(directAddress('pricing.html'), '/pricing');
  for (const target of ['/index.html', '/auth/action/index.html', '/dashboard', '/a.HTML', 'https://checkout.stripe.test/c.html',
    'https://app.jobhackai.io//other.test/a.html', '/.//other.test/a.html', '//other.test/a.html', 'javascript:void(0)']) same(target);
});

test('signup CTA mode opens signup without a plan, preserving plan precedence', () => {
  assert.deepEqual(initialFormFor('?mode=signup&utm_source=pinterest'), [['signup']]);
  assert.deepEqual(initialFormFor('?mode=signup&plan=free'), [['signup', 'free', true]]);
  assert.deepEqual(initialFormFor('?mode=login'), [['login']]);
  assert.deepEqual(initialFormFor(''), [['login']]);
});
