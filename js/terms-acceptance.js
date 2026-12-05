/**
 * Records acceptance of the Terms of Service and Privacy Policy in D1
 * (/api/accept-terms). Acceptance happens on the login page: the signup
 * checkbox, or continuing past the notice with Google or LinkedIn.
 *
 * The record must survive navigation, a slow token refresh and a Google
 * redirect sign in, so:
 *  - the request uses keepalive and the current token (no forced refresh);
 *  - the acceptance stays pending in this browser until the server confirms
 *    it, and the next signed in page retries it for the same account;
 *  - an acceptance given before the account is known (a Google redirect) is
 *    claimed only by a sign in with that provider within 30 minutes.
 * The server keeps the original timestamp when the versions are unchanged, so
 * a repeated confirmation never rewrites consent history.
 */
export const TERMS_VERSION = '1.0';
export const PRIVACY_VERSION = '2025-12-16';

const PENDING_KEY = 'jobhackai:terms-acceptance-pending';
const UNBOUND_TTL_MS = 30 * 60 * 1000;
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Same key as js/token-manager.js: LinkedIn sessions may lack an SDK user.
const STORED_ID_TOKEN_KEY = 'firebase_id_token';

function readPending() {
  try {
    const value = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    return value && typeof value === 'object' ? value : null;
  } catch (_) {
    return null;
  }
}

function writePending(value) {
  try {
    if (value) localStorage.setItem(PENDING_KEY, JSON.stringify(value));
    else localStorage.removeItem(PENDING_KEY);
  } catch (_) { /* storage unavailable: the immediate request still runs */ }
}

function hasProvider(user, provider) {
  return Array.isArray(user?.providerData) && user.providerData.some(entry => entry?.providerId === provider);
}

// The pending acceptance that belongs to this signed in user, if any.
function pendingFor(user) {
  const pending = readPending();
  if (!pending || !user?.uid) return null;
  const age = Date.now() - Number(pending.at || 0);
  if (!(age >= 0) || age > (pending.uid ? PENDING_TTL_MS : UNBOUND_TTL_MS)) {
    writePending(null);
    return null;
  }
  if (pending.uid) return pending.uid === user.uid ? pending : null;
  return hasProvider(user, pending.provider) ? pending : null;
}

async function idTokenFor(user) {
  if (typeof user?.getIdToken === 'function') {
    try {
      const token = await user.getIdToken();
      if (token) return token;
    } catch (_) { /* fall back to the stored session token */ }
  }
  try {
    return sessionStorage.getItem(STORED_ID_TOKEN_KEY);
  } catch (_) {
    return null;
  }
}

/** Keep an acceptance given before the account is known (e.g. 'google.com'). */
export function holdTermsAcceptance(provider) {
  writePending({ uid: null, provider, at: Date.now() });
}

/** Drop a held acceptance when the sign in it belonged to did not happen. */
export function releaseHeldTermsAcceptance() {
  if (readPending()?.uid === null) writePending(null);
}

/**
 * Record the acceptance for this user. Resolves true once the server confirms
 * it, false when it is not confirmed (yet) within timeoutMs; it then stays
 * pending and is retried on the next signed in page.
 */
export async function recordTermsAcceptance(user, { timeoutMs = 2000 } = {}) {
  if (!user?.uid) return false;
  const held = readPending();
  writePending({ uid: user.uid, at: held && (held.uid === user.uid || held.uid === null) ? held.at : Date.now() });
  const send = (async () => {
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
      if (readPending()?.uid === user.uid) writePending(null);
      console.log('✅ Terms acceptance recorded');
      return true;
    }
    console.warn('Terms acceptance not confirmed; it will be retried:', response.status);
    return false;
  })().catch(error => {
    console.warn('Terms acceptance not confirmed; it will be retried:', error?.message || error);
    return false;
  });
  if (!timeoutMs) return send;
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([send, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retry this user's pending acceptance. Resolves null when nothing is pending,
 * so pages without a pending acceptance send no request.
 */
export async function retryPendingTermsAcceptance(user, options) {
  if (!pendingFor(user)) return null;
  return recordTermsAcceptance(user, options);
}

if (typeof window !== 'undefined') {
  window.JobHackAITerms = { retryPendingTermsAcceptance };
}
