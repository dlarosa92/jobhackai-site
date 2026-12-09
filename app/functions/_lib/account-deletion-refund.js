import { getDb } from './db.js';
import { stripe } from './billing-utils.js';
import { assertNoCrossUserStripeIds } from './stripe-identity.js';
import { assertStripeKeyMatchesEnvironment, isForeignEnvironmentStamp, canonicalEnvironmentName, canonicalizeEnvironmentStamp, environmentStampFields } from './stripe-environment.js';

// A payment that completes after its owner asked for the account to be deleted
// (owner decision O10, 2026-12-09).
//
// The request closes the owner's open checkouts at once (see
// stopRenewalsWhileDeletionPending). A checkout can still complete in a race
// with that request. Its billing event grants nothing (the webhook's deletion
// fence), so its payment is refunded in full, exactly once, and the
// subscription it started is canceled at once. Stripe keeps its processing fee
// on a refund; the owner accepted that cost.
//
// The request is settled only once every refund on the payment has succeeded:
// a pending refund is looked at again with the next delivery of the event, and
// a refund of ours that failed or was canceled is not tried again by itself.
//
// Not covered, by design:
// - a purchase that completed before the request (an earlier valid purchase),
//   including a subscription started before it whose first payment settles
//   later (a delayed payment method);
// - renewal invoices: the renewal stop and the deletion itself handle those.
// A payment completed after a deletion for inactivity is not refunded either:
// it goes to an operator, and a retry grants it as usual if that deletion is
// called off. An older deletion that left only a tombstone has no known time:
// as before, nothing is granted or refunded, and the webhook logs it.
//
// What cannot be proven to be the owner's is never refunded or canceled: it is
// returned as 'review' for an operator, with no identifiers in any message.

const INVOICE_API = { headers: { 'Stripe-Version': '2025-03-31.basil' } };
const objectId = value => typeof value === 'string' ? value : value?.id;
// Refunds that hold money for the customer, or are on their way to.
const countingRefund = new Set(['succeeded', 'pending', 'requires_action']);
const ended = new Set(['canceled', 'incomplete_expired']);
// Marks the refunds made here; the webhook watches them for a later failure.
export const LATE_REFUND_PURPOSE = 'account_deletion_after_request';

// Worth trying again later: an outage, a timeout, a payment still processing.
export class LateCheckoutRetry extends Error {}
// No retry can settle it: ownership or data that cannot be proven.
class LateCheckoutReview extends Error {}

function ownEnvironment(env, stamp) {
  if (isForeignEnvironmentStamp(env, stamp)) return false;
  return canonicalEnvironmentName(env) === 'prod' || Boolean(canonicalizeEnvironmentStamp(stamp));
}

// A read that may answer "not found" (null). Anything else that is not a
// success is retried.
async function read(env, path, init) {
  let res;
  try { res = await stripe(env, path, init); } catch (_) { throw new LateCheckoutRetry('billing_read_unavailable'); }
  if (res.status === 404) return null;
  if (!res.ok) throw new LateCheckoutRetry('billing_read_unavailable');
  const body = await res.json().catch(() => null);
  if (!body) throw new LateCheckoutRetry('billing_read_unavailable');
  return body;
}

// The account's deletion: its origin and its time in milliseconds, or null for
// an account fenced with no saved deletion (an older deletion that left only a
// tombstone).
async function deletionAdmission(env, uid) {
  const db = getDb(env);
  if (!db) throw new LateCheckoutRetry('database_unavailable');
  const admission = await db.prepare('SELECT origin, created_at FROM account_deletion_admissions WHERE auth_id = ?').bind(uid).first();
  if (!admission) return null;
  // An inactivity intent that the owner later confirmed keeps its first time:
  // the account has granted nothing to a payment since then, so a payment
  // completed since then bought nothing and is refunded too.
  const time = Date.parse(`${String(admission.created_at).replace(' ', 'T')}Z`);
  if (!Number.isFinite(time)) throw new LateCheckoutReview('request_time_unknown');
  return { origin: admission.origin, time };
}

