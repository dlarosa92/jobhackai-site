// Local-only auth funnel regression tests. Auth/provider methods and API traffic
// are intercepted; shipped login, verification, and return-path logic run intact.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const ts = require('typescript');
const root = process.env.UI_SOURCE_ROOT || path.resolve(__dirname, '../../..');
const origin = 'http://localhost:4180';
const key = 'jha-auth-tool-return-v1';
const target = '/linkedin-optimizer.html';
const browserType = process.env.AUTH_TEST_BROWSER === 'webkit' ? webkit : chromium;
let helper, browser;
before(async () => {
  const source = fs.readFileSync(path.join(root, 'js/auth-tool-return.js'), 'utf8');
  helper = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  browser = await browserType.launch({ headless: true });
});
after(async () => { await browser?.close(); });
function storage() {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
}
function location(search = '') { return { href: origin + '/login.html' + search, search }; }

test('return allowlist accepts only exact tool entry paths', () => {
  for (const tool of ['linkedin-optimizer', 'interview-questions', 'resume-feedback-pro', 'cover-letter-generator', 'mock-interview', 'voice-interview']) {
    for (const suffix of ['', '.html']) assert.equal(helper.safeToolReturnPath('/' + tool + suffix), '/' + tool + suffix);
  }
  for (const value of [null, undefined, 1, {}, [], '', 'linkedin-optimizer.html', 'https://evil.test/linkedin-optimizer.html', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '/linkedin-optimizer.html?token=synthetic', '/linkedin-optimizer.html#fragment', '/linkedin-optimizer.html/../login.html', '/../linkedin-optimizer.html', '/%2Flinkedin-optimizer.html', '%2Flinkedin-optimizer.html', '/linkedin-optimizer.html\n', '/api/linkedin/analyze', '/dashboard.html']) {
    assert.equal(helper.safeToolReturnPath(value), null, String(value));
  }
});

test('URL decoding happens once and invalid explicit redirects clear saved intent', () => {
  const s = storage();
  helper.createAuthToolReturn(location('?redirect=%2Flinkedin-optimizer.html'), s, 100);
  assert.ok(s.getItem(key));
  for (const redirect of ['https://evil.test', '//evil.test', '/linkedin-optimizer.html?x=1', '%2Flinkedin-optimizer.html']) {
    s.setItem(key, JSON.stringify({ path: target, createdAt: 100 }));
    const flow = helper.createAuthToolReturn(location('?redirect=' + encodeURIComponent(redirect)), s, 101);
    assert.equal(flow.destination(), '/dashboard.html');
    assert.equal(s.getItem(key), null);
  }
});

test('stored intent expires after 30 minutes and rejects future or malformed records', () => {
  const s = storage();
  const savedAt = 10000;
  for (const [age, expected] of [[0, target], [1799999, target], [1800000, '/dashboard.html'], [-1, '/dashboard.html']]) {
    s.setItem(key, JSON.stringify({ path: target, createdAt: savedAt }));
    assert.equal(helper.createAuthToolReturn(location(), s, savedAt + age).destination(), expected);
  }
  for (const value of ['invalid json', '{}', JSON.stringify({ path: '//evil.test', createdAt: savedAt }), JSON.stringify({ path: target, createdAt: '10000' })]) {
    s.setItem(key, value);
    assert.equal(helper.createAuthToolReturn(location(), s, savedAt).destination(), '/dashboard.html');
  }
});

test('blocked storage does not prevent a safe explicit return or its verification handoff', () => {
  const blocked = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }, removeItem() { throw Error('blocked'); } };
  const flow = helper.createAuthToolReturn(location('?redirect=' + encodeURIComponent(target)), blocked);
  assert.equal(flow.destination(), target);
  assert.equal(new URL(flow.carryTo('/verify-email.html?sent=1'), origin).searchParams.get('redirect'), target);
  assert.equal(helper.createAuthToolReturn(location(), blocked).destination(), '/dashboard.html');
});

test('consumption clears session state while concurrent callbacks retain the same destination', () => {
  const s = storage();
  const flow = helper.createAuthToolReturn(location('?redirect=' + encodeURIComponent(target)), s);
  assert.equal(flow.destination(), target);
  assert.equal(s.getItem(key), null);
  assert.equal(flow.destination(), target);
  assert.equal(helper.createAuthToolReturn(location(), s).destination(), '/dashboard.html');
});

test('tool intent survives verification and return-to-login links with existing parameters', () => {
  const s = storage();
  const flow = helper.createAuthToolReturn(location('?redirect=' + encodeURIComponent(target)), s);
  const verify = new URL(flow.carryTo('/verify-email.html?sent=1&plan=free'), origin);
  assert.equal(verify.searchParams.get('sent'), '1');
  assert.equal(verify.searchParams.get('plan'), 'free');
  assert.equal(verify.searchParams.get('redirect'), target);
  const verification = helper.createAuthToolReturn(verify, s);
  assert.equal(new URL(verification.carryTo('/login.html?mode=signup'), origin).searchParams.get('redirect'), target);
  assert.equal(verification.destination(), target);
});

