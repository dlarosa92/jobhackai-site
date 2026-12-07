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
function harness({ fail = false, search = '' } = {}) {
  const signup = deferred(), flush = deferred(), authReady = deferred(), login = deferred(), oauth = deferred();
  const events = [], redirects = [], clicks = {};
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
  const user = { uid: 'staff-fixture', email: 'staff@example.test' };
  let currentUser = user;
  const location = { search, replace: v => redirects.push(v) };
  Object.defineProperty(location, 'href', { get: () => 'https://app.jobhackai.io/login' + search, set: v => redirects.push(v) });
  const ctx = {
    URL, URLSearchParams, console: { log() {}, warn() {}, error: (...args) => events.push(['console.error', String(args[0])]) },
    document: { getElementById: id => fields[id] ?? null, body: { style: {} } },
    window: { location, sessionStorage: storage, FirebaseAuthManager: { isAuthReady: () => true }, JHA: {
      trackEventSafe: (...args) => events.push(args),
      cookieConsent: { flushAnalyticsBeforeNavigate: () => flush.promise }
    } },
    location, sessionStorage: storage, localStorage: storage,
    setTimeout: callback => { timers.push({ id: nextTimer, callback }); return nextTimer++; },
    clearTimeout: id => { timers = timers.filter(timer => timer.id !== id); },
    waitForAuthReady: () => authReady.promise, AUTH_PENDING: Symbol('pending'),
    authManager: {
      onAuthStateChange: callback => { authListener = callback; return () => {}; },
      getCurrentUser: () => currentUser,
      isEmailPasswordUser: () => true,
      signUp: async () => {
        signups++;
        events.push(['signup-call']);
        authListener(user);
        await signup.promise;
        if (fail) throw new Error('signup failed');
        return { success: true, user, verificationEmailSent: true };
      },
      // Firebase also notifies listeners before a sign in call resolves.
      signIn: async () => {
        events.push(['login-call']);
        authListener(user);
        await login.promise;
        return { success: true, user };
      },
      signInWithGoogle: async () => { events.push(['oauth-call', 'Google']); authListener(user); return oauth.promise; },
      signInWithLinkedIn: async () => { events.push(['oauth-call', 'LinkedIn']); authListener(user); return oauth.promise; }
    },
    signupForm: { addEventListener: (_event, callback) => { submit = callback; } },
    loginForm: { addEventListener: (_event, callback) => { loginSubmit = callback; } },
    googleSignInBtn: providerButton('Google'), linkedinSignInBtn: providerButton('LinkedIn'),
    selectedPlan: null, signupError: {}, loginError: {},
    // The Terms request never answers: no navigation may wait for it.
    // Each flow's hold has its own nonce; a flow releases and records only its own.
    holdTermsAcceptance: provider => { events.push(['terms-hold', provider]); return 'flow-' + provider; },
    releaseHeldTermsAcceptance: nonce => events.push(['terms-release', nonce]),
    clearHeldTermsAcceptance: () => events.push(['terms-clear']),
    hideError() {}, showError: (_target, message) => events.push(['error', message]),
    isValidEmail: () => true, isStrongPassword: () => true,
    planRequiresPayment: () => false,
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
    section('  const unsubscribe = authManager.onAuthStateChange', '  // ===== FORM TOGGLING') +
    section('  googleSignInBtn?.addEventListener', '  // ===== EMAIL/PASSWORD LOGIN') +
    section('  loginForm?.addEventListener', '  // ===== EMAIL/PASSWORD SIGNUP') +
    section('  signupForm?.addEventListener', '  // ===== FORGOT PASSWORD') +
    '\nthis.backgroundCheck = checkAuth;', ctx);
  return { signup, flush, authReady, login, oauth, events, redirects, fields,
    submit: () => submit({ preventDefault() {} }),
    loginSubmit: () => loginSubmit({ preventDefault() {} }),
    signInWith: provider => clicks[provider](),
    publishAuth: () => authListener(user),
    runTimers: () => { const due = timers; timers = []; due.forEach(timer => timer.callback()); },
    backgroundCheck: ctx.backgroundCheck,
    // js/navigation.js logout(): intent first, then sign out, then clear the
    // intent just before it navigates to /login.html.
    startLogout: () => storage.setItem('logout-intent', '1'),
    finishLogout: () => { currentUser = null; storage.removeItem('logout-intent'); },
    // Another tab signed in a different account: Firebase shares the session.
    switchAccount: () => { currentUser = { uid: 'other-fixture', email: 'other@example.test' }; },
    body: ctx.document.body,
    get signups() { return signups; }, user };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

for (const search of ['', '?redirect=%2Flinkedin-optimizer.html']) test('signup owns navigation until account setup and analytics flush finish: ' + (search || 'default route'), async () => {
  const h = harness({ search });
  const check = h.backgroundCheck(); // A restore check already waiting on Firebase.
  h.publishAuth(); // A passive redirect already queued before the submission.
  const attempt = h.submit();
  const duplicate = h.submit(); // A duplicate submit must not create a second account.
  h.authReady.resolve(h.user);
  await check;
  h.runTimers();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.signups, 1);
  h.signup.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 1);
  assert.deepEqual(h.redirects, []); // Even after signup, wait for consented flush.
  h.flush.resolve();
  await Promise.all([attempt, duplicate]);
  assert.equal(h.redirects.length, 1);
  const destination = new URL(h.redirects[0], 'https://app.jobhackai.io');
  assert.equal(destination.pathname, '/verify-email.html');
  assert.equal(destination.searchParams.get('email'), 'staff@example.test');
  assert.equal(destination.searchParams.get('sent'), '1');
  assert.equal(destination.searchParams.get('redirect'), search ? '/linkedin-optimizer.html' : null);
});

