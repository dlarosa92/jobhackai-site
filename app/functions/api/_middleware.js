import { getBearer, verifyFirebaseIdToken } from '../_lib/firebase-auth.js';
import { withAccountOperation } from '../_lib/account-operation-scope.js';
import { ensureUserIdentity } from '../_lib/db.js';
import { welcomeEmailWanted, queueWelcomeEmail } from '../_lib/welcome-email.js';

const BILLING_PATHS = new Set([
  '/api/stripe-checkout', '/api/upgrade-plan', '/api/cancel-subscription',
  '/api/billing-portal', '/api/sync-stripe-plan'
]);

function unavailable(code, status) {
  return Response.json({ ok: false, error: code }, {
    status, headers: { 'cache-control': 'no-store', 'retry-after': '30' }
  });
}

function syncFailureReason(error) {
  const message = String(error?.message || '');
  if (/no such table/i.test(message)) return 'schema_missing';
  if (/no such column|has no column/i.test(message)) return 'schema_outdated';
  return 'database_error';
}

// The D1 user record is created by the first verified request (Google sign in
// reads /api/plan/me; email registrants load a signed in page), inside the
// admitted operation so deletion cannot interleave. It carries the Firebase
// email and records no activity. A failure never blocks the request: the
// handler still runs and the next request retries. Changes and failures are
// logged as one [USER-SYNC] line without the UID or email. When the welcome
// email is wanted, the same read returns its marker (welcomeEmail).
async function syncUserIdentity(env, uid, email, path, welcomeEmail) {
  try {
    const result = await ensureUserIdentity(env, uid, email, { welcomeEmail });
    const { outcome } = result;
    if (outcome === 'created' || outcome === 'email_filled') {
      console.log('[USER-SYNC]', JSON.stringify({ outcome, path }));
    } else if (outcome !== 'present') {
      console.warn('[USER-SYNC]', JSON.stringify({ outcome, path }));
    }
    return result;
  } catch (error) {
    console.warn('[USER-SYNC]', JSON.stringify({ outcome: 'failed', reason: syncFailureReason(error), path }));
    return { outcome: 'failed' };
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  // Deletion must acquire its intent, not a regular operation that would
  // deadlock its own quiescence check. Its handler verifies the same identity.
  if (request.method === 'OPTIONS' || path === '/api/user/delete') return context.next();
  const token = getBearer(request);
  // Public endpoints retain their own authentication rules. Stripe callbacks
  // require signature-verified, resolved-owner admission in the webhook.
  if (!token) return context.next();
  let uid, payload;
  try {
    ({ uid, payload } = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID));
  } catch (_) {
    return unavailable('unauthorized', 401);
  }
  try {
    return await withAccountOperation(context, uid, async () => {
      // The welcome email (once per verified account in this environment's
      // database, never to an existing one) is background work of this
      // operation. An account already welcomed costs no extra query: its
      // marker comes with the identity read.
      const welcome = welcomeEmailWanted(env, payload);
      const { welcomeEmail } = await syncUserIdentity(env, uid, payload?.email ?? null, path, welcome);
      if (welcome) queueWelcomeEmail(context, { uid, payload, state: welcomeEmail });
      return context.next();
    }, BILLING_PATHS.has(path) ? 'billing' : 'account');
  } catch (error) {
    if (error?.message === 'account_deletion_pending') return unavailable('account_deletion_pending', 409);
    // Never expose SQL, provider details, tokens or another account's identity.
    return unavailable('account_operation_unavailable', 503);
  }
}
