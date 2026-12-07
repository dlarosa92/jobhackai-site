// Client side Terms recording: the acceptance is written to the device before
// any request, one keepalive request is started that nobody waits for, held
// and bound acceptances live in separate slots, a held acceptance stays in the
// tab whose flow wrote it and binds only to the sign in that flow started, a
// bound acceptance is only ever sent for its own account, and acceptances
// expire from the device.
import test from 'node:test';
import assert from 'node:assert/strict';

function storage() {
  const values = new Map();
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
    key: index => [...values.keys()][index] ?? null,
    get length() { return values.size; }
  };
}

const HELD_KEY = 'jobhackai:terms-acceptance-held';
const BOUND_KEY = 'jobhackai:terms-acceptance-bound';
const LEGACY_KEY = 'jobhackai:terms-acceptance-pending';
const DAY = 24 * 60 * 60 * 1000;

// The module logs each confirmed acceptance. Under node --test this file's
// standard output also carries the runner's own result stream, and on Node 20
// text written between results can break its parsing (about one run in ten
// failed with "Unable to deserialize cloned data"). Nothing here reads the log.
console.log = () => {};

const requests = [];
let respond = () => Response.json({ ok: true });
let timersScheduled = 0;
globalThis.window = globalThis;
// localStorage is shared by every tab; sessionStorage belongs to one tab, like
// the Firebase session (browserSessionPersistence).
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
const switchTab = tab => { globalThis.sessionStorage = tab; };
globalThis.fetch = async (url, init) => {
  requests.push({ url, init, stored: { held: sessionStorage.getItem(HELD_KEY), bound: localStorage.getItem(BOUND_KEY) } });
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
const held = () => JSON.parse(sessionStorage.getItem(HELD_KEY) || 'null');
const bound = () => JSON.parse(localStorage.getItem(BOUND_KEY) || 'null');

function reset() {
  requests.length = 0;
  timersScheduled = 0;
  respond = () => Response.json({ ok: true });
  switchTab(storage());
  for (const key of [BOUND_KEY, LEGACY_KEY]) localStorage.removeItem(key);
}

// A Firebase SDK user. Its ID token says how and when this session signed in
// (auth_time, firebase.sign_in_provider); by default with its own provider, now.
function user(uid = 'owner', provider = 'password', { createdAt = Date.now(), signedInAt = Date.now(), signInProvider = provider, linked = [] } = {}) {
  const calls = [];
  return { uid, providerData: [provider, ...linked].map(providerId => ({ providerId })), calls,
    metadata: { creationTime: new Date(createdAt).toUTCString(), lastSignInTime: new Date(signedInAt).toUTCString() },
    getIdToken: async (...args) => { calls.push(args); return 'token-' + uid; },
    getIdTokenResult: async () => ({ claims: { user_id: uid, auth_time: Math.floor(signedInAt / 1000), firebase: { sign_in_provider: signInProvider } } }) };
}

// The session record the Firebase SDK keeps in this tab (browserSessionPersistence).
function sdkSession(uid, provider, signedInAt) {
  sessionStorage.setItem('firebase:authUser:fixture-key:[DEFAULT]', JSON.stringify({ uid,
    stsTokenManager: { accessToken: sessionToken({ user_id: uid, auth_time: Math.floor(signedInAt / 1000), firebase: { sign_in_provider: provider } }) } }));
}

function sessionToken(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [encode({ alg: 'RS256' }), encode({ exp: Math.floor(Date.now() / 1000) + 600, ...claims }), 'signature'].join('.');
}

test('the acceptance is on the device before its request starts, and nobody waits for the request', async () => {
  reset();
  const terms = await loadPage();
  respond = () => new Promise(() => {}); // The server never answers.
  const flow = terms.holdTermsAcceptance('password');
  assert.equal(held().provider, 'password', 'held before the account exists');
  assert.equal(held().nonce, flow);
  assert.equal(requests.length, 0);
  const owner = user('owner');
  const result = terms.recordTermsAcceptance(owner, flow);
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
  const flow = terms.holdTermsAcceptance('google.com'); // Someone starts another sign in on this device.
  assert.ok(bound()['account-a'], 'holding keeps the bound acceptance');
  assert.equal(held().provider, 'google.com');
  terms.releaseHeldTermsAcceptance(flow); // That sign in did not happen.
  assert.equal(held(), null);
  assert.ok(bound()['account-a'], 'releasing keeps the bound acceptance');

  // A second account's acceptance is kept next to the first one.
  terms = await loadPage();
  await terms.recordTermsAcceptance(user('account-b'));
  assert.deepEqual(Object.keys(bound()).sort(), ['account-a', 'account-b']);
});

test('a held acceptance binds only to the sign in its flow started: same method, at or after the hold', async () => {
  reset();
  let terms = await loadPage();
  terms.holdTermsAcceptance('password');
  const old = user('older-account', 'password', { createdAt: Date.now() - DAY });
  assert.equal(await terms.retryPendingTermsAcceptance(old), null, 'a password login to an older account never claims a signup');
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), null, 'another method never claims it');
  assert.equal(requests.length, 0);
  assert.equal(held().provider, 'password');
  assert.equal(await terms.retryPendingTermsAcceptance(user('new-account', 'password')), true);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer token-new-account');
  assert.equal(held(), null);

  // Continuing past the Google notice accepts for a new or an existing account,
  // when that account signs in after the hold.
  reset();
  terms = await loadPage();
  terms.holdTermsAcceptance('google.com');
  assert.equal(await terms.retryPendingTermsAcceptance(user('returning-google', 'google.com', { createdAt: Date.now() - DAY })), true);
  assert.equal(held(), null);
  assert.ok(requests[0].stored.bound.includes('returning-google'));

  // An account with an unconfirmed acceptance that completes a new held sign
  // in uses up the hold: it can never bind to a later sign in in this tab.
  reset();
  terms = await loadPage();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now() - DAY } }));
  terms.holdTermsAcceptance('google.com');
  assert.equal(await terms.retryPendingTermsAcceptance(user('owner', 'google.com')), true);
  assert.equal(held(), null);
  assert.equal(requests.length, 1);
});