test('same-window LinkedIn callback resumes stored intent, ignores callback query, and tolerates import failure', async () => {
  const source = fs.readFileSync(path.join(root, 'app/functions/api/auth/linkedin/callback.js'), 'utf8');
  const start = source.indexOf("let destination = '/dashboard.html';");
  const end = "window.location.href = frontendOrigin + destination;";
  assert.ok(start > 0);
  const code = source.slice(start, source.indexOf(end, start) + end.length);
  const importBoundary = "await import(frontendOrigin + '/js/auth-tool-return.js')";
  assert.ok(code.includes(importBoundary));
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('window', 'frontendOrigin', 'loadHelper', code.replace(importBoundary, "await loadHelper(frontendOrigin + '/js/auth-tool-return.js')"));
  for (const failImport of [false, true]) {
    const s = storage();
    helper.createAuthToolReturn(location('?redirect=' + encodeURIComponent(target)), s);
    const win = { location: { search: '?redirect=https://evil.test', href: origin + '/api/auth/linkedin/callback?code=synthetic' } };
    await run(win, origin, async url => {
      assert.equal(url, origin + '/js/auth-tool-return.js');
      if (failImport) throw Error('synthetic module failure');
      return { createAuthToolReturn: loc => {
        assert.equal(loc.search, '');
        return helper.createAuthToolReturn(loc, s);
      } };
    });
    assert.equal(win.location.href, origin + (failImport ? '/dashboard.html' : target));
  }
});

// Exercise the real outgoing email-settings builder and sender method. Only
// Firebase's sendEmailVerification transport is intercepted, never invoked.
function verificationSenderFixture() {
  const text = fs.readFileSync(path.join(root,'js/firebase-auth.js'),'utf8');
  const source = ts.createSourceFile('firebase-auth.js',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const names = new Set(['getVerificationActionCodeSettings','isRecoverableActionSettingsError','PROD_APP_ORIGIN','VERIFICATION_ACTION_PATH','ACTION_SETTINGS_RECOVERABLE_CODES']);
  const parts=[];
  let method;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.has(node.name?.text)) parts.push(node.getText(source));
    if (ts.isVariableDeclaration(node) && names.has(node.name.getText(source))) parts.push('const '+node.getText(source)+';');
    if (ts.isMethodDeclaration(node) && node.name.getText(source)==='_sendVerificationEmail') method=node.getText(source);
    ts.forEachChild(node,visit);
  }
  visit(source);
  assert.equal(parts.length,names.size);
  assert.ok(method);
  return `import {createAuthToolReturn} from '/js/auth-tool-return.js';
    ${parts.join('\n')}
    window.__capturedVerificationSettings=[];
    async function sendEmailVerification(_user,settings){window.__capturedVerificationSettings.push(settings || null);}
    class FixtureSender { ${method} }
    const sender=new FixtureSender();
    window.__authFixture.sendVerificationEmail=async()=>{
      await sender._sendVerificationEmail(window.__authFixture.getCurrentUser(),'fixture');
      return {success:true};
    };
    window.__authFixture.sendSignupEmail=user=>sender._sendVerificationEmail(user,'signup');
  `;
}

