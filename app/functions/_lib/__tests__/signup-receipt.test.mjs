import test from 'node:test';
import assert from 'node:assert/strict';
import { recordVerifiedSignup } from '../../../../js/signup-receipt.js';

// Each import with its own query is a fresh module instance: one page load.
let pageLoads = 0;
const loadPage = () => import(`../../../../js/signup-receipt.js?page=${++pageLoads}`);

function browser({ analytics = true, storage = true } = {}) {
  const calls = [], values = new Map();
  global.window = {
    sessionStorage: storage ? {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key)
    } : {
      getItem: () => null,
      setItem: () => { throw new Error('storage unavailable'); },
      removeItem: () => {}
    },
    ...(analytics ? { JHA: {
      gtagSafe: (...args) => calls.push(args),
      trackEventSafe: (...args) => calls.push(args),
      // Sending an event never waits for a flush.
      cookieConsent: { flushAnalyticsBeforeNavigate: async () => calls.push(['flush']) }
    } } : {})
  };
  return { calls, values, signups: () => calls.filter(call => call[0] === 'sign_up') };
}

test('new OAuth accounts are counted once without email or profile data; ordinary logins are excluded', () => {
  const { calls } = browser();
  const user = { uid: 'new-google', email: 'private@example.com', displayName: 'Private Name' };
  assert.equal(recordVerifiedSignup(user, false, 'google'), false);
  assert.equal(recordVerifiedSignup(user, undefined, 'google'), false);
  assert.equal(recordVerifiedSignup(user, 'true', 'google'), false);
  assert.equal(recordVerifiedSignup(user, true, 'password'), false);
  assert.deepEqual(calls, []);
  assert.equal(recordVerifiedSignup(user, true, 'google'), true);
  assert.equal(recordVerifiedSignup(user, true, 'google'), false);
  assert.equal(calls.filter(x => x[0] === 'sign_up').length, 1);
  assert.equal(calls[0][0], 'set');
  assert.equal(JSON.stringify(calls).includes('private@example.com'), false);
  assert.equal(JSON.stringify(calls).includes('Private Name'), false);
  assert.equal(recordVerifiedSignup({ uid: 'new-linkedin' }, true, 'linkedin'), true);
  assert.equal(calls.filter(x => x[0] === 'sign_up').length, 2);
  assert.equal(calls.some(x => x[0] === 'flush'), false);
  delete global.window;
});

test('missing or failing analytics does not break account creation', () => {
  global.window = {};
  assert.equal(recordVerifiedSignup({ uid: 'no-wrapper' }, true, 'google'), false);
  global.window.JHA = { trackEventSafe() { throw new Error('analytics unavailable'); } };
  assert.equal(recordVerifiedSignup({ uid: 'failed-wrapper' }, true, 'google'), false);
  delete global.window;
});

test('the page that confirms a new account only writes a receipt; the next signed in page sends the event once', async () => {
  const { calls, values, signups } = browser();
  const user = { uid: 'held-google', email: 'private@example.com' };
  const loginPage = await loadPage();
  assert.equal(loginPage.holdSignupReceipt(user, false, 'google'), false);
  assert.equal(loginPage.holdSignupReceipt(user, true, 'password'), false);
  assert.equal(values.size, 0, 'a returning login or an unknown method writes nothing');
  assert.equal(loginPage.holdSignupReceipt(user, true, 'google'), true);
  assert.deepEqual(calls, [], 'no event and no request from the page that is about to leave');
  assert.equal(JSON.stringify([...values]).includes('private@example.com'), false);
  // This page's own auth listener runs too: it keeps the receipt.
  assert.equal(loginPage.sendHeldSignup(user), false);
  assert.equal(values.size, 1);
  assert.deepEqual(calls, []);

  const dashboard = await loadPage();
  assert.equal(dashboard.sendHeldSignup(user), true);
  assert.equal(signups().length, 1);
  assert.equal(signups()[0][1].method, 'google');
  assert.equal(values.size, 0);
  assert.equal(dashboard.sendHeldSignup(user), false);
  assert.equal((await loadPage()).sendHeldSignup(user), false);
  assert.equal(signups().length, 1);
  delete global.window;
});