test('a held acceptance never binds to a session that signed in before the hold', async () => {
  reset();
  const terms = await loadPage();
  terms.holdTermsAcceptance('google.com');
  // Signed in, last seen and created a day before the hold.
  const earlier = user('account-b', 'google.com', { createdAt: Date.now() - DAY, signedInAt: Date.now() - DAY });
  assert.equal(await terms.retryPendingTermsAcceptance(earlier), null);
  assert.equal(held().provider, 'google.com', 'the hold stays for its own sign in');
  assert.equal(bound(), null);
  await settle();
  assert.equal(requests.length, 0);
});

test('a held acceptance never binds to a sign in with another method, nor without readable claims', async () => {
  reset();
  const terms = await loadPage();
  terms.holdTermsAcceptance('google.com');
  // Email and password sign in now, to an account that has Google linked.
  const linked = user('account-b', 'password', { linked: ['google.com'] });
  assert.equal(await terms.retryPendingTermsAcceptance(linked), null);
  // A session whose ID token claims cannot be read binds nothing.
  assert.equal(await terms.retryPendingTermsAcceptance({ uid: 'plain-session', providerData: [{ providerId: 'google.com' }] }), null);
  const failing = user('failing', 'google.com');
  failing.getIdTokenResult = async () => { throw new Error('offline'); };
  assert.equal(await terms.retryPendingTermsAcceptance(failing), null);
  assert.equal(held().provider, 'google.com');
  assert.equal(bound(), null);
  await settle();
  assert.equal(requests.length, 0);
});