async function fixture(t, { query = '?redirect=%2Flinkedin-optimizer.html', existing = false, verified = true, storedPlan = null, returningEmail = false, initialPath = '/login.html', captureEmail = false, termsStatuses = [], googleOutcome = 'popup', followUpOutcome = 'sent', slowUnverifiedReload = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  context.setDefaultTimeout(5000);
  t.after(async () => { await context.unrouteAll({ behavior: 'wait' }); await context.close(); });
  const requests = [], errors = [];
  await context.addInitScript(({ existing, verified, storedPlan, returningEmail, googleOutcome, slowUnverifiedReload }) => {
    // A returning user's remembered email selects Login without clicking the
    // explicit form toggle, which deliberately clears an old plan selection.
    if (returningEmail) {
      sessionStorage.setItem('user-authenticated', 'true');
      sessionStorage.setItem('firebase:authUser:fixture:[DEFAULT]', JSON.stringify({ email: 'synthetic@example.test' }));
    }
    if (storedPlan && !sessionStorage.getItem('__fixture_plan_seeded')) {
      sessionStorage.setItem('__fixture_plan_seeded', '1');
      const selection = JSON.stringify({ planId: storedPlan, timestamp: Date.now() });
      sessionStorage.setItem('selectedPlan', selection);
      localStorage.setItem('selectedPlan', selection);
    }
    const persisted = JSON.parse(sessionStorage.getItem('__fixture_auth') || 'null');
    let user = null;
    const listeners = new Set();
    function signIn(provider = 'password', emailVerified = verified) {
      // The ID token says how and when this session signed in.
      const signInProvider = { google: 'google.com', linkedin: 'oidc.linkedin.com' }[provider] || provider;
      const authTime = Math.floor(Date.now() / 1000);
      user = { uid: 'synthetic-auth-user', email: 'synthetic@example.test', emailVerified, provider,
        providerData: [{ providerId: provider === 'google' ? 'google.com' : provider }],
        getIdToken: async () => 'synthetic-auth-token',
        getIdTokenResult: async () => ({ claims: { auth_time: authTime, firebase: { sign_in_provider: signInProvider } } }),
        // slowUnverifiedReload: the account is checked slowly and is still unverified.
        reload: async () => { if (slowUnverifiedReload) { await new Promise(resolve => setTimeout(resolve, 500)); return; } user.emailVerified = true; } };
      sessionStorage.setItem('__fixture_auth', JSON.stringify({ provider, emailVerified }));
      for (const listener of listeners) listener(user);
      return { success: true, user, verificationEmailSent: true };
    }
    if (persisted) signIn(persisted.provider, persisted.emailVerified);
    else if (existing) signIn();
    function recordAuthBoundary(method) {
      sessionStorage.setItem('__fixture_auth_boundary', JSON.stringify({method,
        sessionPlan:sessionStorage.getItem('selectedPlan'), localPlan:localStorage.getItem('selectedPlan')}));
    }
    window.JHA = {trackEventSafe(name,params) {
      const events=JSON.parse(sessionStorage.getItem('__fixture_auth_events') || '[]');
      events.push({name,params});
      sessionStorage.setItem('__fixture_auth_events',JSON.stringify(events));
    }};
    window.__authFixture = {
      getCurrentUser: () => user,
      waitForAuthReady: async () => user,
      isAuthReady: () => true,
      isEmailPasswordUser: u => u?.provider === 'password',
      onAuthStateChange: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      signIn: async () => { recordAuthBoundary('login'); return signIn(); },
      signUp: async () => { recordAuthBoundary('signup'); return signIn('password', false); },
      signInWithGoogle: async () => {
        // 'redirect' mirrors the SDK fallback: the popup failed and a full page
        // redirect started, which resolves exactly like a closed popup.
        if (googleOutcome === 'redirect') sessionStorage.setItem('google-redirect-in-progress', '1');
        if (googleOutcome !== 'popup') return { success: false, error: null };
        return signIn('google', true);
      },
      _isGoogleRedirectInProgress: () => sessionStorage.getItem('google-redirect-in-progress') === '1',
      signInWithLinkedIn: async () => signIn('linkedin', true),
      sendVerificationEmail: async () => { throw Error('Fixture must never send an email'); }
    };
    window.FirebaseAuthManager = window.__authFixture;
  }, { existing, verified, storedPlan, returningEmail, googleOutcome, slowUnverifiedReload });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    // No Firebase network request is sent. These SDK boundaries record the
    // synthetic action code while the shipped handler and return helper run.
    if (url.href === 'https://www.gstatic.com/firebasejs/12.1.0/firebase-app.js') {
      return route.fulfill({contentType:'application/javascript',body:'export const initializeApp=()=>({});'});
    }
    if (url.href === 'https://www.gstatic.com/firebasejs/12.1.0/firebase-auth.js') {
      return route.fulfill({contentType:'application/javascript',body:`
        export const getAuth=()=>({currentUser:window.__authFixture.getCurrentUser()});
        export const applyActionCode=async(_auth,code)=>{window.__appliedEmailCode=code;};
        export const checkActionCode=async()=>({data:{email:'synthetic@example.test'}});
        export const verifyPasswordResetCode=async()=> 'synthetic@example.test';
        export const confirmPasswordReset=async()=>{};
      `});
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) {
      requests.push({ path: url.pathname, method: req.method(), body: req.postData(), authorization: req.headers().authorization });
      if (url.pathname === '/api/stripe-checkout') {
        return route.fulfill({ json: { ok: true, url: origin + '/fixture-checkout?plan=' + JSON.parse(req.postData()).plan } });
      }
      if (url.pathname === '/api/billing-status') return route.fulfill({ json: { ok: true, status: 'none' } });
      if (url.pathname === '/api/accept-terms') {
        const status = termsStatuses.length ? termsStatuses.shift() : 200;
        return route.fulfill({ status, json: { ok: status === 200 } });
      }
      return route.fulfill({ status: 404, json: { error: 'Unexpected fixture API request' } });
    }
    if (url.pathname === '/js/firebase-auth.js') {
      const sender = captureEmail ? verificationSenderFixture() : '';
      // Like js/firebase-auth.js, every signed in page sends the Terms
      // acceptance this browser still holds for its account.
      const terms = "import { retryPendingTermsAcceptance } from '/js/terms-acceptance.js';" +
        'const retryTerms = user => { if (user) retryPendingTermsAcceptance(user); };' +
        'retryTerms(window.__authFixture.getCurrentUser()); window.__authFixture.onAuthStateChange(retryTerms);';
      // Like js/firebase-auth.js, signUp only notes what the new account
      // still needs; the verify email page claims the note and does it.
      const followUp = "import { holdSignupFollowUp } from '/js/signup-follow-up.js';" +
        '{ const fixture = window.__authFixture, signUp = fixture.signUp;' +
        'fixture.signUp = async (...args) => { const result = await signUp(...args);' +
        "return holdSignupFollowUp(result.user, { displayName: 'Synthetic Candidate' }) ? { ...result, verificationEmailSent: null } : result; };" +
        'fixture.completeSignupFollowUp = async (user, note) => {' +
        "const done = JSON.parse(sessionStorage.getItem('__fixture_follow_ups') || '[]'); done.push((note.nameOnly ? 'name only: ' : '') + note.displayName);" +
        "sessionStorage.setItem('__fixture_follow_ups', JSON.stringify(done));" +
        'if (note.nameOnly) return false;' +
        // followUpOutcome: 'sent', 'failed', 'unknown' (no answer in time) or 'never' (still running).
        `const outcome = ${JSON.stringify(followUpOutcome)};` +
        "if (outcome === 'never') return new Promise(() => {});" +
        "if (outcome !== 'sent') return outcome === 'unknown' ? 'unknown' : false;" +
        'if (fixture.sendSignupEmail) await fixture.sendSignupEmail(user); return true; }; }';
      return route.fulfill({ contentType: 'application/javascript', body: terms + followUp + sender + 'export default window.__authFixture; export const waitForAuthReady=window.__authFixture.waitForAuthReady; export const AUTH_PENDING={_authPending:true};' });
    }
    if (url.pathname === '/js/firebase-config.js') return route.fulfill({contentType:'application/javascript',body:'export const firebaseConfig={};'});
    if (url.pathname === '/js/analytics.js') return route.fulfill({ contentType: 'application/javascript', body: 'export function identifyUser(){}' });
    if (url.pathname.startsWith('/js/') && !['/js/login-page.js', '/js/auth-tool-return.js', '/js/terms-acceptance.js', '/js/signup-receipt.js', '/js/signup-follow-up.js', '/js/auth-timing.js', '/js/verify-email.js', '/js/auth-action.js'].includes(url.pathname)) {
      return route.fulfill({ contentType: 'application/javascript', body: '' });
    }
    if (!['/login.html', '/verify-email.html', '/auth/action'].includes(url.pathname) && !/^\/(css|js|assets)\//.test(url.pathname)) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Local return destination</title>' });
    }
    const file = url.pathname === '/auth/action'
      ? path.join(root, 'app/public/auth/action/index.html')
      : path.resolve(root, '.' + url.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + initialPath + query);
  return { page, context, requests, errors };
}

async function emailLogin(page) {
  if (await page.locator('#signupForm').isVisible()) await page.locator('#showLoginLink').click();
  await page.locator('#loginEmail').fill('synthetic@example.test');
  await page.locator('#loginPassword').fill('SyntheticPass123');
  await page.locator('#loginContinueBtn').click();
}

test('verified email login returns to the requested tool without checkout', async t => {
  const { page, requests, errors } = await fixture(t);
  await emailLogin(page);
  await page.waitForURL(origin + target);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});

test('free tool intent supersedes an earlier stored pricing selection', async t => {
  const { page, requests, errors } = await fixture(t, { storedPlan: 'monthly' });
  await emailLogin(page);
  await page.waitForURL(origin + target);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});

test('generic login preserves an earlier stored paid selection when no tool was requested', async t => {
  const { page, requests, errors } = await fixture(t, { query: '', storedPlan: 'monthly', returningEmail: true });
  await emailLogin(page);
  await page.waitForURL('**/fixture-checkout?plan=monthly');
  assert.equal(requests.filter(r => r.path === '/api/stripe-checkout').length, 1);
  assert.deepEqual(errors, []);
});

test('unverified email login retains the tool through verification and verified continuation', async t => {
  const { page, requests, errors } = await fixture(t, { verified: false });
  await emailLogin(page);
  await page.waitForURL('**/verify-email.html?*');
  assert.equal(new URL(page.url()).searchParams.get('redirect'), target);
  await page.locator('#alreadyVerifiedLink').click();
  await page.waitForURL(origin + target);
  assert.deepEqual(requests.map(r => r.path), ['/api/billing-status']);
  assert.deepEqual(errors, []);
});

test('explicit signup mode opens signup and carries the tool after synthetic registration', async t => {
  const { page, requests, errors } = await fixture(t, { query: '?mode=signup&redirect=%2Flinkedin-optimizer.html' });
  assert.equal(await page.locator('#signupForm').isVisible(), true);
  for (const [id, value] of [['firstName', 'Synthetic'], ['lastName', 'Candidate'], ['signupEmail', 'synthetic@example.test'], ['signupPassword', 'SyntheticPass123']]) {
    await page.locator('#' + id).fill(value);
  }
  await page.locator('#acceptTerms').check();
  await page.locator('#signupContinueBtn').click();
  await page.waitForURL('**/verify-email.html?*');
  assert.equal(new URL(page.url()).searchParams.get('redirect'), target);
  assert.ok(requests.every(r => r.path === '/api/accept-terms'));
  assert.deepEqual(errors, []);
});

test('a new email account leaves at once; the verify page sends its one verification email and its sign_up event', async t => {
  const { page, errors } = await fixture(t, { query: '?mode=signup', captureEmail: true });
  for (const [id, value] of [['firstName', 'Synthetic'], ['lastName', 'Candidate'], ['signupEmail', 'synthetic@example.test'], ['signupPassword', 'SyntheticPass123']]) {
    await page.locator('#' + id).fill(value);
  }
  await page.locator('#acceptTerms').check();
  await page.locator('#signupContinueBtn').click();
  await page.waitForURL('**/verify-email.html');
  // The login page did not send it, so it does not claim that it was sent,
  // and the address is not in the URL.
  assert.equal(new URL(page.url()).search, '');
  await page.waitForFunction(() => window.__capturedVerificationSettings?.length === 1);
  await page.waitForFunction(() => /Verification email sent/.test(document.getElementById('verifyStatus')?.textContent || ''));
  assert.equal(await page.locator('#resendVerifyBtn').isEnabled(), true);
  const state = () => page.evaluate(() => ({
    followUps: JSON.parse(sessionStorage.getItem('__fixture_follow_ups') || '[]'),
    signups: JSON.parse(sessionStorage.getItem('__fixture_auth_events') || '[]').filter(event => event.name === 'sign_up'),
    note: sessionStorage.getItem('jha:signup-follow-up'), onDevice: JSON.stringify(localStorage).includes('Synthetic Candidate'),
    receipt: sessionStorage.getItem('jha_signup_receipt') }));
  const first = await state();
  assert.deepEqual(first.followUps, ['Synthetic Candidate']);
  assert.deepEqual(first.signups.map(event => event.params.method), ['email']);
  assert.equal(first.note, null);
  assert.equal(first.onDevice, false, 'the name is never left on the device');
  assert.equal(first.receipt, null);
  // A reload sends nothing more: the note and the receipt were taken.
  await page.reload();
  await page.waitForFunction(() => Array.isArray(window.__capturedVerificationSettings) && window.FirebaseAuthManager);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__capturedVerificationSettings.length), 0);
  assert.deepEqual(await state(), first);
  assert.deepEqual(errors, []);
});