test('failed signup unlocks retry, produces no signup conversion and releases its held Terms acceptance', async () => {
  const h = harness({ fail: true });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
  assert.deepEqual(h.events.filter(x => x[0].startsWith('terms')), [['terms-hold', 'password'], ['terms-release', 'flow-password']]);
  assert.equal(h.fields.signupContinueBtn.disabled, false);
  await h.submit();
  assert.equal(h.signups, 2);
});

test('an ordinary restored login still redirects without reporting a signup', async () => {
  const h = harness();
  h.publishAuth();
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
});

// The Terms request never answers in this harness, and timers fire only when
// a test runs them. Every flow still navigates: the login page stores the
// acceptance and starts its request, and never waits for it. The retry of an
// unconfirmed acceptance belongs to js/firebase-auth.js, not this page.

test('signup stores the Terms acceptance before the account is created and navigates without waiting for it', async () => {
  const h = harness();
  const attempt = h.submit();
  assert.deepEqual(h.events.slice(0, 2), [['terms-hold', 'password'], ['signup-call']], 'on the device before any network call');
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.deepEqual(h.events.filter(x => x[0] === 'terms'), [['terms', 'staff-fixture', 'flow-password']]);
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
  assert.deepEqual(h.events.filter(x => x[0] === 'terms-retry' || x[0] === 'terms-release'), []);
});

for (const [provider, providerId] of [['Google', 'google.com'], ['LinkedIn', 'oidc.linkedin.com']]) test(`a ${provider} sign in holds the Terms acceptance first and navigates without waiting for it`, async () => {
  const h = harness();
  const attempt = h.signInWith(provider);
  assert.deepEqual(h.events.slice(0, 2), [['terms-hold', providerId], ['oauth-call', provider]], 'on the device before any network call');
  h.oauth.resolve({ success: true, user: h.user });
  await settle();
  h.runTimers(); // Its own 500 ms wait; the Terms request is still unanswered.
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  assert.deepEqual(h.events.filter(x => x[0] === 'terms'), [['terms', 'staff-fixture', 'flow-' + providerId]]);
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
  assert.deepEqual(h.redirects, ['/dashboard.html']);
});

test('a restored sign in redirects at once and leaves the Terms retry to js/firebase-auth.js', async () => {
  const h = harness();
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  assert.equal(await check, true);
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  const passive = harness();
  passive.publishAuth();
  passive.runTimers();
  await settle();
  assert.deepEqual(passive.redirects, ['/dashboard.html']);
  assert.deepEqual([...h.events, ...passive.events].filter(x => x[0].startsWith('terms')), []);
});

// Navigation guards: a restore check whose auth result is already stale, and
// the passive redirect's 200 ms timer, stand down for a flow or logout.

test('a signup started as Firebase reports the restored user keeps navigation', async () => {
  const h = harness();
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  const attempt = h.submit(); // Before the restore check resumes.
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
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
  h.flush.resolve();
  await attempt;
  assert.equal(await check, false);
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('a signup that finishes before the passive redirect timer fires keeps its own navigation and undims the page', async () => {
  const h = harness();
  h.publishAuth(); // Dims the page and starts the 200 ms timer.
  assert.equal(h.body.style.opacity, '0.7');
  const attempt = h.submit();
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  h.runTimers();
  await settle();
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
  assert.equal(h.body.style.opacity, '');
});

test('an email login that finishes before the passive redirect timer fires keeps its own navigation', async () => {
  const h = harness();
  h.publishAuth();
  const attempt = h.loginSubmit();
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard.html']);
});

for (const provider of ['Google', 'LinkedIn']) test(`a ${provider} sign in running when the passive redirect timer fires keeps its own navigation`, async () => {
  const h = harness();
  h.publishAuth();
  const attempt = h.signInWith(provider);
  h.oauth.resolve({ success: true, user: h.user });
  await settle();
  h.runTimers(); // The passive timer stands down first; then the sign in's own 500 ms wait ends.
  await attempt;
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard.html']);
});

test('a flow still running when the passive redirect stands down keeps the page dimmed', async () => {
  const h = harness();
  h.publishAuth();
  const attempt = h.submit(); // Still running when the redirect decides.
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.body.style.opacity, '0.7');
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('a logout started before the passive redirect timer fires keeps navigation', async () => {
  const h = harness();
  h.publishAuth();
  h.startLogout();
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []);
});

test('a logout that finishes before the passive redirect timer fires keeps navigation and undims the page', async () => {
  const h = harness();
  h.publishAuth();
  h.startLogout();
  h.finishLogout();
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.body.style.opacity, '');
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

test('signup CTA mode opens signup without a plan, preserving plan precedence', () => {
  assert.deepEqual(initialFormFor('?mode=signup&utm_source=pinterest'), [['signup']]);
  assert.deepEqual(initialFormFor('?mode=signup&plan=free'), [['signup', 'free', true]]);
  assert.deepEqual(initialFormFor('?mode=login'), [['login']]);
  assert.deepEqual(initialFormFor(''), [['login']]);
});