// The subscription a checkout started, read before anything is written.
async function ownedSubscription(env, id, customerId, uid) {
  const sub = await read(env, `/subscriptions/${encodeURIComponent(id)}`);
  if (!sub || sub.id !== id || objectId(sub.customer) !== customerId ||
      (sub.metadata?.firebaseUid && sub.metadata.firebaseUid !== uid) ||
      !ownEnvironment(env, sub.metadata?.environment) ||
      !(await assertNoCrossUserStripeIds(env, { uid, stripeSubscriptionId: id })).ok) {
    throw new LateCheckoutReview('subscription_ownership');
  }
  if (!Number.isSafeInteger(sub.created)) throw new LateCheckoutReview('subscription_unknown');
  return sub;
}

async function cancelLateSubscription(env, sub) {
  const id = sub.id;
  const path = `/subscriptions/${encodeURIComponent(id)}`;
  if (ended.has(sub.status)) return 0;
  let res = null;
  try { res = await stripe(env, path, { method: 'DELETE' }); } catch (_) { /* settled by the read below */ }
  const body = res?.ok ? await res.json().catch(() => null) : null;
  if (body?.id === id && ended.has(body.status)) return 1;
  const again = await read(env, path);
  if (again?.id === id && ended.has(again.status)) return 1;
  throw new LateCheckoutRetry('subscription_cancel_unconfirmed');
}

// The payments of the first invoice of a subscription checkout. Invoice reads
// name their API version, as in account-deletion-billing.js.
async function invoicePaymentIntents(env, invoiceId, customerId) {
  if (!invoiceId) throw new LateCheckoutReview('payment_unknown');
  const invoice = await read(env, `/invoices/${encodeURIComponent(invoiceId)}`, INVOICE_API);
  if (!invoice || invoice.id !== invoiceId || objectId(invoice.customer) !== customerId ||
      !Number.isSafeInteger(invoice.amount_paid) || invoice.amount_paid < 0) {
    throw new LateCheckoutReview('payment_unknown');
  }
  if (invoice.status !== 'paid') throw new LateCheckoutReview('payment_unknown');
  if (invoice.amount_paid === 0) return [];
  const ids = new Set();
  if (objectId(invoice.payment_intent)) ids.add(objectId(invoice.payment_intent));
  const listed = await read(env, `/invoice_payments?invoice=${encodeURIComponent(invoiceId)}&limit=100`, INVOICE_API);
  if (!listed || !Array.isArray(listed.data) || listed.has_more !== false) throw new LateCheckoutRetry('invoice_payment_lookup');
  for (const payment of listed.data) {
    if (objectId(payment?.invoice) !== invoiceId) throw new LateCheckoutReview('payment_unknown');
    if (payment.status !== 'paid') continue;
    // A payment made outside a payment intent (for example marked paid by
    // hand) is not refunded automatically.
    if (payment.payment?.type !== 'payment_intent' || !objectId(payment.payment.payment_intent)) {
      throw new LateCheckoutReview('payment_unknown');
    }
    ids.add(objectId(payment.payment.payment_intent));
  }
  if (!ids.size) throw new LateCheckoutReview('payment_unknown');
  return [...ids];
}

// Settled only by a refund that has succeeded. A pending one is looked at again
// with the next delivery; one that needs the customer, failed or was canceled
// goes to an operator.
function settledRefund(refund) {
  if (refund.status === 'succeeded') return;
  if (refund.status === 'pending') throw new LateCheckoutRetry('refund_pending');
  if (refund.status === 'requires_action') throw new LateCheckoutReview('refund_action_required');
  throw new LateCheckoutReview('refund_failed');
}

