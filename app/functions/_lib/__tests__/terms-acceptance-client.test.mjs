// Client side Terms recording: the acceptance is written to the device before
// any request, one keepalive request is started that nobody waits for, held
// and bound acceptances live in separate slots, a bound acceptance is only
// ever sent for its own account, and acceptances expire from the device.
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

const HELD_KEY = 'jobhackai:terms-acceptance-held';
const BOUND_KEY = 'jobhackai:terms-acceptance-bound';
const LEGACY_KEY = 'jobhackai:terms-acceptance-pending';
const DAY = 24 * 60 * 60 * 1000;

const requests = [];
let respond = () => Response.json({ ok: true });
let timersScheduled = 0;
globalThis.window = globalThis;
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.fetch = async (url, init) => {
  requests.push({ url, init, stored: { held: localStorage.getItem(HELD_KEY), bound: localStorage.getItem(BOUND_KEY) } });
  return respond();
};
// No timer may be involved: navigation must never wait on a timeout.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => { timersScheduled += 1; return realSetTimeout(...args); };

// Each call is a new page load: a fresh module instance and request registry.
let pageLoads = 0;
async function loadPage() {
  delete globalThis.__jobhackaiTermsRequests;
  pageLoads += 1;
  return import(`../../../../js/terms-acceptance.js?page=${pageLoads}`);
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const held = () => JSON.parse(localStorage.getItem(HELD_KEY) || 'null');
const bound = () => JSON.parse(localStorage.getItem(BOUND_KEY) || 'null');

function reset() {
  requests.length = 0;
  timersScheduled = 0;
  respond = () => Response.json({ ok: true });
  for (const key of [HELD_KEY, BOUND_KEY, LEGACY_KEY]) localStorage.removeItem(key);
  sessionStorage.removeItem('firebase_id_token');
}

function user(uid = 'owner', provider = 'password', { createdAt = Date.now() } = {}) {
  const calls = [];
  return { uid, providerData: [{ providerId: provider }], calls,
    metadata: { creationTime: new Date(createdAt).toUTCString() },
    getIdToken: async (...args) => { calls.push(args); return 'token-' + uid; } };
}

function sessionToken(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [encode({ alg: 'RS256' }), encode({ exp: Math.floor(Date.now() / 1000) + 600, ...claims }), 'signature'].join('.');
}

test('the acceptance is on the device before its request starts, and nobody waits for the request', async () => {
  reset();
  const terms = await loadPage();
  respond = () => new Promise(() => {}); // The server never answers.
  terms.holdTermsAcceptance('password');
  assert.equal(held().provider, 'password', 'held before the account exists');
  assert.equal(requests.length, 0);
  const owner = user('owner');
  const result = terms.recordTermsAcceptance(owner);
  assert.ok(result instanceof Promise, 'the caller gets a promise it does not need to await');
  assert.ok(bound().owner, 'bound to the account synchronously');
  assert.equal(held(), null, 'the held acceptance moved to the account');
  await settle();
  assert.equal(requests.length, 1);
  const { url, init, stored } = requests[0];
  assert.ok(JSON.parse(stored.bound).owner, 'stored before the request started');
  assert.equal(url, '/api/accept-terms');
  assert.equal(init.method, 'POST');
  assert.equal(init.keepalive, true);
  assert.equal(init.headers.Authorization, 'Bearer token-owner');
  assert.deepEqual(JSON.parse(init.body), { termsVersion: terms.TERMS_VERSION, privacyVersion: terms.PRIVACY_VERSION });
  assert.deepEqual(owner.calls, [[]], 'the cached token, no forced refresh');
  assert.equal(timersScheduled, 0, 'no timeout races the request');
  assert.ok(bound().owner, 'unanswered: it stays for the next page load');
});

test('confirmed acceptances are cleared; unconfirmed ones wait for the next page load, one request per page', async () => {
  for (const failure of [() => Response.json({ ok: false }, { status: 503 }), () => Response.json({ ok: true, message: 'legacy' }, { status: 500 }),
    () => { throw new TypeError('network'); }]) {
    reset();
    let terms = await loadPage();
    respond = failure;
    assert.equal(await terms.recordTermsAcceptance(user('owner')), false);
    assert.ok(bound().owner);
    respond = () => Response.json({ ok: true });
    assert.equal(await terms.retryPendingTermsAcceptance(user('owner')), false, 'the same page load reuses its request');
    assert.equal(await terms.recordTermsAcceptance(user('owner')), false);
    assert.equal(requests.length, 1, 'at most one request per account per page load');
    terms = await loadPage();
    assert.equal(await terms.retryPendingTermsAcceptance(user('owner')), true);
    assert.equal(requests.length, 2);
    assert.equal(bound(), null);
    terms = await loadPage();
    assert.equal(terms.retryPendingTermsAcceptance(user('owner')), null, 'nothing pending sends nothing');
    assert.equal(terms.retryPendingTermsAcceptance(null), null);
    assert.equal(requests.length, 2);
  }
});

test('held and bound acceptances use separate slots: holding or releasing never drops an account\'s acceptance', async () => {
  reset();
  let terms = await loadPage();
  respond = () => Response.json({ ok: false }, { status: 503 });
  await terms.recordTermsAcceptance(user('account-a'));
  assert.ok(bound()['account-a']);
  terms.holdTermsAcceptance('google.com'); // Someone starts another sign in on this device.
  assert.ok(bound()['account-a'], 'holding keeps the bound acceptance');
  assert.equal(held().provider, 'google.com');
  terms.releaseHeldTermsAcceptance(); // That sign in did not happen.
  assert.equal(held(), null);
  assert.ok(bound()['account-a'], 'releasing keeps the bound acceptance');

  // A second account's acceptance is kept next to the first one.
  terms = await loadPage();
  await terms.recordTermsAcceptance(user('account-b'));
  assert.deepEqual(Object.keys(bound()).sort(), ['account-a', 'account-b']);
});

test('a held acceptance binds to the account that signs up, never to an older or other provider account', async () => {
  reset();
  let terms = await loadPage();
  terms.holdTermsAcceptance('password');
  const old = user('older-account', 'password', { createdAt: Date.now() - DAY });
  assert.equal(terms.retryPendingTermsAcceptance(old), null, 'a password login to an older account never claims a signup');
  assert.equal(terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), null, 'another provider never claims it');
  assert.equal(requests.length, 0);
  assert.equal(held().provider, 'password');
  assert.equal(await terms.retryPendingTermsAcceptance(user('new-account', 'password')), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer token-new-account');
  assert.equal(held(), null);

  reset();
  terms = await loadPage();
  terms.holdTermsAcceptance('google.com');
  assert.equal(await terms.retryPendingTermsAcceptance(user('returning-google', 'google.com', { createdAt: Date.now() - DAY })), true,
    'continuing past the Google notice accepts for a new or existing account');
});

test('a bound acceptance is never sent for another account, nor with another account\'s token', async () => {
  reset();
  let terms = await loadPage();
  respond = () => Response.json({ ok: false }, { status: 503 });
  await terms.recordTermsAcceptance(user('account-a'));
  requests.length = 0;
  respond = () => Response.json({ ok: true });
  terms = await loadPage();
  assert.equal(terms.retryPendingTermsAcceptance(user('account-b')), null);
  // A plain session object for A with a stored token that belongs to B.
  sessionStorage.setItem('firebase_id_token', sessionToken({ user_id: 'account-b', firebase: { sign_in_provider: 'oidc.linkedin.com' } }));
  assert.equal(await terms.retryPendingTermsAcceptance({ uid: 'account-a' }), false);
  assert.equal(requests.length, 0, 'no request with a token for another account');
  assert.ok(bound()['account-a']);
  terms = await loadPage();
  assert.equal(await terms.retryPendingTermsAcceptance(user('account-a')), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer token-account-a');
});

test('acceptances expire from the device: bound after 7 days, held after 30 minutes', async () => {
  reset();
  let terms = await loadPage();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ stale: { at: Date.now() - 7 * DAY - 60000 }, recent: { at: Date.now() - 7 * DAY + 60000 } }));
  assert.equal(terms.retryPendingTermsAcceptance(user('stale')), null);
  assert.deepEqual(Object.keys(bound()), ['recent'], 'the expired one is removed');
  assert.equal(await terms.retryPendingTermsAcceptance(user('recent')), true);

  reset();
  terms = await loadPage();
  localStorage.setItem(HELD_KEY, JSON.stringify({ provider: 'google.com', at: Date.now() - 31 * 60 * 1000 }));
  assert.equal(terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), null);
  assert.equal(held(), null, 'an expired held acceptance is discarded');
  localStorage.setItem(BOUND_KEY, JSON.stringify({ future: { at: Date.now() + DAY } }));
  assert.equal(terms.retryPendingTermsAcceptance(user('future')), null, 'a time from the future is not trusted');
  assert.equal(requests.length, 0);
});

