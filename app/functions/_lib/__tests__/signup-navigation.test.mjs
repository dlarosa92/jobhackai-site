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
function harness({ fail = false, search = '', termsRetry = null } = {}) {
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
        authListener(user);
        await signup.promise;
        if (fail) throw new Error('signup failed');
        return { success: true, user, verificationEmailSent: true };
      },
      // Firebase also notifies listeners before a sign in call resolves.
      signIn: async () => {
        authListener(user);
        await login.promise;
        return { success: true, user };
      },
      signInWithGoogle: async () => { authListener(user); return oauth.promise; },
      signInWithLinkedIn: async () => { authListener(user); return oauth.promise; }
    },
    signupForm: { addEventListener: (_event, callback) => { submit = callback; } },
    loginForm: { addEventListener: (_event, callback) => { loginSubmit = callback; } },
    googleSignInBtn: providerButton('Google'), linkedinSignInBtn: providerButton('LinkedIn'),
    selectedPlan: null, signupError: {}, loginError: {},
    holdTermsAcceptance() {}, releaseHeldTermsAcceptance() {},
    hideError() {}, showError: (_target, message) => events.push(['error', message]),
    isValidEmail: () => true, isStrongPassword: () => true,
    planRequiresPayment: () => false,
    recordTermsAcceptance: async () => events.push(['terms']),
    // A Google redirect sign in holds its Terms acceptance until the account is known.
    retryPendingTermsAcceptance: async pendingUser => {
      events.push(['terms-retry', pendingUser?.uid]);
      if (termsRetry) await termsRetry.promise;
    },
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

test('failed signup unlocks retry and produces no signup conversion', async () => {
  const h = harness({ fail: true });
  const attempt = h.submit();
  h.signup.resolve();
  await attempt;
  h.runTimers();
  await settle(); // The queued passive redirect first awaits any held Terms acceptance.
  assert.deepEqual(h.redirects, []);
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
  assert.equal(h.fields.signupContinueBtn.disabled, false);
  await h.submit();
  assert.equal(h.signups, 2);
});

test('an ordinary restored login still redirects without reporting a signup', async () => {
  const h = harness();
  h.publishAuth();
  h.runTimers();
  await new Promise(resolve => setImmediate(resolve)); // The redirect first settles any held Terms acceptance.
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  assert.deepEqual(h.events.filter(x => x[0] === 'terms-retry'), [['terms-retry', 'staff-fixture']]);
  assert.equal(h.events.filter(x => x[0] === 'sign_up').length, 0);
});

test('a restored sign in records held Terms acceptance before it redirects', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.redirects, []); // Still recording the acceptance held across the Google redirect.
  terms.resolve();
  assert.equal(await check, true);
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  assert.deepEqual(h.events.filter(x => x[0] === 'terms-retry'), [['terms-retry', 'staff-fixture']]);
});

test('a signup started while held Terms acceptance is recorded keeps navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await new Promise(resolve => setImmediate(resolve));
  const attempt = h.submit(); // The person starts a signup during the wait.
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('a signup that finishes while held Terms acceptance is recorded keeps its own navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  const attempt = h.submit(); // Started and handed off before the record settles.
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  terms.resolve();
  assert.equal(await check, false);
  assert.equal(h.redirects.length, 1);
  const destination = new URL(h.redirects[0], 'https://app.jobhackai.io');
  assert.equal(destination.pathname, '/verify-email.html');
  assert.equal(destination.searchParams.get('sent'), '1');
});

test('a logout started while held Terms acceptance is recorded keeps navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  h.startLogout();
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
});

test('a logout that finishes while held Terms acceptance is recorded keeps navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  h.startLogout();
  h.finishLogout(); // Signed out and intent cleared, its own navigation already sent.
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
  assert.deepEqual(h.events.filter(x => x[0] === 'console.error'), []); // Stood down, not through its catch.
});

test('another account signed in while held Terms acceptance is recorded stops the redirect', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  h.switchAccount();
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, []);
});

test('a signup started before Firebase is ready that finishes during the Terms wait keeps its own navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck(); // Still waiting on Firebase.
  const attempt = h.submit();
  h.authReady.resolve(h.user);
  await settle();
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  terms.resolve();
  assert.equal(await check, false);
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('an email login that finishes while held Terms acceptance is recorded keeps its own navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  const attempt = h.loginSubmit();
  h.login.resolve();
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, ['/dashboard.html']);
});

for (const provider of ['Google', 'LinkedIn']) test(`a ${provider} sign in that finishes while held Terms acceptance is recorded keeps its own navigation`, async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  const check = h.backgroundCheck();
  h.authReady.resolve(h.user);
  await settle();
  const attempt = h.signInWith(provider);
  h.oauth.resolve({ success: true, user: h.user });
  await settle();
  h.runTimers(); // The sign in waits 500 ms before it navigates.
  await attempt;
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  terms.resolve();
  assert.equal(await check, false);
  assert.deepEqual(h.redirects, ['/dashboard.html']);
});

test('a passive redirect waits for held Terms acceptance', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  h.publishAuth();
  h.runTimers();
  await settle();
  assert.deepEqual(h.redirects, []); // Still recording the held acceptance.
  terms.resolve();
  await settle();
  assert.deepEqual(h.redirects, ['/dashboard.html']);
  assert.deepEqual(h.events.filter(x => x[0] === 'terms-retry'), [['terms-retry', 'staff-fixture']]);
});

test('a signup that finishes during a passive redirect wait keeps its own navigation and undims the page', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  h.publishAuth();
  assert.equal(h.body.style.opacity, '0.7');
  h.runTimers();
  await settle();
  const attempt = h.submit();
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  terms.resolve();
  await settle();
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
  assert.equal(h.body.style.opacity, '');
});

test('a signup that finishes before the passive redirect timer fires keeps its own navigation', async () => {
  const h = harness();
  h.publishAuth(); // Dims the page and starts the 200 ms timer.
  const attempt = h.submit();
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  h.runTimers();
  await settle();
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('a flow still running when a passive redirect stands down keeps the page dimmed', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  h.publishAuth();
  h.runTimers();
  await settle();
  const attempt = h.submit(); // Still running when the redirect decides.
  terms.resolve();
  await settle();
  assert.deepEqual(h.redirects, []);
  assert.equal(h.body.style.opacity, '0.7');
  h.signup.resolve();
  h.flush.resolve();
  await attempt;
  assert.equal(h.redirects.length, 1);
  assert.equal(new URL(h.redirects[0], 'https://app.jobhackai.io').pathname, '/verify-email.html');
});

test('a logout started during a passive redirect wait keeps navigation', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  h.publishAuth();
  h.runTimers();
  await settle();
  h.startLogout();
  terms.resolve();
  await settle();
  assert.deepEqual(h.redirects, []);
});

test('a logout that finishes during a passive redirect wait keeps navigation and undims the page', async () => {
  const terms = deferred();
  const h = harness({ termsRetry: terms });
  h.publishAuth();
  h.runTimers();
  await settle();
  h.startLogout();
  h.finishLogout();
  terms.resolve();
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