test('a hold stays in the tab that wrote it: other tabs neither see, replace nor release it', async () => {
  reset();
  const tab1 = globalThis.sessionStorage, tab2 = storage();
  switchTab(tab2);
  let terms = await loadPage();
  const tab2Flow = terms.holdTermsAcceptance('google.com'); // Tab 2 starts a Google redirect.

  switchTab(tab1);
  terms = await loadPage(); // Tab 1: another Google account, signed in after that, opens a page.
  assert.equal(await terms.retryPendingTermsAcceptance(user('account-b', 'google.com')), null);
  await settle();
  assert.equal(requests.length, 0, 'tab 2\'s acceptance is invisible to tab 1');
  const tab1Flow = terms.holdTermsAcceptance('oidc.linkedin.com');
  terms.releaseHeldTermsAcceptance(tab2Flow);
  assert.equal(held().nonce, tab1Flow);

  switchTab(tab2);
  terms = await loadPage(); // Tab 2's redirect completes.
  assert.equal(held().nonce, tab2Flow, 'neither replaced nor released by tab 1');
  assert.equal(await terms.retryPendingTermsAcceptance(user('account-a', 'google.com')), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer token-account-a');
  switchTab(tab1);
  assert.equal(held().provider, 'oidc.linkedin.com');
});

test('a flow releases only its own hold; an email login clears any hold in its tab', async () => {
  reset();
  const terms = await loadPage();
  const google = terms.holdTermsAcceptance('google.com');
  const linkedin = terms.holdTermsAcceptance('oidc.linkedin.com'); // A later flow in the same tab.
  terms.releaseHeldTermsAcceptance(google); // The earlier flow ends late.
  assert.equal(held().nonce, linkedin);
  terms.releaseHeldTermsAcceptance();
  assert.equal(held().nonce, linkedin, 'a release without its flow releases nothing');
  terms.recordTermsAcceptance(user('someone', 'google.com'), google);
  assert.equal(held().nonce, linkedin, 'another flow\'s record leaves this hold alone');
  terms.clearHeldTermsAcceptance(); // An email login starts.
  assert.equal(held(), null);
});

test('recording a new acceptance restarts its 7 days on the device', async () => {
  reset();
  const terms = await loadPage();
  respond = () => Response.json({ ok: false }, { status: 503 });
  const old = Date.now() - 7 * DAY + 60000;
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: old } }));
  const before = Date.now();
  assert.equal(await terms.recordTermsAcceptance(user('owner')), false);
  assert.ok(bound().owner.at >= before, 'not the older entry\'s expiry');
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
  sessionStorage.setItem(HELD_KEY, JSON.stringify({ provider: 'google.com', at: Date.now() - 31 * 60 * 1000, nonce: 'flow' }));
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

  // One without an account becomes a hold in the tab that migrates it, under
  // the same sign in checks.
  reset();
  terms = await loadPage();
  localStorage.setItem(LEGACY_KEY, JSON.stringify({ uid: null, provider: 'google.com', at: Date.now() - 1000 }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('earlier', 'google.com', { signedInAt: Date.now() - DAY })), null);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
  assert.equal(held().provider, 'google.com');
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), true);
  assert.equal(held(), null);
});

