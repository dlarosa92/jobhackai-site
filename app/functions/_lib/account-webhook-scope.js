import { getDb } from './db.js';
import { admitAccountOperation, settleAccountOperation } from './account-deletion-admission.js';

// Unlike bearer-authenticated requests, a signed webhook resolves its owner
// inside the event handler. Admit that verified UID before its first account
// write, then keep the claim through the atomic batch and post-commit work.
// Financial-only events never acquire a user claim or recreate an account.
export async function withWebhookAccountScope(context, handler, { eventId }) {
  // Cloudflare cancels every task of a request whose caller disconnects, unless
  // waitUntil holds the invocation (for up to 30 seconds). A webhook caller can
  // disconnect too, for example when Stripe stops waiting for a slow delivery.
  // Without this hold, a disconnect between admission and settlement cancelled
  // the handler and left its billing claim active with no invocation left to
  // settle it. Hold from before any admission, so a claim committed while the
  // caller leaves is still settled, and release only once the claim is settled,
  // or once the handler, its queued work and any admission it started are done
  // when no claim was admitted (a refusal, a failed admission or a
  // financial-only event). An isolate that is killed outright still leaves the
  // claim active: never implicitly safe for deletion.
  let releaseHold;
  context.waitUntil(new Promise(resolve => { releaseHold = resolve; }));
  let claim = null, owner = null, allowed = false, closed = false, uncertain = false, finishing = null;
  let admitting = null;
  const pending = [];
  const scope = {
    async admit(uid) {
      if (closed) throw new Error('webhook_account_scope_closed');
      if (owner !== null) {
        if (owner !== uid) throw new Error('webhook_account_owner_changed');
        return allowed;
      }
      owner = uid;
      // Kept so that finish() waits for this admission even when the handler
      // does not, or throws while it is still in flight: its claim could
      // otherwise commit after the scope closed and stay active.
      admitting = (async () => {
        try {
          claim = await admitAccountOperation(context.env, uid, 'billing', { webhookEventId: eventId });
        } catch (error) {
          if (error?.message === 'account_deletion_pending') return false;
          throw error;
        }
        // Older deletions have a tombstone without a durable admission. Read
        // D1 strictly, including for an existing users row; never fail open.
        const deleted = await getDb(context.env).prepare('SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?').bind(uid).first();
        const cached = await context.env.JOBHACKAI_KV?.get(`deleted:${uid}`);
        allowed = !deleted && !cached;
        return allowed;
      })();
      return admitting;
    },
    background(task) {
      if (closed || typeof task !== 'function') throw new Error('webhook_account_scope_closed');
      const promise = Promise.resolve().then(task);
      pending.push(promise);
      void promise.catch(() => { uncertain = true; });
      context.waitUntil(promise);
    },
    uncertain() { uncertain = true; }
  };

  // Every path that ends the scope shares one drain, one settlement and one
  // release, even when a second path arrives while the first is still draining.
  function finish() {
    finishing ??= (async () => {
      try {
        // Background work may itself enqueue work or start the admission.
        // Drain until no registered task and no admission remains unawaited,
        // without leaving a gap between the check and close. An admission
        // error is the handler's to answer, so it does not mark uncertainty.
        let offset = 0, admission = null;
        while (offset < pending.length || admission !== admitting) {
          const batch = pending.slice(offset);
          offset += batch.length;
          if (admission !== admitting) batch.push((admission = admitting).catch(() => {}));
          if ((await Promise.allSettled(batch)).some(result => result.status === 'rejected')) uncertain = true;
        }
        closed = true;
        if (claim) await settleAccountOperation(context.env, claim, uncertain ? 'uncertain' : 'finished');
      } finally {
        releaseHold();
      }
    })();
    return finishing;
  }

  try {
    const response = await handler(scope);
    if (!response || response.status >= 500) uncertain = true;
    if (pending.length) {
      // The claim remains active after HTTP completion until every queued
      // task and the durable settlement finish, and the hold keeps the
      // invocation alive until then. A killed isolate leaves it active,
      // never implicitly safe for deletion.
      context.waitUntil(finish());
    } else {
      await finish();
    }
    return response;
  } catch (error) {
    uncertain = true;
    if (!closed) await finish();
    throw error;
  }
}