test('a page that stays open for a checkout round trip sends the receipt it wrote itself', async () => {
  const { values, signups } = browser();
  const user = { uid: 'held-paid' };
  const loginPage = await loadPage();
  loginPage.holdSignupReceipt(user, true, 'linkedin');
  assert.equal(loginPage.sendHeldSignup(user, { fromThisPage: true }), true);
  assert.equal(signups().length, 1);
  assert.equal(signups()[0][1].method, 'linkedin');
  assert.equal(values.size, 0);
  assert.equal((await loadPage()).sendHeldSignup(user), false);
  assert.equal(signups().length, 1);
  delete global.window;
});

test('a receipt waits for a page whose analytics wrapper has loaded', async () => {
  const { values } = browser({ analytics: false });
  const user = { uid: 'held-waiting' };
  (await loadPage()).holdSignupReceipt(user, true, 'google');
  assert.equal((await loadPage()).sendHeldSignup(user), false);
  assert.equal(values.size, 1, 'kept for the next page');
  const calls = [];
  global.window.JHA = { trackEventSafe: (...args) => calls.push(args) };
  assert.equal((await loadPage()).sendHeldSignup(user), true);
  assert.equal(calls.length, 1);
  assert.equal(values.size, 0);
  delete global.window;
});

test('a device that cannot store the receipt sends the event from the confirming page', async () => {
  const { signups } = browser({ storage: false });
  const page = await loadPage();
  assert.equal(page.holdSignupReceipt({ uid: 'held-no-storage' }, true, 'google'), true);
  assert.equal(signups().length, 1);
  assert.equal(page.sendHeldSignup({ uid: 'held-no-storage' }), false);
  assert.equal(signups().length, 1);
  delete global.window;
});

test('a receipt is account specific, short lived and used once; a broken one is dropped', async () => {
  const { values, signups } = browser();
  const user = { uid: 'held-rules' };
  for (const value of [
    JSON.stringify({ uid: 'someone-else', method: 'google', at: Date.now() }),
    JSON.stringify({ uid: 'held-rules', method: 'google', at: Date.now() - 16 * 60 * 1000 }),
    JSON.stringify({ uid: 'held-rules', method: 'google', at: Date.now() + 60 * 1000 }),
    JSON.stringify({ uid: 'held-rules', method: 'password', at: Date.now() }),
    JSON.stringify({ uid: 'held-rules', method: 'google' }),
    'not json'
  ]) {
    values.set('jha_signup_receipt', value);
    assert.equal((await loadPage()).sendHeldSignup(user), false, value);
    assert.equal(values.size, 0, value);
  }
  assert.equal((await loadPage()).sendHeldSignup(null), false);
  assert.equal(signups().length, 0);
  delete global.window;
});

test('LinkedIn redirect receipt is account-specific, short-lived, and consumed once', async () => {
  const { values, signups } = browser();
  const user = { uid: 'redirect-user' };
  for (const value of [
    { uid: 'someone-else', isNewUser: true, at: Date.now() },
    { uid: 'redirect-user', isNewUser: true, at: Date.now() - 16 * 60 * 1000 },
    { uid: 'redirect-user', isNewUser: false, at: Date.now() }
  ]) {
    values.set('jha_linkedin_signup_receipt', JSON.stringify(value));
    assert.equal((await loadPage()).sendHeldSignup(user), false);
    assert.equal(values.size, 0);
  }
  values.set('jha_linkedin_signup_receipt', JSON.stringify({ uid: 'redirect-user', isNewUser: true, at: Date.now() }));
  const page = await loadPage();
  assert.equal(page.sendHeldSignup(user), true);
  assert.equal(page.sendHeldSignup(user), false);
  assert.equal(signups().length, 1);
  assert.equal(signups()[0][1].method, 'linkedin');
  delete global.window;
});