// Creates the refund of what is left. The answer to a repeated idempotency key
// is a replay of the first answer, so the refund's current state is read.
async function createRefund(env, paymentIntentId, remaining) {
  // Stamped like checkouts, so that the other environment's webhook, which
  // receives the same refund events, leaves it alone.
  const body = new URLSearchParams({ payment_intent: paymentIntentId, amount: String(remaining),
    reason: 'requested_by_customer', 'metadata[purpose]': LATE_REFUND_PURPOSE, ...environmentStampFields(env) });
  let res = null;
  try {
    res = await stripe(env, '/refunds', { method: 'POST', body: body.toString(), headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': `account-deletion-refund-${paymentIntentId}-${remaining}` } });
  } catch (_) { /* a lost answer: the next try counts what was refunded */ }
  const answer = res?.ok ? await res.json().catch(() => null) : null;
  if (answer && typeof answer.id === 'string' && objectId(answer.payment_intent) === paymentIntentId &&
      answer.amount === remaining) {
    const current = await read(env, `/refunds/${encodeURIComponent(answer.id)}`);
    if (current?.id === answer.id && objectId(current.payment_intent) === paymentIntentId &&
        current.amount === remaining) return current;
    throw new LateCheckoutRetry('refund_unconfirmed');
  }
  if (res && res.status >= 400 && res.status < 500 && ![409, 429].includes(res.status)) {
    // A refused refund (for example a disputed charge) is not tried again by
    // itself. One refused because it was already refunded is counted on the
    // next try.
    const code = (await res.json().catch(() => null))?.error?.code;
    if (code !== 'charge_already_refunded') throw new LateCheckoutReview('refund_refused');
  }
  throw new LateCheckoutRetry('refund_unconfirmed');
}

// Refunds what is left of one payment and returns what the refunds made here
// hold. Existing refunds count first, so a repeated event or a retry after a
// lost answer never refunds twice; the idempotency key also makes two
// simultaneous tries one refund.
async function refundRemainder(env, paymentIntentId, customerId) {
  const payment = await read(env, `/payment_intents/${encodeURIComponent(paymentIntentId)}`);
  if (!payment || payment.id !== paymentIntentId || objectId(payment.customer) !== customerId) {
    throw new LateCheckoutReview('payment_ownership');
  }
  if (payment.status === 'processing') throw new LateCheckoutRetry('payment_processing');
  if (payment.status !== 'succeeded' || !Number.isSafeInteger(payment.amount_received) || payment.amount_received < 0) {
    throw new LateCheckoutReview('payment_state');
  }
  const refunds = await read(env, `/refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`);
  if (!refunds || !Array.isArray(refunds.data) || refunds.has_more !== false) throw new LateCheckoutRetry('refund_lookup');
  let refunded = 0;
  let oursFailed = false;
  const holding = [];
  for (const refund of refunds.data) {
    if (objectId(refund?.payment_intent) !== paymentIntentId || !Number.isSafeInteger(refund.amount) || refund.amount < 0) {
      throw new LateCheckoutReview('refund_state');
    }
    if (countingRefund.has(refund.status)) {
      refunded += refund.amount;
      holding.push(refund);
    } else if (refund.metadata?.purpose === LATE_REFUND_PURPOSE) {
      oursFailed = true;
    }
  }
  const remaining = payment.amount_received - refunded;
  if (remaining > 0) {
    // A refund of ours that failed or was canceled is not made again by
    // itself: the reason (for example a closed card) needs an operator.
    if (oursFailed) throw new LateCheckoutReview('refund_failed');
    holding.push(await createRefund(env, paymentIntentId, remaining));
  }
  for (const refund of holding) settledRefund(refund);
  return holding.filter(refund => refund.metadata?.purpose === LATE_REFUND_PURPOSE)
    .reduce((sum, refund) => sum + refund.amount, 0);
}

/**
 * For a completed checkout whose owner's account is fenced by a deletion.
 * Returns { status: 'not_applicable' } when nothing is owed (with reason
 * 'no_saved_request' for an older deletion that left only a tombstone, and
 * 'earlier_subscription' for a subscription started before the request), { status:
 * 'settled', refunded, canceled } once the payment is refunded and its
 * subscription canceled, or { status: 'review', reason } when ownership or the
 * data cannot be proven. Throws LateCheckoutRetry when a later try may settle
 * it. `event` is the signed event; `session` the session as Stripe shows it now.
 */
export async function settleCheckoutAfterDeletionRequest(env, { uid, event, session }) {
  try {
    const deletion = await deletionAdmission(env, uid);
    if (!deletion) return { status: 'not_applicable', reason: 'no_saved_request' };
    const requestedAt = deletion.time;
    if (!Number.isSafeInteger(event?.created)) throw new LateCheckoutReview('event_time_unknown');
    // Completed before the request: an earlier valid purchase, never refunded.
    if (event.created * 1000 < requestedAt) return { status: 'not_applicable' };
    // A delayed payment has not completed yet; its own event settles it.
    if (session?.status === 'complete' && session.payment_status === 'unpaid') return { status: 'not_applicable' };
    // Only a request of the owner is settled automatically (owner decision
    // O10). A payment after a deletion for inactivity goes to an operator.
    if (deletion.origin !== 'user_request') throw new LateCheckoutReview('not_owner_request');
    if (session?.status !== 'complete' || !['payment', 'subscription'].includes(session.mode) ||
        !['paid', 'no_payment_required'].includes(session.payment_status)) {
      throw new LateCheckoutReview('session_state');
    }
    if (session.metadata?.firebaseUid !== uid || (session.client_reference_id && session.client_reference_id !== uid) ||
        !ownEnvironment(env, session.metadata?.environment)) {
      throw new LateCheckoutReview('session_ownership');
    }
    if (!assertStripeKeyMatchesEnvironment(env).ok) throw new LateCheckoutReview('configuration');
    const customerId = objectId(session.customer);
    if (!customerId) throw new LateCheckoutReview('customer_ownership');
    const customer = await read(env, `/customers/${encodeURIComponent(customerId)}`);
    if (!customer || customer.id !== customerId || customer.deleted === true || customer.metadata?.firebaseUid !== uid ||
        !(await assertNoCrossUserStripeIds(env, { uid, stripeCustomerId: customerId })).ok) {
      throw new LateCheckoutReview('customer_ownership');
    }
    // The subscription is canceled first, so that a retry after a failed
    // refund never meets a renewal; a retry finds it ended and goes on.
    let canceled = 0;
    if (session.mode === 'subscription') {
      const subscriptionId = objectId(session.subscription);
      if (!subscriptionId) throw new LateCheckoutReview('subscription_unknown');
      const subscription = await ownedSubscription(env, subscriptionId, customerId, uid);
      // A subscription started before the request is an earlier valid
      // purchase, even when a delayed payment for it settles only now.
      if (subscription.created * 1000 < requestedAt) return { status: 'not_applicable', reason: 'earlier_subscription' };
      canceled = await cancelLateSubscription(env, subscription);
    }
    let refunded = 0;
    if (session.payment_status === 'paid') {
      const payments = session.mode === 'payment'
        ? [objectId(session.payment_intent)]
        : await invoicePaymentIntents(env, objectId(session.invoice), customerId);
      if (payments.some(id => !id)) throw new LateCheckoutReview('payment_unknown');
      for (const id of payments) refunded += await refundRemainder(env, id, customerId);
    }
    return { status: 'settled', refunded, canceled };
  } catch (error) {
    if (error instanceof LateCheckoutReview) return { status: 'review', reason: error.message };
    if (error instanceof LateCheckoutRetry) throw error;
    // An unexpected error (for example from the database) is retried.
    throw new LateCheckoutRetry('late_checkout_unexpected');
  }
}
