// Welcome email: one per account in each environment's database, once its
// address is verified.
//
// The API middleware calls queueWelcomeEmail on every authenticated request,
// inside that request's account operation. A Google or LinkedIn signup
// qualifies at its first request. An email signup qualifies once its
// verification link is applied and its client has refreshed the ID token
// (js/auth-action.js, js/verify-email.js).
//
// Never to an existing account. Migration 037 marked every users record that
// existed when it ran and recorded that moment as the cutoff. An account can
// have a Firebase sign in but no users record yet (production creates it at
// the first verified request only from this release on); when its record
// appears, its Firebase creation time decides: before the cutoff, it is
// marked 'existing' and never emailed.
//
// At most once per account in each environment's database. One atomic
// statement claims users.welcome_email_sent_at before anything is sent, and
// the Resend Idempotency-Key covers a repeated request within Resend's 24 hour
// window. Only a refused API key (401 or 403) or an inconclusive Firebase
// lookup releases the claim, and neither sent anything. Every ambiguous
// delivery keeps it: a missing welcome is better than a second.
//
// Never to an account being deleted. The claim refuses one, and right before
// the send a second statement asserts again that this attempt still holds its
// claim and that no deletion exists, so a deletion requested during the
// Firebase lookup sends nothing. That statement failing sends nothing either.
//
// Not across environments. Dev and QA serve one Firebase project
// (js/firebase-config.js) but keep separate D1 databases, so the marker is per
// environment: an account used on both would get one welcome from each while
// the switch is on in both. Operator rule (docs/welcome-email.md): the switch
// is on in at most one of dev and QA at a time. The Idempotency-Key backs that
// rule up for 24 hours and does not replace it: it is
// welcome/<Firebase project>/<SHA-256 of the UID>, the same in dev and QA, so
// within Resend's window the second environment's send is refused with 409,
// which keeps its claim like any ambiguous outcome. Production has its own
// Firebase project, so its keys never meet dev or QA keys.
//
// The queued task never rejects. A rejected task would leave the request's
// operation claim uncertain and hold account deletion for reconciliation.
//
// One [WELCOME-EMAIL] line per attempt, with the outcome only: never the
// address, the UID, a key or a provider response body.

import { queueAccountWork } from './account-operation-scope.js';
import { getDb } from './db.js';
import { RESEND_API_URL, RESEND_FROM } from './email.js';
import { welcomeEmail } from './email-templates.js';
import { canonicalEnvironmentName } from './stripe-environment.js';
import { createFirebaseDeletionClient } from '../../../shared/firebase-deletion-client.js';

const LINKEDIN_PROVIDER = 'oidc.linkedin.com';
// Each environment links only to its own frontend, as the deletion and
// inactivity notices do.
const FRONTEND_ORIGINS = Object.freeze({
  dev: 'https://dev.jobhackai.io', qa: 'https://qa.jobhackai.io', prod: 'https://app.jobhackai.io'
});
const SEND_TIMEOUT_MS = 10000;
// For the token exchange and the lookup each: with the send, the task stays
// well inside the 30 seconds Cloudflare grants background work.
const LOOKUP_TIMEOUT_MS = 4000;
const PAUSE_MS = 10 * 60 * 1000;
const SCHEMA_MISSING = /no such (?:table|column)/i;
// Configuration and schema problems repeat on every request: log each outcome
// and reason once.
const LOGGED_ONCE = new Set(['schema_outdated', 'config_invalid', 'unavailable']);
const CLAIM = `UPDATE users SET welcome_email_sent_at = ?
  WHERE auth_id = ? AND welcome_email_sent_at IS NULL
    AND email IS NOT NULL AND email = ?
    AND NOT EXISTS (SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?)
    AND NOT EXISTS (SELECT 1 FROM account_deletion_admissions WHERE auth_id = ?)
  RETURNING id, email`;
// Right before the send: this attempt's own claim still stands, and no
// deletion was requested since it was taken. It writes back the value it
// checks, so it changes nothing.
const RECHECK = `UPDATE users SET welcome_email_sent_at = ?
  WHERE id = ? AND welcome_email_sent_at = ?
    AND NOT EXISTS (SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?)
    AND NOT EXISTS (SELECT 1 FROM account_deletion_admissions WHERE auth_id = ?)
  RETURNING id`;

// Isolate state, never account state: the outcomes already logged once, and
// a pause after Resend refused the key or Firebase could not be reached, so a
// broken configuration costs one attempt per isolate every ten minutes.
const logged = new Set();
let pausedUntil = 0;

