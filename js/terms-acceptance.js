/**
 * Records acceptance of the Terms of Service and Privacy Policy in D1
 * (/api/accept-terms) without any page ever waiting for it. Acceptance happens
 * on the login page: the signup checkbox, or continuing past the notice with
 * Google or LinkedIn.
 *
 *  1. The acceptance is written to this device before any network call.
 *  2. One keepalive POST is then started with the token the user already holds
 *     (no forced refresh). No caller awaits its reply, so navigation never waits.
 *  3. It stays on the device until the server confirms it. js/firebase-auth.js,
 *     which every signed in page loads, retries it for its own account, at most
 *     one request per account per page load.
 *  4. Two separate slots. A held acceptance was given before the account is
 *     known (the signup form, a Google redirect, a LinkedIn same window sign
 *     in). It lives in this tab's sessionStorage, like the Firebase session,
 *     so only the tab that started the flow can bind it, and it carries the
 *     nonce of the flow that wrote it. Bound acceptances belong to one account
 *     each (by UID) in localStorage: holding never replaces one, one is only
 *     ever sent for its own UID with that account's token, and they survive
 *     logout.
 *  5. The flow that signs the account in binds its own held acceptance. On a
 *     later page in the same tab (a redirect completion), a held acceptance
 *     binds only to a sign in made with the same method no earlier than the
 *     hold, read from the ID token claims; signup also requires an account
 *     created no earlier than the hold. The hold's time is this device's and
 *     the sign in's is Firebase's, so "no earlier" allows the 30 minutes a
 *     hold lives: a device clock that runs ahead must not lose the acceptance.
 *     Without those claims nothing binds, and the hold expires after 30
 *     minutes. An account the tab was already signed in to when the hold was
 *     written did not go through the flow unless it signed in again since, by
 *     Firebase's own times on both sides.
 *  6. A bound acceptance expires from the device 7 days after it was given.
 *  7. Each acceptance carries the Terms and Privacy versions that were shown
 *     when it was given, and is sent with those, whichever page sends it. A
 *     confirmed request clears only the versions it sent; an acceptance of
 *     other versions given meanwhile is sent on its own, after it.
 *  8. When the device cannot store an acceptance, the page that has it sends
 *     it anyway, and its hold stays in the tab until the server confirms it.
 * The server keeps the original timestamp when the versions are unchanged, so
 * a repeated confirmation never rewrites consent history.
 */
export const TERMS_VERSION = '1.0';
export const PRIVACY_VERSION = '2025-12-16';

export const HELD_KEY = 'jobhackai:terms-acceptance-held';
export const BOUND_KEY = 'jobhackai:terms-acceptance-bound';
// The single localStorage slot used before held and bound acceptances were separated.
export const LEGACY_KEY = 'jobhackai:terms-acceptance-pending';
export const HELD_TTL_MS = 30 * 60 * 1000;
export const BOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A stored time may be this far ahead of the device clock (a clock corrected
// backwards between two pages) and still count as just written.
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// Same key as js/token-manager.js: LinkedIn sessions may lack an SDK user.
const STORED_ID_TOKEN_KEY = 'firebase_id_token';
// Where the Firebase SDK keeps this tab's session (browserSessionPersistence).
const SDK_SESSION_PREFIX = 'firebase:authUser:';
const SIGNUP_PROVIDER = 'password';
const LINKEDIN_PROVIDER = 'oidc.linkedin.com';

// The request for each account on this page load, shared by every copy of this
// module a page may load: one per account, plus one more only for an acceptance
// of other versions. A request that fails is retried on the next page load.
const requests = (() => {
  try {
    if (typeof window !== 'undefined') {
      if (!(window.__jobhackaiTermsRequests instanceof Map)) window.__jobhackaiTermsRequests = new Map();
      return window.__jobhackaiTermsRequests;
    }
  } catch (_) { /* fall through */ }
  return new Map();
})();

// Claims checks started on this page, by UID: one getIdTokenResult() each.
const claimChecks = new Map();

function storageArea(name) {
  try {
    return name === 'session' ? sessionStorage : localStorage;
  } catch (_) {
    return null;
  }
}

function readJson(area, key) {
  try {
    return JSON.parse(storageArea(area)?.getItem(key) || 'null');
  } catch (_) {
    return null;
  }
}

function writeJson(area, key, value) {
  try {
    const store = storageArea(area);
    if (!store) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(value));
  } catch (_) { /* storage unavailable: the immediate request still runs */ }
}

function validUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128;
}

function fresh(at, ttl, now) {
  const age = now - Number(at);
  return age >= -CLOCK_SKEW_MS && age <= ttl;
}

function validVersion(version) {
  return typeof version === 'string' && version.length > 0 && version.length <= 64;
}