async function emailSignup(page) {
  for (const [id, value] of [['firstName', 'Synthetic'], ['lastName', 'Candidate'], ['signupEmail', 'synthetic@example.test'], ['signupPassword', 'SyntheticPass123']]) {
    await page.locator('#' + id).fill(value);
  }
  await page.locator('#acceptTerms').check();
  await page.locator('#signupContinueBtn').click();
  await page.waitForURL('**/verify-email.html');
}
const verifyStatus = (page, pattern) => page.waitForFunction(source => new RegExp(source).test(document.getElementById('verifyStatus')?.textContent || ''), pattern.source);
const followUps = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('__fixture_follow_ups') || '[]'));

for (const [followUpOutcome, status] of [['failed', /Automatic send failed/], ['unknown', /taking longer than usual/]]) {
  test(`the verify page says so when its automatic email is ${followUpOutcome}, and gives Resend back`, async t => {
    const { page, errors } = await fixture(t, { query: '?mode=signup', followUpOutcome });
    await emailSignup(page);
    await verifyStatus(page, status);
    assert.equal(await page.locator('#resendVerifyBtn').isEnabled(), true);
    assert.equal((await page.locator('#resendVerifyBtn').textContent()).includes('Sending'), false);
    assert.deepEqual(await followUps(page), ['Synthetic Candidate']);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('jha:signup-follow-up')), null);
    assert.deepEqual(errors, []);
  });
}