function isAddress(value) {
  return typeof value === 'string' && value.length <= 320 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

function present(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Whether a verified Firebase ID token payload proves the address the welcome
 * email goes to. Pure.
 *
 * LinkedIn: api/auth/linkedin/callback.js exchanges the authorization code
 * for LinkedIn's OIDC id_token, and its popup signs in to Firebase with it
 * through the OIDC provider 'oidc.linkedin.com' (signInWithIdp), refusing a
 * result without an email; the client keeps that session with
 * signInWithCredential. No custom token is minted, so the Firebase ID token
 * the API verifies carries firebase.sign_in_provider 'oidc.linkedin.com' and
 * LinkedIn's email, while email_verified reflects whatever LinkedIn's id_token
 * stated and may be absent. As the owner decided, an absent (or null) claim
 * counts as verified for LinkedIn only. A claim that is present always
 * decides, so false never qualifies.
 */
export function isWelcomeEmailEligible(payload) {
  if (!payload || typeof payload !== 'object' || !isAddress(payload.email)) return false;
  if (payload.email_verified !== undefined && payload.email_verified !== null) return payload.email_verified === true;
  return payload.firebase?.sign_in_provider === LINKEDIN_PROVIDER;
}

// Kill switch, off by default: only the exact string 'true' turns it on.
export function welcomeEmailEnabled(env) {
  return env?.WELCOME_EMAIL_ENABLED === 'true';
}

// Whether this request should read the marker and possibly queue the email.
export function welcomeEmailWanted(env, payload) {
  return welcomeEmailEnabled(env) && isWelcomeEmailEligible(payload);
}

// { config } or { invalid }: the outcome to log. FIREBASE_PROJECT_ID, the
// binding the middleware verifies tokens against, scopes the Idempotency-Key
// in the Resend account every environment shares; without it nothing is
// claimed or sent, so the account stays due. The environment names the only
// frontend the email may link to. Anything unknown or mismatched sends nothing.
function welcomeEmailConfig(env) {
  if (!present(env?.FIREBASE_PROJECT_ID)) return { invalid: { outcome: 'config_invalid', reason: 'project_id_missing' } };
  const environment = canonicalEnvironmentName(env);
  const origin = environment && Object.hasOwn(FRONTEND_ORIGINS, environment) ? FRONTEND_ORIGINS[environment] : null;
  if (!origin || env.FRONTEND_URL !== origin || !present(env.RESEND_API_KEY) || !present(env.FIREBASE_SERVICE_ACCOUNT_JSON)) {
    return { invalid: { outcome: 'config_invalid' } };
  }
  return { config: { origin, apiKey: env.RESEND_API_KEY,
    serviceAccount: env.FIREBASE_SERVICE_ACCOUNT_JSON, projectId: env.FIREBASE_PROJECT_ID } };
}

// welcome/<Firebase project>/<SHA-256 of the UID, lowercase hex>: one key per
// Firebase account whichever environment sends, and never the UID, the
// address or users.id in clear.
async function welcomeIdempotencyKey(projectId, uid) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uid)));
  return `welcome/${projectId}/${Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

function report(result) {
  if (result.outcome === 'paused' || result.outcome === 'disabled') return;
  if (LOGGED_ONCE.has(result.outcome)) {
    const kind = `${result.outcome}/${result.reason ?? ''}`;
    if (logged.has(kind)) return;
    logged.add(kind);
  }
  const line = JSON.stringify(result);
  if (['sent', 'not_claimed', 'existing', 'withdrawn'].includes(result.outcome)) console.log('[WELCOME-EMAIL]', line);
  else console.warn('[WELCOME-EMAIL]', line);
}

/**
 * Queues the welcome email as background work of the request's account
 * operation when the switch is on, the token qualifies and the account is due
 * (`state` as ensureUserIdentity returned it). Never throws and never delays
 * the request.
 * @returns {boolean} whether a send was queued
 */
export function queueWelcomeEmail(context, { uid, payload, state } = {}) {
  try {
    const env = context?.env;
    if (!welcomeEmailWanted(env, payload) || typeof uid !== 'string' || !uid) return false;
    if (state === 'unknown') {
      report({ outcome: 'schema_outdated' });
      return false;
    }
    if (state !== 'due' || Date.now() < pausedUntil) return false;
    const { invalid } = welcomeEmailConfig(env);
    if (invalid) {
      report(invalid);
      return false;
    }
    const { email } = payload;
    queueAccountWork(context, () => sendWelcomeEmail(env, { uid, email }));
    return true;
  } catch (_) {
    // A closed or missing operation scope: a later request tries again.
    return false;
  }
}

/**
 * Claims the account's marker and sends the welcome email to the verified
 * address. Resolves with the outcome name and never rejects. Checks the kill
 * switch itself: with it off, nothing is read, claimed or sent.
 */
export async function sendWelcomeEmail(env, { uid, email } = {}) {
  let result;
  try {
    result = await claimAndSend(env, uid, email);
  } catch (error) {
    // Only reachable before the claim: the cutoff read or the claim itself.
    result = { outcome: SCHEMA_MISSING.test(String(error?.message)) ? 'schema_outdated' : 'failed' };
  }
  report(result);
  return result.outcome;
}

async function claimAndSend(env, uid, email) {
  if (!welcomeEmailEnabled(env)) return { outcome: 'disabled' };
  const { config, invalid } = welcomeEmailConfig(env);
  if (invalid) return invalid;
  if (Date.now() < pausedUntil) return { outcome: 'paused' };
  if (typeof uid !== 'string' || !uid || uid.length > 128 || !isAddress(email)) return { outcome: 'invalid_request' };
  const db = getDb(env);
  if (!db) return { outcome: 'unavailable' };
  let identity;
  try {
    identity = await createFirebaseDeletionClient(config.serviceAccount, config.projectId, { timeoutMs: LOOKUP_TIMEOUT_MS });
  } catch (_) {
    return { outcome: 'config_invalid' };
  }
  // Before the claim: nothing after it may throw.
  const idempotencyKey = await welcomeIdempotencyKey(config.projectId, uid);
  const cutoff = Date.parse(await db.prepare('SELECT existing_before FROM welcome_email_cutoff WHERE id = 1')
    .first('existing_before') ?? '');
  if (!Number.isFinite(cutoff)) return { outcome: 'schema_outdated' };

  // One statement: still due, still carrying the verified address, neither
  // deleted nor being deleted. A concurrent request, an earlier send or a
  // deletion intent leaves no row to claim, and then nothing is sent.
  const claimedAt = new Date().toISOString();
  const { results } = await db.prepare(CLAIM).bind(claimedAt, uid, email, uid, uid).all();
  if (!Array.isArray(results) || results.length !== 1) return { outcome: 'not_claimed' };
  const [{ id, email: to }] = results;

  let createdAt;
  try {
    createdAt = await identity.createdAt(uid);
  } catch (error) {
    pausedUntil = Date.now() + PAUSE_MS;
    // Firebase answered with nothing usable (no valid creation time), or it
    // could not be reached at all (a network or HTTP failure).
    const reason = error?.message === 'identity_response_invalid' ? 'invalid_response' : 'unavailable';
    return { outcome: 'lookup_failed', reason, marker: await settleClaim(db, id, claimedAt, null) };
  }
  if (createdAt === null) {
    return { outcome: 'lookup_failed', reason: 'not_found', marker: await settleClaim(db, id, claimedAt, null) };
  }
  if (createdAt < cutoff) return { outcome: 'existing', marker: await settleClaim(db, id, claimedAt, 'existing') };
  return deliver(db, config, { id, uid, to, claimedAt, idempotencyKey });
}

async function deliver(db, config, { id, uid, to, claimedAt, idempotencyKey }) {
  const { subject, html } = welcomeEmail(to.split('@')[0], config.origin);
  // The Firebase lookup can take seconds, and a deletion requested meanwhile
  // must still win. No row: the claim is no longer this attempt's, or a
  // deletion exists. A database error: nothing proves it is safe. Either way
  // nothing is sent and the claim stays, so no later attempt sends either.
  try {
    const { results } = await db.prepare(RECHECK).bind(claimedAt, id, claimedAt, uid, uid).all();
    if (!Array.isArray(results) || results.length !== 1) return { outcome: 'withdrawn' };
  } catch (_) {
    return { outcome: 'recheck_failed' };
  }
  let response;
  try {
    response = await fetch(RESEND_API_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      headers: {
        'Authorization': `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({ from: RESEND_FROM, to: [to], subject, html })
    });
  } catch (error) {
    // The request may have reached Resend: keep the claim.
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return { outcome: 'ambiguous', reason: timedOut ? 'timeout' : 'network' };
  }
  const { status } = response;
  if (response.ok) {
    let receipt = null;
    try { receipt = await response.json(); } catch (_) { /* no receipt */ }
    return typeof receipt?.id === 'string' && receipt.id
      ? { outcome: 'sent', status }
      : { outcome: 'ambiguous', status, reason: 'no_receipt' };
  }
  try { await response.body?.cancel(); } catch (_) { /* nothing to release */ }
  if (status === 400 || status === 422) {
    return { outcome: 'rejected', status, marker: await settleClaim(db, id, claimedAt, 'rejected') };
  }
  if (status === 401 || status === 403) {
    pausedUntil = Date.now() + PAUSE_MS;
    return { outcome: 'refused', status, marker: await settleClaim(db, id, claimedAt, null) };
  }
  // 409, 429, 5xx and anything unexpected: Resend may have sent it.
  return { outcome: 'ambiguous', status };
}

// Compare and set on this attempt's own claim, so a later claim is never
// touched. If the write fails the claim stays, which only rules out a resend.
async function settleClaim(db, id, claimedAt, value) {
  try {
    const { results } = await db.prepare(
      'UPDATE users SET welcome_email_sent_at = ? WHERE id = ? AND welcome_email_sent_at = ? RETURNING id'
    ).bind(value, id, claimedAt).all();
    if (Array.isArray(results) && results.length === 1) return value ?? 'released';
  } catch (_) { /* keep the claim */ }
  return 'kept';
}
