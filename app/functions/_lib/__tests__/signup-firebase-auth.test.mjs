// js/firebase-auth.js signUp returns as soon as Firebase has created the
// account. The display name and the verification email are noted on the device
// for the verify email page, which runs completeSignupFollowUp. The real
// firebase-auth.js runs in a vm context; the Firebase SDK, sibling modules and
// browser globals are stubbed. Timers never fire, and the display name update
// and the email send answer only when a test lets them.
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
function storage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); }, key: index => [...values.keys()][index] ?? null, get length() { return values.size; } };
}

// `keepsNote`: whether the device can keep the follow up note.
// `answer`: false leaves the display name update and the email unanswered.
// Timers only fire when a test calls fireTimers(): that is a timeout running out.
function page({ keepsNote = true, answer = true, emailFails = false, nameFails = false, createFails = false } = {}) {
  const calls = [], notes = [], marks = [];
  let timers = [];
  const localStorage = storage(), sessionStorage = storage();
  const user = { uid: 'new-account', email: 'new@example.test', emailVerified: false, displayName: null,
    providerData: [{ providerId: 'password' }], getIdToken: async () => 'token', reload: async () => {} };
  const reply = fails => (answer ? (fails ? Promise.reject(Object.assign(new Error('rejected'), { code: 'auth/network-request-failed' })) : Promise.resolve()) : new Promise(() => {}));
  const window = {
    location: { href: 'https://app.jobhackai.io/login.html', search: '', hostname: 'app.jobhackai.io', origin: 'https://app.jobhackai.io', protocol: 'https:' },
    PlanCache: { getPlan: async () => ({ plan: 'free' }), invalidate() {} }
  };
  const ctx = {
    window, localStorage, sessionStorage, URL, URLSearchParams, atob, JSON, Promise, Date,
    console: { log() {}, warn() {}, error() {} },
    navigator: { userAgent: 'fixture' },
    document: { cookie: '', dispatchEvent() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    BroadcastChannel: class { postMessage() {} close() {} },
    fetch: () => new Promise(() => {}),
    setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    // Firebase SDK
    initializeApp: () => ({}), getAuth: () => ({ currentUser: null }),
    onAuthStateChanged() {}, setPersistence: async () => {}, browserSessionPersistence: {}, inMemoryPersistence: {},
    getRedirectResult: async () => null, getAdditionalUserInfo: () => null,
    GoogleAuthProvider: class { setCustomParameters() {} },
    OAuthProvider: class { constructor(id) { this.id = id; } credential(value) { return { providerId: this.id, ...value }; } },
    signInWithCredential: async () => ({ user }), signOut: async () => {},
    signInWithEmailAndPassword() {}, signInWithPopup() {}, signInWithRedirect() {},
    createUserWithEmailAndPassword: async (_auth, email) => {
      calls.push(['create', email]);
      if (createFails) throw Object.assign(new Error('in use'), { code: 'auth/email-already-in-use' });
      return { user };
    },
    updateProfile: (_user, profile) => { calls.push(['name', profile.displayName]); return reply(nameFails); },
    sendEmailVerification: (_user, settings) => { calls.push(['email', typeof settings?.url]); return reply(emailFails); },
    sendPasswordResetEmail() {}, applyActionCode() {}, checkActionCode() {}, verifyPasswordResetCode() {}, confirmPasswordReset() {},
    // Sibling modules
    firebaseConfig: {}, createAuthToolReturn: () => ({ carryTo: url => url, destination: () => '/dashboard.html' }),
    storeTokens() {}, clearTokens() {}, tokenManagerIsAuthenticated: () => false, getIdTokenSync: () => null,
    apiFetchJSON: async () => ({ plan: 'free' }), retryPendingTermsAcceptance() {},
    holdSignupReceipt: () => false, sendHeldSignup: () => false,
    markSignInConfirmed: path => marks.push(path),
    holdSignupFollowUp: (heldUser, note) => { calls.push(['note', heldUser.uid, note.displayName]); if (keepsNote) notes.push(note); return keepsNote; }
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(authSource + '\nthis.authManager = authManager;', ctx);
  return { calls, notes, marks, user, localStorage, sessionStorage, authManager: ctx.authManager,
    fireTimers: () => { const due = timers; timers = []; due.forEach(callback => callback()); } };
}

test('signUp returns once the account exists: the name and the email are only noted, and nothing is awaited', async () => {
  const p = page({ answer: false }); // Neither would ever answer.
  const result = await p.authManager.signUp('new@example.test', 'Test-only-password-1', 'New', 'Person');
  assert.equal(result.success, true);
  assert.equal(result.user.uid, 'new-account');
  assert.equal(result.verificationEmailSent, null, 'not sent yet, and not reported as sent');
  assert.deepEqual(p.calls, [['create', 'new@example.test'], ['note', 'new-account', 'New Person']]);
  assert.deepEqual(p.marks, ['email-signup']);
});

test('a device that cannot keep the note gets the name and the email from signUp itself, in that order', async () => {
  const p = page({ keepsNote: false });
  const result = await p.authManager.signUp('new@example.test', 'Test-only-password-1', 'New', 'Person');
  assert.equal(result.verificationEmailSent, true);
  assert.deepEqual(p.calls.map(call => call[0]), ['create', 'note', 'name', 'email']);

  const failing = page({ keepsNote: false, emailFails: true });
  assert.equal((await failing.authManager.signUp('new@example.test', 'Test-only-password-1', '', '')).verificationEmailSent, false);
  assert.deepEqual(failing.calls.map(call => call[0]), ['create', 'note', 'email'], 'no name to set');
});

test('the verify page completes the follow up: name first, then one email with the action link settings', async () => {
  const p = page();
  assert.equal(await p.authManager.completeSignupFollowUp(p.user, { displayName: 'New Person' }), true);
  assert.deepEqual(p.calls, [['name', 'New Person'], ['email', 'string']]);
});

test('a failed name update still sends the email; a failed email reports false; a verified account gets none', async () => {
  const named = page({ nameFails: true });
  assert.equal(await named.authManager.completeSignupFollowUp(named.user, { displayName: 'New Person' }), true);
  assert.deepEqual(named.calls.map(call => call[0]), ['name', 'email']);

  const failed = page({ emailFails: true });
  assert.equal(await failed.authManager.completeSignupFollowUp(failed.user, { displayName: '' }), false);
  assert.deepEqual(failed.calls.map(call => call[0]), ['email']);

  const verified = page();
  verified.user.emailVerified = true;
  assert.equal(await verified.authManager.completeSignupFollowUp(verified.user, { displayName: 'New Person' }), true);
  assert.deepEqual(verified.calls.map(call => call[0]), ['name']);

  const bare = page();
  assert.equal(await bare.authManager.completeSignupFollowUp(bare.user), true);
  assert.deepEqual(bare.calls.map(call => call[0]), ['email']);
});

test('a failed account creation notes nothing and sends nothing', async () => {
  const p = page({ createFails: true });
  const result = await p.authManager.signUp('new@example.test', 'Test-only-password-1', 'New', 'Person');
  assert.equal(result.success, false);
  assert.equal(typeof result.error, 'string');
  assert.deepEqual(p.calls, [['create', 'new@example.test']]);
  assert.deepEqual(p.marks, []);
  await settle();
  assert.deepEqual(p.calls, [['create', 'new@example.test']]);
});

test('the email waits for the name, and a send with no answer in time is reported as unknown, not as failed', async () => {
  const p = page({ answer: false });
  let outcome = 'pending';
  p.authManager.completeSignupFollowUp(p.user, { displayName: 'New Person' }).then(value => { outcome = value; });
  await settle();
  assert.deepEqual(p.calls, [['name', 'New Person']], 'the email greets the user by name, so it is not sent yet');
  p.fireTimers(); // The name update gives up.
  await settle();
  assert.deepEqual(p.calls.map(call => call[0]), ['name', 'email']);
  assert.equal(outcome, 'pending');
  p.fireTimers(); // The send has not answered in time; it may still arrive.
  await settle();
  assert.equal(outcome, 'unknown');

  // signUp on a device without storage passes neither "sent" nor "not sent" on.
  const direct = page({ keepsNote: false, answer: false });
  let result = null;
  direct.authManager.signUp('new@example.test', 'Test-only-password-1', '', '').then(value => { result = value; });
  await settle();
  direct.fireTimers();
  await settle();
  assert.equal(result.success, true);
  assert.equal(result.verificationEmailSent, null);
});

test('a name only run sets the name again and sends no email; a name that was set is kept for the tab only', async () => {
  const p = page();
  assert.equal(await p.authManager.completeSignupFollowUp(p.user, { displayName: 'New Person', nameOnly: true }), false);
  assert.deepEqual(p.calls, [['name', 'New Person']]);
  assert.equal(JSON.stringify([...p.sessionStorage.values]).includes('New Person'), true);
  assert.equal(JSON.stringify([...p.localStorage.values]).includes('New Person'), false);

  const failed = page({ nameFails: true });
  await failed.authManager.completeSignupFollowUp(failed.user, { displayName: 'New Person', nameOnly: true });
  assert.equal(JSON.stringify([...failed.sessionStorage.values]).includes('New Person'), false, 'a name the account does not have is not kept');
});