test('Resend is held while the automatic email is being sent; a reload meanwhile sends nothing and says it may not have gone out', async t => {
  const { page, errors } = await fixture(t, { query: '?mode=signup', followUpOutcome: 'never' });
  await emailSignup(page);
  await verifyStatus(page, /Sending your verification email/);
  assert.equal(await page.locator('#resendVerifyBtn').isDisabled(), true);
  assert.match(await page.locator('#resendVerifyBtn').textContent(), /Sending/);
  assert.deepEqual(await followUps(page), ['Synthetic Candidate']);

  await page.reload();
  await verifyStatus(page, /may not have sent your verification email/);
  assert.equal(await page.locator('#resendVerifyBtn').isEnabled(), true);
  // The name is set again, which is harmless; no second email is started.
  assert.deepEqual(await followUps(page), ['Synthetic Candidate', 'name only: Synthetic Candidate']);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('jha:signup-follow-up')), null);

  await page.reload();
  await page.waitForFunction(() => window.FirebaseAuthManager && document.getElementById('resendVerifyBtn'));
  await page.waitForTimeout(300);
  assert.equal(await followUps(page).then(list => list.length), 2);
  assert.equal(await page.evaluate(() => /may not have sent/.test(document.getElementById('verifyStatus')?.textContent || '')), false);
  assert.deepEqual(errors, []);
});