// The versions an acceptance was given under. One stored before versions were
// kept, or with malformed ones, takes the versions of the page that reads it.
function versionsOf(entry) {
  return {
    termsVersion: validVersion(entry?.termsVersion) ? entry.termsVersion : TERMS_VERSION,
    privacyVersion: validVersion(entry?.privacyVersion) ? entry.privacyVersion : PRIVACY_VERSION
  };
}

function hasVersions(entry) {
  return validVersion(entry?.termsVersion) && validVersion(entry?.privacyVersion);
}

function sameVersions(a, b) {
  return !!a && !!b && a.termsVersion === b.termsVersion && a.privacyVersion === b.privacyVersion;
}

function newNonce() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (_) { /* fall through */ }
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Move an acceptance from the old single slot into the new ones, once. One
// without an account becomes a hold in the tab that migrates it; it binds only
// under the same sign in checks as any other hold.
function migrateLegacy() {
  let raw = null;
  try { raw = localStorage.getItem(LEGACY_KEY); } catch (_) { return; }
  if (raw === null) return;
  writeJson('local', LEGACY_KEY, null);
  let legacy = null;
  try { legacy = JSON.parse(raw); } catch (_) { return; }
  if (!legacy || typeof legacy !== 'object') return;
  if (validUid(legacy.uid)) {
    const bound = boundSlots();
    if (!bound[legacy.uid]) bound[legacy.uid] = { at: Number(legacy.at), ...versionsOf(legacy) };
    writeBound(bound);
  } else if (legacy.uid === null && typeof legacy.provider === 'string' && !readJson('session', HELD_KEY)) {
    writeJson('session', HELD_KEY, { provider: legacy.provider, at: Number(legacy.at), nonce: newNonce(), ...versionsOf(legacy) });
  }
}

// Bound acceptances by UID, without expired or malformed entries. An entry
// without versions is stamped with the current ones and written back.
function boundSlots(now = Date.now()) {
  const stored = readJson('local', BOUND_KEY);
  const bound = Object.create(null);
  let pruned = stored !== null && (typeof stored !== 'object' || Array.isArray(stored));
  if (!pruned && stored) {
    for (const [uid, entry] of Object.entries(stored)) {
      if (validUid(uid) && entry && fresh(entry.at, BOUND_TTL_MS, now)) {
        bound[uid] = { at: Number(entry.at), ...versionsOf(entry) };
        if (!hasVersions(entry)) pruned = true;
      } else pruned = true;
    }
  }
  if (pruned) writeBound(bound);
  return bound;
}

function writeBound(bound) {
  writeJson('local', BOUND_KEY, Object.keys(bound).length ? { ...bound } : null);
}

function readBound(now = Date.now()) {
  migrateLegacy();
  return boundSlots(now);
}

// This tab's held acceptance, if it is well formed and recent.
function readHeld(now = Date.now()) {
  migrateLegacy();
  const held = readJson('session', HELD_KEY);
  if (!held) return null;
  if (typeof held !== 'object' || typeof held.provider !== 'string' || typeof held.nonce !== 'string' ||
      !fresh(held.at, HELD_TTL_MS, now)) {
    writeJson('session', HELD_KEY, null);
    return null;
  }
  return held;
}

// Tie a new acceptance to this account, under the versions it was given for
// (a hold's own, else this page's). Its 7 days start now, also when an older
// unconfirmed entry for the account is still on the device. Returns the entry
// and whether the device kept it (storage can be full or blocked).
function bind(uid, now, accepted) {
  const entry = { at: now, ...versionsOf(accepted) };
  const bound = readBound(now);
  bound[uid] = entry;
  writeBound(bound);
  const kept = boundSlots(now)[uid];
  return { entry, stored: !!kept && kept.at === entry.at && sameVersions(kept, entry) };
}

// Remove this tab's held acceptance, but only the one this flow wrote.
function dropHeld(nonce) {
  const held = readJson('session', HELD_KEY);
  if (held && typeof nonce === 'string' && held.nonce === nonce) writeJson('session', HELD_KEY, null);
}

function decodeClaims(token) {
  try {
    const part = String(token).split('.')[1];
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)));
  } catch (_) {
    return null;
  }
}

// The stored session token, only when it belongs to this UID and is unexpired.
function storedTokenFor(uid) {
  let token = null;
  try { token = sessionStorage.getItem(STORED_ID_TOKEN_KEY); } catch (_) { return null; }
  const claims = token ? decodeClaims(token) : null;
  if (!claims || (claims.user_id || claims.sub) !== uid) return null;
  if (Number.isFinite(claims.exp) && claims.exp * 1000 <= Date.now()) return null;
  return { token, claims };
}