test('a LinkedIn session without an SDK user is identified and authenticated by its own stored token', async () => {
  reset();
  const terms = await loadPage();
  terms.holdTermsAcceptance('oidc.linkedin.com');
  const token = sessionToken({ user_id: 'linkedin-user', auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: 'oidc.linkedin.com' } });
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

// A device clock that runs ahead of Firebase's makes the hold look newer than
// the sign in that follows it. The hold only lives 30 minutes, so a sign in up
// to that long "before" it still belongs to its flow.
test('a held acceptance binds although the device clock runs ahead of the sign in time', async () => {
  const real = Date.now;
  try {
    for (const [provider, aheadMs] of [['google.com', 6 * 60 * 1000], ['oidc.linkedin.com', 25 * 60 * 1000], ['password', 6 * 60 * 1000]]) {
      reset();
      Date.now = () => real() + aheadMs;
      const terms = await loadPage();
      terms.holdTermsAcceptance(provider);
      // Firebase's clock: the account signed in (and, for signup, was created) one minute after the click.
      const signedIn = user('ahead-' + provider, provider, { signedInAt: real() + 60000, createdAt: real() + 60000 });
      assert.equal(await terms.retryPendingTermsAcceptance(signedIn), true, provider);
      assert.equal(held(), null);
    }
    // Beyond the life of a hold nothing binds, as before.
    reset();
    Date.now = real;
    const terms = await loadPage();
    terms.holdTermsAcceptance('google.com');
    const longBefore = user('long-before', 'google.com', { createdAt: real() - DAY, signedInAt: real() - 31 * 60 * 1000 });
    assert.equal(await terms.retryPendingTermsAcceptance(longBefore), null);
    assert.equal(held().provider, 'google.com');
  } finally {
    Date.now = real;
  }
});

test('a device clock that steps back a little keeps the acceptances on the device', async () => {
  const real = Date.now;
  try {
    reset();
    let terms = await loadPage();
    respond = () => Response.json({ ok: false }, { status: 503 });
    assert.equal(await terms.recordTermsAcceptance(user('owner')), false);
    terms.holdTermsAcceptance('google.com');
    // The clock is corrected backwards by a minute (time sync) before the next page.
    Date.now = () => real() - 60000;
    respond = () => Response.json({ ok: true });
    terms = await loadPage();
    assert.equal(held()?.provider, 'google.com');
    assert.equal(await terms.retryPendingTermsAcceptance(user('owner', 'password', { signedInAt: real() - DAY, createdAt: real() - DAY })), true, 'the bound acceptance is still sent');
    assert.equal(held()?.provider, 'google.com', 'and the hold is still there for its own sign in');
    // More than the tolerance is still not trusted.
    reset();
    Date.now = real;
    terms = await loadPage();
    localStorage.setItem(BOUND_KEY, JSON.stringify({ ahead: { at: real() + 6 * 60 * 1000 } }));
    assert.equal(terms.retryPendingTermsAcceptance(user('ahead')), null);
    assert.equal(bound(), null);
  } finally {
    Date.now = real;
  }
});

test('an acceptance is sent with the versions that were accepted, not the versions of the page that sends it', async () => {
  reset();
  let terms = await loadPage();
  respond = () => Response.json({ ok: false }, { status: 503 });
  const flow = terms.holdTermsAcceptance('password');
  assert.deepEqual([held().termsVersion, held().privacyVersion], [terms.TERMS_VERSION, terms.PRIVACY_VERSION], 'the hold carries the versions shown');
  await terms.recordTermsAcceptance(user('owner'), flow);
  assert.deepEqual([bound().owner.termsVersion, bound().owner.privacyVersion], [terms.TERMS_VERSION, terms.PRIVACY_VERSION]);

  // Accepted under earlier versions, sent by a later page: the earlier versions go out.
  reset();
  terms = await loadPage();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now() - DAY, termsVersion: '0.9', privacyVersion: '2024-01-01' } }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('owner')), true);
  assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: '0.9', privacyVersion: '2024-01-01' });

  // A hold made under earlier versions keeps them when it binds.
  reset();
  terms = await loadPage();
  sessionStorage.setItem(HELD_KEY, JSON.stringify({ provider: 'google.com', at: Date.now() - 1000, nonce: 'flow', termsVersion: '0.9', privacyVersion: '2024-01-01' }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('google-user', 'google.com')), true);
  assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: '0.9', privacyVersion: '2024-01-01' });

  // An entry written before versions were stored is stamped with the versions
  // current when it is first read, and malformed versions are not sent.
  reset();
  terms = await loadPage();
  respond = () => Response.json({ ok: false }, { status: 503 });
  localStorage.setItem(BOUND_KEY, JSON.stringify({ early: { at: Date.now() - 1000 }, odd: { at: Date.now() - 1000, termsVersion: 7, privacyVersion: '' } }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('early')), false);
  assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: terms.TERMS_VERSION, privacyVersion: terms.PRIVACY_VERSION });
  assert.deepEqual([bound().early.termsVersion, bound().early.privacyVersion], [terms.TERMS_VERSION, terms.PRIVACY_VERSION]);
  assert.deepEqual([bound().odd.termsVersion, bound().odd.privacyVersion], [terms.TERMS_VERSION, terms.PRIVACY_VERSION]);
});

test('a stored session token that does not match the hold does not stop the SDK claims from binding it', async () => {
  reset();
  const terms = await loadPage();
  terms.holdTermsAcceptance('google.com');
  // The stored token is from an earlier sign in of the same account.
  sessionStorage.setItem('firebase_id_token', sessionToken({ user_id: 'returning', auth_time: Math.floor((Date.now() - DAY) / 1000), firebase: { sign_in_provider: 'google.com' } }));
  assert.equal(await terms.retryPendingTermsAcceptance(user('returning', 'google.com', { createdAt: Date.now() - DAY })), true);
  assert.equal(held(), null);
  // Without SDK claims the stale token still binds nothing.
  reset();
  const again = await loadPage();
  again.holdTermsAcceptance('google.com');
  sessionStorage.setItem('firebase_id_token', sessionToken({ user_id: 'returning', auth_time: Math.floor((Date.now() - DAY) / 1000), firebase: { sign_in_provider: 'google.com' } }));
  assert.equal(await again.retryPendingTermsAcceptance({ uid: 'returning' }), null);
  assert.equal(held().provider, 'google.com');
});