test('a verification check that overlaps the automatic email does not leave Resend on "Sending..."', async t => {
  const { page, errors } = await fixture(t, { query: '?mode=signup', slowUnverifiedReload: true });
  // Left by an earlier account that verified in this browser.
  await page.evaluate(() => localStorage.setItem('emailJustVerified', String(Date.now())));
  await emailSignup(page);
  // The email is sent while the check still runs; the check then finds the account unverified.
  await verifyStatus(page, /Verification detected, syncing status/);
  assert.deepEqual(await followUps(page), ['Synthetic Candidate']);
  assert.equal(await page.locator('#resendVerifyBtn').isEnabled(), true);
  assert.equal((await page.locator('#resendVerifyBtn').textContent()).includes('Sending'), false);
  assert.deepEqual(errors, []);
});

test('already authenticated users retain tool intent, while hostile redirects fall back to dashboard', async t => {
  for (const [query, expected] of [['?redirect=%2Flinkedin-optimizer.html', target], ['?redirect=https%3A%2F%2Fevil.test', '/dashboard.html']]) {
    const { page, requests, errors } = await fixture(t, { existing: true, query });
    await page.waitForURL(origin + expected);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  }
});

test('a restored verified user keeps an explicit paid plan ahead of tool intent', async t => {
  const { page, requests, errors } = await fixture(t, {
    existing: true,
    query: '?plan=monthly&redirect=%2Flinkedin-optimizer.html'
  });
  await page.waitForURL('**/fixture-checkout?plan=monthly');
  const checkout = requests.filter(r => r.path === '/api/stripe-checkout');
  assert.equal(checkout.length, 1);
  assert.equal(JSON.parse(checkout[0].body).plan, 'monthly');
  assert.equal(checkout[0].authorization, 'Bearer synthetic-auth-token');
  assert.deepEqual(errors, []);
});

test('a restored unverified user verifies before the explicit paid checkout', async t => {
  const { page, requests, errors } = await fixture(t, {
    existing: true,
    verified: false,
    query: '?plan=monthly&redirect=%2Flinkedin-optimizer.html'
  });
  await page.waitForURL('**/verify-email.html?*');
  assert.equal(new URL(page.url()).searchParams.get('redirect'), target);
  assert.equal(requests.filter(r => r.path === '/api/stripe-checkout').length, 0);
  await page.locator('#alreadyVerifiedLink').click();
  await page.waitForURL('**/fixture-checkout?plan=monthly');
  const checkout = requests.filter(r => r.path === '/api/stripe-checkout');
  assert.equal(checkout.length, 1);
  assert.equal(JSON.parse(checkout[0].body).plan, 'monthly');
  assert.equal(checkout[0].authorization, 'Bearer synthetic-auth-token');
  assert.deepEqual(errors, []);
});

const HELD_TERMS_KEY = 'jobhackai:terms-acceptance-held';
const BOUND_TERMS_KEY = 'jobhackai:terms-acceptance-bound';
// Held acceptances stay in the tab (sessionStorage); bound ones are shared (localStorage).
const storedTerms = page => page.evaluate(([held, bound]) => [JSON.parse(sessionStorage.getItem(held)), JSON.parse(localStorage.getItem(bound))], [HELD_TERMS_KEY, BOUND_TERMS_KEY]);

test('an unconfirmed signup terms acceptance is retried on the verification page', async t => {
  const { page, requests, errors } = await fixture(t, { query: '?mode=signup&redirect=%2Flinkedin-optimizer.html', termsStatuses: [503] });
  for (const [id, value] of [['firstName', 'Synthetic'], ['lastName', 'Candidate'], ['signupEmail', 'synthetic@example.test'], ['signupPassword', 'SyntheticPass123']]) {
    await page.locator('#' + id).fill(value);
  }
  await page.locator('#acceptTerms').check();
  await page.locator('#signupContinueBtn').click();
  await page.waitForURL('**/verify-email.html?*');
  await page.waitForFunction(([held, bound]) => !sessionStorage.getItem(held) && !localStorage.getItem(bound), [HELD_TERMS_KEY, BOUND_TERMS_KEY]);
  const terms = requests.filter(r => r.path === '/api/accept-terms');
  assert.equal(terms.length, 2, 'the failed confirmation is retried once, then cleared');
  assert.ok(terms.every(r => r.authorization === 'Bearer synthetic-auth-token'));
  assert.deepEqual(errors, []);
});

