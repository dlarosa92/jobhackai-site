// Client side terms recording: survives navigation (keepalive, no forced token
// refresh), stays pending until the server confirms it, and a pending
// acceptance is only ever retried for the account it belongs to.
import test from 'node:test';
import assert from 'node:assert/strict';

function storage() {
  const values = new Map();
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); }
  };
}

const requests = [];
let respond = () => Response.json({ ok: true });
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.fetch = async (url, init) => { requests.push({ url, init }); return respond(); };
const terms = await import('../../../../js/terms-acceptance.js');
const PENDING_KEY = 'jobhackai:terms-acceptance-pending';
const pending = () => JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');

function reset() {
  requests.length = 0;
  respond = () => Response.json({ ok: true });
  localStorage.removeItem(PENDING_KEY);
  sessionStorage.removeItem('firebase_id_token');
}

function user(uid = 'owner', provider = 'password') {
  const calls = [];
  return { uid, providerData: [{ providerId: provider }], calls,
    getIdToken: async (...args) => { calls.push(args); return 'token-' + uid; } };
}

test('a confirmed acceptance is sent with keepalive and the current token, then cleared', async () => {
  reset();
  const owner = user();
  assert.equal(await terms.recordTermsAcceptance(owner), true);
  assert.equal(requests.length, 1);
  const { url, init } = requests[0];
  assert.equal(url, '/api/accept-terms');
  assert.equal(init.method, 'POST');
  assert.equal(init.keepalive, true);
  assert.equal(init.headers.Authorization, 'Bearer token-owner');
  assert.deepEqual(JSON.parse(init.body), { termsVersion: terms.TERMS_VERSION, privacyVersion: terms.PRIVACY_VERSION });
  assert.deepEqual(owner.calls, [[]], 'no forced token refresh before navigation');
  assert.equal(pending(), null);
});

test('an unconfirmed or slow acceptance stays pending for the same account only', async () => {
  for (const failure of [() => Response.json({ ok: false }, { status: 503 }), () => Response.json({ ok: true, message: 'legacy' }, { status: 500 }),
    () => { throw new TypeError('network'); }, () => new Promise(() => {})]) {
    reset(); respond = failure;
    const started = Date.now();
    assert.equal(await terms.recordTermsAcceptance(user('owner'), { timeoutMs: 50 }), false);
    assert.ok(Date.now() - started < 1000, 'navigation waits at most the timeout');
    assert.equal(pending().uid, 'owner');
    requests.length = 0; respond = () => Response.json({ ok: true });
    assert.equal(await terms.retryPendingTermsAcceptance(user('someone-else')), null);
    assert.equal(requests.length, 0, 'another account never confirms this acceptance');
    assert.equal(await terms.retryPendingTermsAcceptance(user('owner')), true);
    assert.equal(requests.length, 1);
    assert.equal(pending(), null);
  }
});

test('nothing pending sends nothing', async () => {
  reset();
  assert.equal(await terms.retryPendingTermsAcceptance(user()), null);
  assert.equal(await terms.retryPendingTermsAcceptance(null), null);
  assert.equal(requests.length, 0);
});

test('an acceptance held for a Google redirect is claimed only by a recent Google sign in', async () => {
  reset();
  terms.holdTermsAcceptance('google.com');
  assert.equal(await terms.retryPendingTermsAcceptance(user('email-user', 'password')), null);
  assert.equal(requests.length, 0);
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer token-google-user');
  assert.equal(pending(), null);

  reset();
  terms.holdTermsAcceptance('google.com');
  localStorage.setItem(PENDING_KEY, JSON.stringify({ ...pending(), at: Date.now() - 31 * 60 * 1000 }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), null);
  assert.equal(pending(), null, 'an expired held acceptance is discarded');
  assert.equal(requests.length, 0);
});

test('releasing a held acceptance never drops one that belongs to an account', async () => {
  reset();
  terms.holdTermsAcceptance('google.com');
  terms.releaseHeldTermsAcceptance();
  assert.equal(pending(), null);
  respond = () => Response.json({ ok: false }, { status: 503 });
  await terms.recordTermsAcceptance(user('owner'), { timeoutMs: 50 });
  terms.releaseHeldTermsAcceptance();
  assert.equal(pending().uid, 'owner');
});

test('a session without an SDK user uses the stored session token', async () => {
  reset();
  sessionStorage.setItem('firebase_id_token', 'stored-token');
  assert.equal(await terms.recordTermsAcceptance({ uid: 'linkedin-user' }), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer stored-token');
  reset();
  assert.equal(await terms.recordTermsAcceptance({ uid: 'no-token' }), false);
  assert.equal(requests.length, 0);
  assert.equal(pending().uid, 'no-token');
});