// The accounts this tab is signed in to right now, each with the latest time
// Firebase says it signed in (seconds), or null when no token of it can be
// read: the stored session token and the SDK's session records.
function sessionsInTab() {
  const times = new Map();
  const note = (uid, token) => {
    if (!validUid(uid)) return;
    const claims = token ? decodeClaims(token) : null;
    const time = claims && (claims.user_id || claims.sub) === uid ? Number(claims.auth_time) : NaN;
    const earlier = times.get(uid) ?? null;
    times.set(uid, Number.isFinite(time) && time > 0 ? Math.max(time, earlier ?? time) : earlier);
  };
  try {
    const stored = sessionStorage.getItem(STORED_ID_TOKEN_KEY);
    const storedClaims = stored ? decodeClaims(stored) : null;
    note(storedClaims?.user_id || storedClaims?.sub, stored);
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      if (typeof key !== 'string' || !key.startsWith(SDK_SESSION_PREFIX)) continue;
      const record = readJson('session', key);
      if (record && typeof record === 'object') note(record.uid, record.stsTokenManager?.accessToken);
    }
  } catch (_) { /* storage unavailable: nothing is known to be signed in */ }
  return Object.fromEntries(times);
}

// The sign in method and time from a Firebase IdTokenResult.
function resultClaims(result) {
  const claims = result?.claims || {};
  const authTime = claims.auth_time ?? (Date.parse(result?.authTime || '') / 1000);
  const provider = claims.firebase?.sign_in_provider ?? result?.signInProvider;
  return { auth_time: authTime, firebase: { sign_in_provider: provider } };
}

// Firebase's time for a sign in or an account creation is "no earlier than the
// hold" when it is within the hold's 30 minutes before the device's time for
// the hold: the two clocks differ, and a device that runs ahead must not lose
// the acceptance.
function notBeforeHold(time, held) {
  return Number.isFinite(time) && time >= Number(held.at) - HELD_TTL_MS;
}

// An account the tab was already signed in to when the hold was written went
// through the flow only if it has signed in again since: a later sign in time,
// both times being Firebase's. LinkedIn restores a session kept as tokens by
// signing it into the SDK again on a page load, so for LinkedIn only the
// session token its completed flow stores shows a new sign in.
function signedInSince(held, uid, claims, fromSessionToken) {
  const prior = held.prior;
  if (!prior || typeof prior !== 'object' || !Object.prototype.hasOwnProperty.call(prior, uid)) return true;
  const before = prior[uid];
  if (typeof before !== 'number' || !(Number(claims.auth_time) > before)) return false;
  return held.provider !== LINKEDIN_PROVIDER || fromSessionToken === true;
}

// A held acceptance belongs to the sign in its flow started: the same method,
// no earlier than the hold. Only signup shows the checkbox, so an email and
// password hold also needs an account created no earlier than it.
function heldMatches(held, user, claims, fromSessionToken) {
  if (!held || !claims) return false;
  if (claims.firebase?.sign_in_provider !== held.provider) return false;
  if (!notBeforeHold(Number(claims.auth_time) * 1000, held)) return false;
  if (!signedInSince(held, user.uid, claims, fromSessionToken)) return false;
  return held.provider !== SIGNUP_PROVIDER || notBeforeHold(Date.parse(user?.metadata?.creationTime || ''), held);
}

// Bind this tab's held acceptance to the account when the sign in matches it.
// Returns null when it does not. When the device could not store it, the hold
// stays and `unsaved` is the acceptance for this page to send.
function claimHeld(user, claims, now, fromSessionToken) {
  const held = readHeld(now);
  if (!heldMatches(held, user, claims, fromSessionToken)) return null;
  const { entry, stored } = bind(user.uid, now, held);
  if (!stored) return { unsaved: { ...entry, heldNonce: held.nonce } };
  dropHeld(held.nonce);
  return { unsaved: null };
}

async function idTokenFor(user) {
  if (typeof user?.getIdToken === 'function') {
    try {
      const token = await user.getIdToken();
      if (token) return token;
    } catch (_) { /* fall back to the stored session token */ }
  }
  return storedTokenFor(user?.uid)?.token || null;
}

// The server confirmed these versions for the account: the device's copy of
// them is done, and so is the hold they came from when the device could not
// store them. An acceptance of other versions given meanwhile stays.
function confirmed(uid, sent, heldNonce) {
  if (heldNonce) dropHeld(heldNonce);
  const bound = readBound();
  if (!bound[uid] || !sameVersions(bound[uid], sent)) return;
  delete bound[uid];
  writeBound(bound);
}