test('a Google redirect sign in records the held terms acceptance when it completes', async t => {
  const { page, requests, errors } = await fixture(t, { googleOutcome: 'redirect' });
  await page.locator('#googleSignIn').click();
  await page.waitForFunction(key => !!sessionStorage.getItem(key), HELD_TERMS_KEY);
  const [held, bound] = await storedTerms(page);
  assert.equal(held.provider, 'google.com', 'held until the account is known');
  assert.equal(bound, null);
  assert.equal(requests.length, 0);
  // The provider returns to the login page with the session established.
  await page.evaluate(() => sessionStorage.setItem('__fixture_auth', JSON.stringify({ provider: 'google', emailVerified: true })));
  await page.reload();
  await page.waitForURL(origin + target);
  assert.deepEqual(requests.map(r => [r.path, r.authorization]), [['/api/accept-terms', 'Bearer synthetic-auth-token']]);
  // Navigation did not wait for the reply: the acceptance is bound to the
  // account until a signed in page sees it confirmed.
  const [heldAfter, boundAfter] = await storedTerms(page);
  assert.equal(heldAfter, null);
  assert.ok(boundAfter === null || Object.keys(boundAfter).join() === 'synthetic-auth-user');
  assert.deepEqual(errors, []);
});

test('a closed Google popup leaves no terms acceptance behind', async t => {
  const { page, requests, errors } = await fixture(t, { googleOutcome: 'closed' });
  await page.locator('#googleSignIn').click();
  await page.waitForFunction(() => !document.getElementById('googleSignIn').disabled);
  assert.deepEqual(await storedTerms(page), [null, null]);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});

for (const provider of ['google', 'linkedin']) {
  test(`${provider} popup completion retains tool intent`, async t => {
    const { page, requests, errors } = await fixture(t);
    await page.locator('#' + provider + 'SignIn').click();
    await page.waitForURL(origin + target);
    assert.ok(requests.every(r => r.path === '/api/accept-terms'));
    assert.deepEqual(errors, []);
  });
}

for (const provider of ['email', 'google', 'linkedin']) {
  test(`fresh paid plan keeps checkout priority over tool return after ${provider} sign-in`, async t => {
    const { page, requests, errors } = await fixture(t, { query: '?plan=monthly&redirect=%2Flinkedin-optimizer.html', returningEmail: provider === 'email' });
    if (provider === 'email') await emailLogin(page);
    else await page.locator('#' + provider + 'SignIn').click();
    await page.waitForURL('**/fixture-checkout?plan=monthly');
    const checkout = requests.filter(r => r.path === '/api/stripe-checkout');
    assert.equal(checkout.length, 1);
    assert.equal(JSON.parse(checkout[0].body).plan, 'monthly');
    assert.equal(checkout[0].authorization, 'Bearer synthetic-auth-token');
    assert.deepEqual(errors, []);
  });
}


test('verification continue URL recovers only a same-origin action route and an exact tool path', () => {
  const good = origin+'/auth/action?redirect='+encodeURIComponent(target);
  const verify = value => location('?mode=verifyEmail&continueUrl='+encodeURIComponent(value));
  const original=storage();
  helper.createAuthToolReturn(location('?redirect='+encodeURIComponent(target)),original);
  const fresh=storage();
  assert.equal(fresh.getItem(key),null);
  assert.equal(helper.createVerificationToolReturn(verify(good),fresh).destination(),target);
  for (const value of [
    'https://evil.test/auth/action?redirect='+encodeURIComponent(target),
    '//evil.test/auth/action?redirect='+encodeURIComponent(target),
    origin+'/login.html?redirect='+encodeURIComponent(target),
    origin+'/auth/action?redirect='+encodeURIComponent('//evil.test'),
    origin+'/auth/action?redirect='+encodeURIComponent(target+'?secret=1'),
    origin+'/auth/action?redirect='+encodeURIComponent('%2Flinkedin-optimizer.html'),
    origin+'/auth/action?redirect='+encodeURIComponent(target)+'#fragment',
    'http://user:password@localhost:4180/auth/action?redirect='+encodeURIComponent(target),
    'not a URL'
  ]) {
    fresh.setItem(key,JSON.stringify({path:target,createdAt:Date.now()}));
    assert.equal(helper.createVerificationToolReturn(verify(value),fresh).destination(),'/dashboard.html',value);
    assert.equal(fresh.getItem(key),null);
  }
  assert.equal(helper.createVerificationToolReturn(location('?mode=resetPassword&continueUrl='+encodeURIComponent(good)),storage()).destination(),'/dashboard.html');
  assert.equal(helper.createVerificationToolReturn(location('?mode=verifyEmail&redirect=https%3A%2F%2Fevil.test&continueUrl='+encodeURIComponent(good)),storage()).destination(),'/dashboard.html');
});