// The tab can already hold a session when a flow starts (the login page had
// not sent it on yet). If that flow is abandoned or fails, the next page load
// restores the same session: it did not go through the flow, so it must not
// take the acceptance. Both sign in times are Firebase's, so no device clock
// is involved.
test('a held acceptance never binds to a session the tab already had, unless that account signed in again', async () => {
  const MIN = 60 * 1000;
  reset();
  let terms = await loadPage();
  sdkSession('already-here', 'google.com', Date.now() - 20 * MIN);
  terms.holdTermsAcceptance('google.com');
  const restored = user('already-here', 'google.com', { createdAt: Date.now() - DAY, signedInAt: Date.now() - 20 * MIN });
  terms = await loadPage();
  assert.equal(await terms.retryPendingTermsAcceptance(restored), null);
  assert.equal(requests.length, 0);
  assert.equal(bound(), null);
  assert.equal(held().provider, 'google.com', 'the hold waits for its own sign in');
  // The flow completes for that same account: a later sign in, by Firebase's time.
  terms = await loadPage();
  assert.equal(await terms.retryPendingTermsAcceptance(user('already-here', 'google.com', { createdAt: Date.now() - DAY, signedInAt: Date.now() + 1000 })), true);
  assert.equal(held(), null);

  // A device clock two hours behind Firebase's does not widen this.
  reset();
  const realNow = Date.now;
  Date.now = () => realNow() - 120 * MIN;
  try {
    terms = await loadPage();
    sdkSession('clock-behind', 'google.com', realNow() - 140 * MIN);
    terms.holdTermsAcceptance('google.com');
    const session = user('clock-behind', 'google.com', { createdAt: realNow() - DAY, signedInAt: realNow() - 140 * MIN });
    assert.equal(await (await loadPage()).retryPendingTermsAcceptance(session), null);
    assert.equal(bound(), null);
  } finally {
    Date.now = realNow;
  }

  // A session whose sign in time cannot be read never takes the hold.
  reset();
  terms = await loadPage();
  sessionStorage.setItem('firebase:authUser:fixture-key:[DEFAULT]', JSON.stringify({ uid: 'unreadable', stsTokenManager: { accessToken: 'not-a-token' } }));
  terms.holdTermsAcceptance('google.com');
  assert.equal(await (await loadPage()).retryPendingTermsAcceptance(user('unreadable', 'google.com', { createdAt: Date.now() - DAY })), null);
  assert.equal(bound(), null);

  // Another account that signs in through the flow is unaffected.
  reset();
  terms = await loadPage();
  sdkSession('already-here', 'google.com', Date.now() - 20 * MIN);
  terms.holdTermsAcceptance('google.com');
  assert.equal(await (await loadPage()).retryPendingTermsAcceptance(user('newcomer', 'google.com')), true);
});

// A LinkedIn session kept only as tokens is signed into the SDK again on a
// page load, with a sign in time of that moment. Only the session token its
// completed flow stores shows that the account really signed in again.
test('a LinkedIn session restored on a page load never takes a hold it did not sign in for', async () => {
  const MIN = 60 * 1000;
  const linkedInToken = signedInAt => sessionToken({ user_id: 'member', auth_time: Math.floor(signedInAt / 1000), firebase: { sign_in_provider: 'oidc.linkedin.com' } });
  reset();
  let terms = await loadPage();
  sessionStorage.setItem('firebase_id_token', linkedInToken(Date.now() - 120 * MIN));
  terms.holdTermsAcceptance('oidc.linkedin.com');
  // The flow is abandoned; the next page restores the session in the SDK, "now".
  terms = await loadPage();
  const restored = user('member', 'oidc.linkedin.com', { createdAt: Date.now() - DAY, signedInAt: Date.now() + 1000 });
  assert.equal(await terms.retryPendingTermsAcceptance(restored), null);
  assert.equal(requests.length, 0);
  assert.equal(held().provider, 'oidc.linkedin.com');
  // The flow completes: its callback stores the new session token.
  sessionStorage.setItem('firebase_id_token', linkedInToken(Date.now() + 1000));
  terms = await loadPage();
  assert.equal(await terms.retryPendingTermsAcceptance({ uid: 'member', email: 'member@example.test' }), true);
  assert.equal(held(), null);
});

