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
 *     in). Bound acceptances belong to one account each (by UID). Holding never
 *     replaces a bound acceptance, a bound acceptance is only ever sent for its
 *     own UID with that account's token, and bound acceptances survive logout.
 *  5. A held acceptance binds to the account the flow signs in, or on a later
 *     page to a sign in with the same provider within 30 minutes. One held on
 *     the signup form binds only to an account created after it.
 *  6. A bound acceptance expires from the device after 7 days.
 * The server keeps the original timestamp when the versions are unchanged, so
 * a repeated confirmation never rewrites consent history.
 */
export const TERMS_VERSION = '1.0';
export const PRIVACY_VERSION = '2025-12-16';

export const HELD_KEY = 'jobhackai:terms-acceptance-held';
export const BOUND_KEY = 'jobhackai:terms-acceptance-bound';
// The single slot used before held and bound acceptances were separated.
export const LEGACY_KEY = 'jobhackai:terms-acceptance-pending';
export const HELD_TTL_MS = 30 * 60 * 1000;
export const BOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Device clock tolerance against Firebase's account creation time.
const CREATION_SKEW_MS = 5 * 60 * 1000;
// Same key as js/token-manager.js: LinkedIn sessions may lack an SDK user.
const STORED_ID_TOKEN_KEY = 'firebase_id_token';
const SIGNUP_PROVIDER = 'password';

// One request per account per page load, shared by every copy of this module
// a page may load. A request that fails is retried on the next page load.
const requests = (() => {
  try {
    if (typeof window !== 'undefined') {
      if (!(window.__jobhackaiTermsRequests instanceof Map)) window.__jobhackaiTermsRequests = new Map();
      return window.__jobhackaiTermsRequests;
    }
  } catch (_) { /* fall through */ }
  return new Map();
})();

function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch (_) {
    return null;
  }
}

function writeJson(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) { /* storage unavailable: the immediate request still runs */ }
}

function validUid(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 128;
}

function fresh(at, ttl, now) {
  const age = now - Number(at);
  return age >= 0 && age <= ttl;
}

// Move an acceptance from the old single slot into the new ones, once.
function migrateLegacy() {
  let raw = null;
  try { raw = localStorage.getItem(LEGACY_KEY); } catch (_) { return; }
  if (raw === null) return;
  writeJson(LEGACY_KEY, null);
  let legacy = null;
  try { legacy = JSON.parse(raw); } catch (_) { return; }
  if (!legacy || typeof legacy !== 'object') return;
  if (validUid(legacy.uid)) {
    const bound = boundSlots();
    if (!bound[legacy.uid]) bound[legacy.uid] = { at: Number(legacy.at) };
    writeBound(bound);
  } else if (legacy.uid === null && typeof legacy.provider === 'string' && !readJson(HELD_KEY)) {
    writeJson(HELD_KEY, { provider: legacy.provider, at: Number(legacy.at) });
  }
}

// Bound acceptances by UID, without expired or malformed entries.
function boundSlots(now = Date.now()) {
  const stored = readJson(BOUND_KEY);
  const bound = Object.create(null);
  let pruned = stored !== null && (typeof stored !== 'object' || Array.isArray(stored));
  if (!pruned && stored) {
    for (const [uid, entry] of Object.entries(stored)) {
      if (validUid(uid) && entry && fresh(entry.at, BOUND_TTL_MS, now)) bound[uid] = { at: Number(entry.at) };
      else pruned = true;
    }
  }
  if (pruned) writeBound(bound);
  return bound;
}

function writeBound(bound) {
  writeJson(BOUND_KEY, Object.keys(bound).length ? { ...bound } : null);
}

function readBound(now = Date.now()) {
  migrateLegacy();
  return boundSlots(now);
}

function readHeld(now = Date.now()) {
  migrateLegacy();
  const held = readJson(HELD_KEY);
  if (!held) return null;
  if (typeof held !== 'object' || typeof held.provider !== 'string' || !fresh(held.at, HELD_TTL_MS, now)) {
    writeJson(HELD_KEY, null);
    return null;
  }
  return held;
}

// Tie the acceptance to this account: the held one if any (it was given by
// the flow that signed this account in), or a new one.
function bind(uid, now) {
  const held = readHeld(now);
  const bound = readBound(now);
  if (!bound[uid]) bound[uid] = { at: held ? Number(held.at) : now };
  writeBound(bound);
  if (held) writeJson(HELD_KEY, null);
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

function signInProviders(user) {
  const providers = new Set();
  if (Array.isArray(user?.providerData)) {
    for (const entry of user.providerData) if (entry?.providerId) providers.add(entry.providerId);
  }
  // A session restored from stored LinkedIn tokens can be a plain object; its
  // token names the provider.
  const provider = storedTokenFor(user?.uid)?.claims?.firebase?.sign_in_provider;
  if (provider) providers.add(provider);
  return providers;
}

function createdSince(user, at) {
  const created = Date.parse(user?.metadata?.creationTime || '');
  return Number.isFinite(created) && created >= Number(at) - CREATION_SKEW_MS;
}

function heldBelongsTo(held, user) {
  if (!signInProviders(user).has(held.provider)) return false;
  // Only signup shows the checkbox: a later password sign in to an older
  // account never claims it.
  return held.provider !== SIGNUP_PROVIDER || createdSince(user, held.at);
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

function clearBound(uid) {
  const bound = readBound();
  if (!bound[uid]) return;
  delete bound[uid];
  writeBound(bound);
}

// Start the request for this account unless one already started on this page.
// Resolves true once the server confirms it; nobody needs to wait for that.
function send(user) {
  const uid = user.uid;
  if (requests.has(uid)) return requests.get(uid);
  const request = (async () => {
    const token = await idTokenFor(user);
    if (!token) return false;
    const response = await fetch('/api/accept-terms', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION })
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok === true) {
      clearBound(uid);
      console.log('✅ Terms acceptance recorded');
      return true;
    }
    console.warn('Terms acceptance not confirmed; the next signed in page retries it:', response.status);
    return false;
  })().catch(error => {
    console.warn('Terms acceptance not confirmed; the next signed in page retries it:', error?.message || error);
    return false;
  });
  requests.set(uid, request);
  return request;
}

/** Keep an acceptance given before the account is known ('password', 'google.com', 'oidc.linkedin.com'). */
export function holdTermsAcceptance(provider) {
  if (typeof provider !== 'string' || !provider) return;
  writeJson(HELD_KEY, { provider, at: Date.now() });
}

/** Drop a held acceptance when the sign in it belonged to did not happen. Bound ones stay. */
export function releaseHeldTermsAcceptance() {
  writeJson(HELD_KEY, null);
}

/**
 * Record the acceptance for the account the calling flow just signed in. It is
 * stored on the device first, then sent; do not await the returned promise.
 */
export function recordTermsAcceptance(user) {
  if (!validUid(user?.uid)) return Promise.resolve(false);
  bind(user.uid, Date.now());
  return send(user);
}

/**
 * Send the acceptance this device still holds for this signed in account, if
 * any. Returns null when nothing is pending, so most pages send no request.
 */
export function retryPendingTermsAcceptance(user) {
  if (!validUid(user?.uid)) return null;
  const now = Date.now();
  if (!readBound(now)[user.uid]) {
    const held = readHeld(now);
    if (!held || !heldBelongsTo(held, user)) return null;
    bind(user.uid, now);
  }
  return send(user);
}