for (const tool of ['/interview-questions.html','/resume-feedback-pro.html','/linkedin-optimizer.html']) {
  test(`intercepted verification email resumes ${tool} in a fresh tab without session intent`, async t => {
    const original = await fixture(t, {initialPath:'/verify-email.html',query:'?sent=1&redirect='+encodeURIComponent(tool),existing:true,verified:false,captureEmail:true});
    await original.page.locator('#resendVerifyBtn').click();
    await original.page.waitForFunction(()=>window.__capturedVerificationSettings?.length===1);
    const settings=await original.page.evaluate(()=>window.__capturedVerificationSettings[0]);
    const continuation=new URL(settings.url);
    assert.equal(continuation.origin,origin);
    assert.equal(continuation.pathname,'/auth/action');
    assert.equal(continuation.searchParams.get('redirect'),tool);
    assert.deepEqual(original.requests,[]);
    assert.deepEqual(original.errors,[]);
    await original.page.close();

    // A separate context proves no sessionStorage or opener copy is needed.
    const fresh=await fixture(t,{initialPath:'/auth/action',query:'?mode=verifyEmail&oobCode=synthetic-code&continueUrl='+encodeURIComponent(settings.url)});
    await fresh.page.waitForURL(origin+tool);
    assert.equal(await fresh.page.evaluate(key=>sessionStorage.getItem(key),key),null);
    assert.deepEqual(fresh.requests,[]);
    assert.deepEqual(fresh.errors,[]);
  });
}

test('verification handler rejects a hostile continuation in a fresh tab', async t => {
  const fresh=await fixture(t,{initialPath:'/auth/action',query:'?mode=verifyEmail&oobCode=synthetic-code&continueUrl='+encodeURIComponent('https://evil.test/auth/action?redirect=%2Finterview-questions.html')});
  await fresh.page.waitForURL(origin+'/dashboard.html');
  assert.deepEqual(fresh.requests,[]);
  assert.deepEqual(fresh.errors,[]);
});

test('fresh verification keeps a selected paid checkout ahead of the recovered tool intent', async t => {
  const continuation=origin+'/auth/action?redirect='+encodeURIComponent(target);
  const fresh=await fixture(t,{
    initialPath:'/auth/action', query:'?mode=verifyEmail&oobCode=synthetic-code&continueUrl='+encodeURIComponent(continuation),
    storedPlan:'monthly', existing:true, verified:true
  });
  await fresh.page.waitForURL('**/fixture-checkout?plan=monthly');
  const checkout=fresh.requests.filter(r=>r.path==='/api/stripe-checkout');
  assert.equal(checkout.length,1);
  assert.equal(JSON.parse(checkout[0].body).plan,'monthly');
  assert.equal(checkout[0].authorization,'Bearer synthetic-auth-token');
  assert.deepEqual(fresh.errors,[]);
});


for (const mode of ['signup','login']) {
  test(`free-tool ${mode} clears both stale paid selections before unverified auth and stays free through verification`, async t => {
    const f=await fixture(t,{
      query:'?mode='+mode+'&redirect='+encodeURIComponent(target), storedPlan:'monthly',
      verified:false, returningEmail:mode==='login'
    });
    assert.deepEqual(await f.page.evaluate(()=>({session:sessionStorage.getItem('selectedPlan'),local:localStorage.getItem('selectedPlan')})),{session:null,local:null});
    if (mode==='signup') {
      assert.equal(await f.page.locator('#signupForm').isVisible(),true);
      for (const [id,value] of [['firstName','Synthetic'],['lastName','Candidate'],['signupEmail','synthetic@example.test'],['signupPassword','SyntheticPass123']]) await f.page.locator('#'+id).fill(value);
      await f.page.locator('#acceptTerms').check();
      await f.page.locator('#signupContinueBtn').click();
    } else {
      assert.equal(await f.page.locator('#loginForm').isVisible(),true,'no form toggle may clear the fixture plan first');
      await emailLogin(f.page);
    }
    await f.page.waitForURL('**/verify-email.html?*');
    assert.equal(new URL(f.page.url()).searchParams.get('redirect'),target);
    assert.deepEqual(await f.page.evaluate(()=>JSON.parse(sessionStorage.getItem('__fixture_auth_boundary'))),{method:mode,sessionPlan:null,localPlan:null});
    if (mode==='signup') {
      const events=await f.page.evaluate(()=>JSON.parse(sessionStorage.getItem('__fixture_auth_events') || '[]'));
      assert.equal(events.filter(e=>e.name==='sign_up').length,1);
      assert.equal(events.find(e=>e.name==='sign_up').params.plan,'free');
    }
    assert.equal(f.requests.filter(r=>r.path==='/api/stripe-checkout').length,0);
    await f.page.locator('#alreadyVerifiedLink').click();
    await f.page.waitForURL(origin+target);
    assert.equal(f.requests.filter(r=>r.path==='/api/stripe-checkout').length,0);
    assert.deepEqual(f.errors,[]);
  });
}