// An acceptance of other versions given while an earlier one is on its way
// is a different acceptance: the earlier request neither stands in for it nor
// removes it when it is confirmed.
test('a newer acceptance given while an older one is being sent is sent too, and never cleared by the older one', async () => {
  reset();
  let terms = await loadPage();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now() - DAY, termsVersion: '0.9', privacyVersion: '2024-01-01' } }));
  const answers = [];
  respond = () => new Promise(resolve => { answers.push(() => resolve(Response.json({ ok: true }))); });
  const first = terms.retryPendingTermsAcceptance(user('owner', 'google.com'));
  await settle();
  const second = terms.recordTermsAcceptance(user('owner', 'google.com'), terms.holdTermsAcceptance('google.com'));
  await settle();
  assert.equal(requests.length, 1, 'the newer one waits for the older one, so they arrive in order');
  answers[0]();
  assert.equal(await first, true);
  await settle();
  assert.deepEqual([bound().owner.termsVersion, bound().owner.privacyVersion], [terms.TERMS_VERSION, terms.PRIVACY_VERSION], 'still on the device');
  assert.equal(requests.length, 2);
  answers[1]();
  assert.equal(await second, true);
  assert.deepEqual(requests.map(request => JSON.parse(request.init.body).termsVersion), ['0.9', terms.TERMS_VERSION]);
  assert.equal(bound(), null);

  // Another tab accepts newer versions while this tab's request is on its way.
  reset();
  terms = await loadPage();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now() - DAY, termsVersion: '0.9', privacyVersion: '2024-01-01' } }));
  answers.length = 0;
  respond = () => new Promise(resolve => { answers.push(() => resolve(Response.json({ ok: true }))); });
  const older = terms.retryPendingTermsAcceptance(user('owner'));
  await settle();
  localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now(), termsVersion: '1.1', privacyVersion: '2026-01-01' } }));
  answers[0]();
  assert.equal(await older, true);
  assert.equal(bound().owner.termsVersion, '1.1', 'the other tab\'s acceptance stays for its own request');
});

// localStorage can refuse writes (full, or blocked). The acceptance is then
// sent from the page that has it, and its hold stays in the tab until the
// server confirms it, so a later page can still send it.
test('an acceptance the device cannot store is still sent, and its hold stays until the server confirms it', async () => {
  const realSetItem = localStorage.setItem;
  const blockStorage = () => { localStorage.setItem = () => { throw new Error('QuotaExceededError'); }; };
  try {
    // A redirect completion.
    reset();
    let terms = await loadPage();
    terms.holdTermsAcceptance('google.com');
    sessionStorage.setItem(HELD_KEY, JSON.stringify({ ...held(), termsVersion: '0.9', privacyVersion: '2024-01-01' }));
    blockStorage();
    respond = () => Response.json({ ok: false }, { status: 503 });
    terms = await loadPage();
    assert.equal(await terms.retryPendingTermsAcceptance(user('redirected', 'google.com')), false);
    assert.equal(requests.length, 1);
    assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: '0.9', privacyVersion: '2024-01-01' });
    assert.equal(held().provider, 'google.com', 'not confirmed: the hold stays');
    respond = () => Response.json({ ok: true });
    terms = await loadPage();
    assert.equal(await terms.retryPendingTermsAcceptance(user('redirected', 'google.com')), true);
    assert.equal(requests.length, 2);
    assert.equal(held(), null, 'confirmed: the hold is used up');

    // The flow that signs the account in on the same page.
    localStorage.setItem = realSetItem;
    reset();
    terms = await loadPage();
    const flow = terms.holdTermsAcceptance('password');
    blockStorage();
    respond = () => Response.json({ ok: false }, { status: 503 });
    assert.equal(await terms.recordTermsAcceptance(user('signed-up'), flow), false);
    assert.equal(requests.length, 1);
    assert.equal(held().provider, 'password');
    respond = () => Response.json({ ok: true });
    terms = await loadPage();
    assert.equal(await terms.retryPendingTermsAcceptance(user('signed-up')), true);
    assert.equal(held(), null);
  } finally {
    localStorage.setItem = realSetItem;
  }
});