test('an acceptance in the old single slot moves to the new slots', async () => {
  reset();
  let terms = await loadPage();
  localStorage.setItem(LEGACY_KEY, JSON.stringify({ uid: 'legacy-owner', at: Date.now() - 1000 }));
  assert.equal(terms.retryPendingTermsAcceptance(user('someone-else')), null);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
  assert.ok(bound()['legacy-owner']);
  assert.equal(await terms.retryPendingTermsAcceptance(user('legacy-owner')), true);

  reset();
  terms = await loadPage();
  localStorage.setItem(LEGACY_KEY, JSON.stringify({ uid: null, provider: 'google.com', at: Date.now() - 1000 }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), true);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
});

test('a LinkedIn session without an SDK user is identified and authenticated by its own stored token', async () => {
  reset();
  const terms = await loadPage();
  terms.holdTermsAcceptance('oidc.linkedin.com');
  const token = sessionToken({ user_id: 'linkedin-user', firebase: { sign_in_provider: 'oidc.linkedin.com' } });
  sessionStorage.setItem('firebase_id_token', token);
  assert.equal(await terms.retryPendingTermsAcceptance({ uid: 'linkedin-user', email: 'member@example.test' }), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer ' + token);
  assert.equal(held(), null);
  assert.equal(bound(), null);

  reset();
  const next = await loadPage();
  assert.equal(await next.recordTermsAcceptance({ uid: 'no-token' }), false);
  assert.equal(requests.length, 0);
  assert.ok(bound()['no-token'], 'kept for a page that has a token');
});