// Start the request for this account's acceptance (the one the device holds,
// or `unsaved` when it could not store it) unless one for the same versions
// already started on this page. One for other versions starts after the
// earlier request ends, so the server receives them in the order they were
// given. Resolves true once the server confirms it; nobody needs to wait.
function send(user, unsaved = null) {
  const uid = user.uid;
  // What was accepted, read before anything is awaited.
  const accepted = versionsOf(unsaved || readBound()[uid]);
  const running = requests.get(uid);
  if (running && (!running.accepted || sameVersions(running.accepted, accepted))) return running;
  const start = async () => {
    const token = await idTokenFor(user);
    if (!token) return false;
    const response = await fetch('/api/accept-terms', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(accepted)
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true) {
      confirmed(uid, accepted, unsaved?.heldNonce);
      console.log('✅ Terms acceptance recorded');
      return true;
    }
    console.warn('Terms acceptance not confirmed; the next signed in page retries it:', response.status);
    return false;
  };
  // An acceptance the device could not store has nothing to send it later, so
  // it starts now. One that is stored waits its turn: the next page sends it
  // if this one leaves first. The server keeps the newest version either way.
  const request = (running && !unsaved ? running.then(start) : start()).catch(error => {
    console.warn('Terms acceptance not confirmed; the next signed in page retries it:', error?.message || error);
    return false;
  });
  request.accepted = accepted;
  requests.set(uid, request);
  return request;
}

// Send what this page has for the account, if anything.
function sendPending(user, unsaved = null) {
  return unsaved || readBound()[user.uid] ? send(user, unsaved) : null;
}

// Read the sign in claims from the SDK user in the background (the cached
// token, no refresh), then bind a matching held acceptance and send whatever is
// bound for the account. Resolves null when nothing was sent. Nobody waits for
// this, and a failure binds nothing.
function checkHeldLater(user) {
  const uid = user.uid;
  if (claimChecks.has(uid)) return claimChecks.get(uid);
  const check = (async () => {
    const claims = resultClaims(await user.getIdTokenResult());
    return sendPending(user, claimHeld(user, claims, Date.now(), false)?.unsaved);
  })().catch(() => sendPending(user));
  claimChecks.set(uid, check);
  return check;
}

/**
 * Keep an acceptance given before the account is known ('password',
 * 'google.com', 'oidc.linkedin.com') in this tab. Returns the flow's nonce for
 * releaseHeldTermsAcceptance and recordTermsAcceptance.
 */
export function holdTermsAcceptance(provider) {
  if (typeof provider !== 'string' || !provider) return null;
  const nonce = newNonce();
  writeJson('session', HELD_KEY, { provider, at: Date.now(), nonce, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, prior: sessionsInTab() });
  return nonce;
}

/** Drop the held acceptance this flow wrote when its sign in did not happen. Bound ones stay. */
export function releaseHeldTermsAcceptance(nonce) {
  dropHeld(nonce);
}

/** A sign in that accepts nothing (email login) drops any earlier hold in this tab. */
export function clearHeldTermsAcceptance() {
  writeJson('session', HELD_KEY, null);
}

/**
 * Record the acceptance for the account the calling flow just signed in, in
 * this tab. It is stored on the device first (and the flow's hold, identified
 * by its nonce, is used up), then sent; do not await the returned promise.
 * When the device cannot store it, it is sent as it is and the flow's hold
 * stays until the server confirms it.
 */
export function recordTermsAcceptance(user, nonce) {
  if (!validUid(user?.uid)) return Promise.resolve(false);
  const held = readJson('session', HELD_KEY);
  const own = held && typeof nonce === 'string' && held.nonce === nonce ? held : null;
  const { entry, stored } = bind(user.uid, Date.now(), own);
  if (!stored) return send(user, { ...entry, heldNonce: own ? nonce : null });
  dropHeld(nonce);
  return send(user);
}

/**
 * Send the acceptance this device still holds for this signed in account, if
 * any. Returns null when nothing is pending, so most pages send no request.
 * A held acceptance in this tab binds only when the ID token claims show this
 * sign in belongs to its flow: by the stored session token when that already
 * shows it, otherwise by the SDK user's claims, which are read in the
 * background; the returned promise then resolves null if nothing was sent.
 */
export function retryPendingTermsAcceptance(user) {
  if (!validUid(user?.uid)) return null;
  const now = Date.now();
  if (!readHeld(now)) return sendPending(user);
  const stored = storedTokenFor(user.uid);
  const claim = stored ? claimHeld(user, stored.claims, now, true) : null;
  // A stored token can be older than this sign in: the SDK's claims decide.
  if (!claim && typeof user.getIdTokenResult === 'function') return checkHeldLater(user);
  // Otherwise there are no further claims to read: the hold stays until it expires.
  return sendPending(user, claim?.unsaved);
}