// LinkedIn in the same window: callback.js stores the new session token, and
// the next page binds the hold through it.
const linkedInToken = (uid, signedInAt) => sessionToken({ user_id: uid, auth_time: Math.floor(signedInAt / 1000), firebase: { sign_in_provider: 'oidc.linkedin.com' } });

test('a LinkedIn same window sign in binds through its new session token, for an account already in the tab and on a device that cannot store', async () => {
  const MIN = 60 * 1000;
  const realSetItem = localStorage.setItem;
  try {
    // The account was already signed in here: only its new sign in may bind.
    reset();
    let terms = await loadPage();
    sessionStorage.setItem('firebase_id_token', linkedInToken('member', Date.now() - 10 * MIN));
    sdkSession('member', 'oidc.linkedin.com', Date.now() - 10 * MIN + 2000);
    terms.holdTermsAcceptance('oidc.linkedin.com');
    sessionStorage.setItem('firebase_id_token', linkedInToken('member', Date.now() + 1000));
    terms = await loadPage();
    const restored = user('member', 'oidc.linkedin.com', { createdAt: Date.now() - DAY, signedInAt: Date.now() - 10 * MIN + 2000 });
    assert.equal(await terms.retryPendingTermsAcceptance(restored), true);
    assert.equal(requests.length, 1);
    assert.equal(held(), null);

    // The device cannot store it: the page that binds it sends it all the same.
    reset();
    terms = await loadPage();
    terms.holdTermsAcceptance('oidc.linkedin.com');
    sessionStorage.setItem('firebase_id_token', linkedInToken('member', Date.now() + 1000));
    localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    terms = await loadPage();
    assert.equal(await terms.retryPendingTermsAcceptance(user('member', 'oidc.linkedin.com', { createdAt: Date.now() - DAY })), true);
    assert.equal(requests.length, 1);
    assert.equal(bound(), null, 'never stored');
    assert.equal(held(), null, 'confirmed: the hold is used up');
  } finally {
    localStorage.setItem = realSetItem;
  }
});

// Nothing on the device would send it later, so it cannot wait for an earlier
// request of other versions to settle: the page may leave before that.
test('an acceptance the device cannot store is sent at once, not after an earlier request for other versions', async () => {
  const realSetItem = localStorage.setItem;
  try {
    reset();
    const terms = await loadPage();
    localStorage.setItem(BOUND_KEY, JSON.stringify({ owner: { at: Date.now() - DAY, termsVersion: '0.9', privacyVersion: '2024-01-01' } }));
    respond = () => new Promise(() => {});
    terms.retryPendingTermsAcceptance(user('owner', 'google.com'));
    await settle();
    assert.equal(requests.length, 1);
    localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    terms.recordTermsAcceptance(user('owner', 'google.com'), 'no-such-flow');
    await settle();
    await settle();
    assert.equal(requests.length, 2, 'sent while the earlier request is still unanswered');
    assert.deepEqual(JSON.parse(requests[1].init.body), { termsVersion: terms.TERMS_VERSION, privacyVersion: terms.PRIVACY_VERSION });
    assert.equal(timersScheduled, 0);
  } finally {
    localStorage.setItem = realSetItem;
  }
});

test('the flow that signs the account in sends the versions its own hold was given under', async () => {
  reset();
  const terms = await loadPage();
  const flow = terms.holdTermsAcceptance('google.com');
  sessionStorage.setItem(HELD_KEY, JSON.stringify({ ...held(), termsVersion: '0.9', privacyVersion: '2024-01-01' }));
  assert.equal(await terms.recordTermsAcceptance(user('popup', 'google.com'), flow), true);
  assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: '0.9', privacyVersion: '2024-01-01' });
  // Without its own hold, the page's versions.
  reset();
  const other = await loadPage();
  other.holdTermsAcceptance('google.com');
  sessionStorage.setItem(HELD_KEY, JSON.stringify({ ...held(), termsVersion: '0.9', privacyVersion: '2024-01-01' }));
  assert.equal(await other.recordTermsAcceptance(user('popup', 'google.com'), 'another-flow'), true);
  assert.deepEqual(JSON.parse(requests[0].init.body), { termsVersion: other.TERMS_VERSION, privacyVersion: other.PRIVACY_VERSION });
});
