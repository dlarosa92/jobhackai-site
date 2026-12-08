import { stripe, kvCusKey } from './billing-utils.js';
import { assertNoCrossUserStripeIds } from './stripe-identity.js';
import { assertStripeKeyMatchesEnvironment, isForeignEnvironmentStamp, canonicalEnvironmentName, canonicalizeEnvironmentStamp } from './stripe-environment.js';

// Never remove the identity on an incomplete billing scan. A bounded scan may
// refuse an unusually large account; it must not treat truncation as success.
async function listAll(env, path) {
  const rows = [];
  const cursors = new Set();
  let cursor = '';
  for (let page = 0; page < 100; page++) {
    const res = await stripe(env, `${path}&limit=100${cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ''}`);
    if (!res.ok) throw new Error('Billing lookup unavailable');
    const body = await res.json();
    if (!Array.isArray(body.data) || typeof body.has_more !== 'boolean') throw new Error('Incomplete billing lookup');
    rows.push(...body.data);
    if (!body.has_more) return rows;
    cursor = body.data.at(-1)?.id;
    if (!cursor || cursors.has(cursor)) throw new Error('Incomplete billing pagination');
    cursors.add(cursor);
  }
  throw new Error('Billing scan limit reached');
}

const terminal = new Set(['canceled', 'incomplete_expired']);
const knownStatuses = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete', ...terminal]);
const objectId = value => typeof value === 'string' ? value : value?.id;
const paymentStates = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'requires_capture', 'canceled', 'succeeded']);

// Checkout expiration can race with payment completion. A successful POST alone
// is not a settlement proof: rescan sessions, payments and subscriptions before
// allowing the caller to remove identity. This still needs admission coordination
// at every writer; scans cannot prevent a new request after the final read.
async function inspectCheckouts(env, customer, uid, { allowOpen }) {
  const open = [];
  const expirablePayments = new Set();
  const sessions = await listAll(env, `/checkout/sessions?customer=${encodeURIComponent(customer.id)}`);
  for (const session of sessions) {
    if (!session?.id || objectId(session.customer) !== customer.id ||
        !['open', 'complete', 'expired'].includes(session.status) ||
        !['paid', 'unpaid', 'no_payment_required'].includes(session.payment_status)) {
      throw new Error('Invalid billing checkout');
    }
    if (session.status === 'complete' && session.payment_status === 'unpaid') {
      throw new Error('Checkout payment remains unsettled');
    }
    if (session.status !== 'open') continue;
    if (!allowOpen) throw new Error('Checkout remains open');
    if (customer.metadata?.firebaseUid !== uid || session.metadata?.firebaseUid !== uid ||
        (session.client_reference_id && session.client_reference_id !== uid) ||
        !['payment', 'subscription'].includes(session.mode) || session.payment_status !== 'unpaid' ||
        isForeignEnvironmentStamp(env, session.metadata?.environment) ||
        (canonicalEnvironmentName(env) !== 'prod' && !canonicalizeEnvironmentStamp(session.metadata?.environment))) {
      throw new Error('Checkout ownership or state unverified');
    }
    open.push(session);
    if (objectId(session.payment_intent)) expirablePayments.add(objectId(session.payment_intent));
  }
  for (const payment of await listAll(env, `/payment_intents?customer=${encodeURIComponent(customer.id)}`)) {
    if (!payment?.id || objectId(payment.customer) !== customer.id || !paymentStates.has(payment.status)) {
      throw new Error('Invalid billing payment');
    }
    if (['succeeded', 'canceled'].includes(payment.status)) continue;
    // Do not cancel a pending charge. Only a not-yet-started payment attached to
    // an explicitly owned open Checkout may resolve through session expiration.
    if (!allowOpen || payment.status !== 'requires_payment_method' || !expirablePayments.has(payment.id) ||
        (payment.metadata?.firebaseUid && payment.metadata.firebaseUid !== uid) ||
        isForeignEnvironmentStamp(env, payment.metadata?.environment)) {
      throw new Error('Payment remains unsettled');
    }
  }
  return open;
}

async function inspectSubscriptions(env, customer, uid) {
  const subscriptions = await listAll(env, `/subscriptions?customer=${encodeURIComponent(customer.id)}&status=all`);
  for (const sub of subscriptions) {
    if (!sub?.id || !knownStatuses.has(sub.status) || objectId(sub.customer) !== customer.id) {
      throw new Error('Invalid billing subscription');
    }
  }
  const live = subscriptions.filter(sub => !terminal.has(sub.status));
  for (const sub of live) {
    const stamp = sub.metadata?.environment;
    if (isForeignEnvironmentStamp(env, stamp) ||
        (canonicalEnvironmentName(env) !== 'prod' && !canonicalizeEnvironmentStamp(stamp))) {
      throw new Error('Subscription environment ownership unverified');
    }
    if (customer.metadata?.firebaseUid !== uid ||
        (sub.metadata?.firebaseUid && sub.metadata.firebaseUid !== uid) ||
        !(await assertNoCrossUserStripeIds(env, { uid, stripeSubscriptionId: sub.id })).ok) {
      throw new Error('Subscription ownership conflict');
    }
  }
  return live;
}

async function assertNoOtherBillingObligations(env, customer) {
  // A future schedule or draft invoice can create a charge without a currently
  // active subscription/PaymentIntent. Keep sign-in and require reconciliation;
  // account deletion is not authorization to forgive debt or finalize invoices.
  for (const invoice of await listAll(env, `/invoices?customer=${encodeURIComponent(customer.id)}`)) {
    if (!invoice?.id || objectId(invoice.customer) !== customer.id ||
        !['draft', 'open', 'paid', 'void', 'uncollectible'].includes(invoice.status)) {
      throw new Error('Invalid billing invoice');
    }
    if (!['paid', 'void'].includes(invoice.status)) throw new Error('Invoice requires reconciliation');
  }
  for (const schedule of await listAll(env, `/subscription_schedules?customer=${encodeURIComponent(customer.id)}`)) {
    if (!schedule?.id || objectId(schedule.customer) !== customer.id ||
        !['not_started', 'active', 'completed', 'released', 'canceled'].includes(schedule.status)) {
      throw new Error('Invalid billing schedule');
    }
    if (['not_started', 'active'].includes(schedule.status)) throw new Error('Subscription schedule requires reconciliation');
  }
}

async function inspectDeletionBilling(env, { uid, user, email }, { allowCancellation }) {
  if (!assertStripeKeyMatchesEnvironment(env).ok) throw new Error('Billing environment configuration invalid');
  const mapped = new Set([user?.stripe_customer_id].filter(Boolean));
  // An unavailable cache might hide an older customer. Fail closed.
  if (typeof env.JOBHACKAI_KV?.get !== 'function') throw new Error('Billing cache unavailable');
  const cached = await env.JOBHACKAI_KV.get(kvCusKey(uid));
  if (cached) mapped.add(cached);
  const customers = new Map();
  for (const id of mapped) {
    const res = await stripe(env, `/customers/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error('Mapped billing customer unavailable');
    const customer = await res.json();
    if (customer.id !== id) throw new Error('Billing customer mismatch');
    if (customer.deleted !== true) customers.set(id, customer);
  }
  // Include duplicate owned customers and both current and stored email.
  for (const address of new Set([email, user?.email].filter(Boolean))) {
    for (const customer of await listAll(env, `/customers?email=${encodeURIComponent(address)}`)) {
      if (!customer?.id) throw new Error('Invalid billing customer');
      if (customer.deleted !== true) customers.set(customer.id, customer);
    }
  }
  const ownedCustomers = [];
  const openCheckouts = new Map();
  for (const customer of customers.values()) {
    const owner = customer.metadata?.firebaseUid;
    if (owner && owner !== uid) {
      if (mapped.has(customer.id)) throw new Error('Billing ownership conflict');
      continue; // Another explicitly owned account sharing an email.
    }
    const live = await inspectSubscriptions(env, customer, uid);
    const sessions = await inspectCheckouts(env, customer, uid, { allowOpen: allowCancellation });
    await assertNoOtherBillingObligations(env, customer);
    if (owner !== uid) {
      if (mapped.has(customer.id) || live.length) throw new Error('Billing ownership unverified');
      continue;
    }
    if (!(await assertNoCrossUserStripeIds(env, { uid, stripeCustomerId: customer.id })).ok) throw new Error('Billing ownership conflict');
    if (!allowCancellation && live.length) throw new Error('Subscription prevents inactivity deletion');
    ownedCustomers.push(customer);
    for (const session of sessions) openCheckouts.set(session.id, session);
  }
  return { ownedCustomers, openCheckouts };
}

/** Read-only eligibility check for inactivity cleanup. Dormancy never authorizes
 * cancellation or Checkout expiration. The caller must coordinate account work
 * and recheck activity before identity removal; this scan is not a lock. */
export async function assertInactiveBillingClear(env, input) {
  const { ownedCustomers } = await inspectDeletionBilling(env, input, { allowCancellation: false });
  return { checkedCustomers: ownedCustomers.length };
}

/** Verify every candidate before canceling anything, then confirm cancellation
 * before the caller removes Firebase access. Email alone is never ownership. */
export async function cancelBillingBeforeDeletion(env, { uid, user, email }) {
  const { ownedCustomers, openCheckouts } = await inspectDeletionBilling(env, { uid, user, email }, { allowCancellation: true });
  // Every candidate is validated before the first external mutation.
  for (const session of openCheckouts.values()) {
    const res = await stripe(env, `/checkout/sessions/${encodeURIComponent(session.id)}/expire`, { method: 'POST' });
    if (!res.ok) throw new Error('Checkout expiration unconfirmed');
    const expired = await res.json();
    if (expired.id !== session.id || expired.status !== 'expired' || objectId(expired.customer) !== objectId(session.customer)) {
      throw new Error('Checkout expiration unconfirmed');
    }
  }
  const pending = new Map();
  for (const customer of ownedCustomers) {
    await inspectCheckouts(env, customer, uid, { allowOpen: false });
    await assertNoOtherBillingObligations(env, customer);
    for (const sub of await inspectSubscriptions(env, customer, uid)) pending.set(sub.id, sub);
  }
  for (const sub of pending.values()) {
    const res = await stripe(env, `/subscriptions/${encodeURIComponent(sub.id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Subscription cancellation failed');
    const canceled = await res.json();
    const customerId = value => typeof value === 'string' ? value : value?.id;
    if (canceled.id !== sub.id || canceled.status !== 'canceled' || customerId(canceled.customer) !== customerId(sub.customer)) {
      throw new Error('Subscription cancellation unconfirmed');
    }
  }
  // A timeout or an outstanding payment after cancellation is still a failure;
  // the caller must preserve sign-in and report possible partial cancellation.
  for (const customer of ownedCustomers) {
    await inspectCheckouts(env, customer, uid, { allowOpen: false });
    await assertNoOtherBillingObligations(env, customer);
    if ((await inspectSubscriptions(env, customer, uid)).length) throw new Error('Billing cancellation remains unsettled');
  }
  return { canceledSubscriptions: pending.size, expiredCheckouts: openCheckouts.size };
}

const renewing = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused']);
// The end of the period already paid for: the next moment Stripe would bill.
// Read from the subscription itself (older API versions) or from its items
// (newer ones); with several items the earliest end counts. Null when any
// part is missing, so that nothing is concluded from incomplete data.
function nextBillingBoundary(sub) {
  const seconds = value => (Number.isFinite(value) && value > 0 ? value : null);
  const root = seconds(sub?.current_period_end);
  if (root) return root;
  const items = Array.isArray(sub?.items?.data) ? sub.items.data : [];
  if (!items.length || sub?.items?.has_more === true) return null;
  const ends = items.map(item => seconds(item?.current_period_end));
  return ends.includes(null) ? null : Math.min(...ends);
}

// 'stopped': proven to end before the next charge. 'renews': proven to bill
// again (no cancellation, or one dated after the next billing boundary).
// 'unknown': a cancellation date exists but the boundary cannot be read.
function renewalState(sub) {
  if (sub?.cancel_at_period_end === true) return 'stopped';
  if (sub?.cancel_at === null || sub?.cancel_at === undefined) return 'renews';
  if (!Number.isFinite(sub.cancel_at) || sub.cancel_at <= 0) return 'unknown';
  const boundary = nextBillingBoundary(sub);
  if (boundary === null) return 'unknown';
  return sub.cancel_at <= boundary ? 'stopped' : 'renews';
}
const renewalStopped = sub => renewalState(sub) === 'stopped';

/** Stop renewals for a saved, user requested deletion that cannot run yet.
 * This is deliberately much less than cancelBillingBeforeDeletion: it only
 * sets cancel at period end (releasing a scheduled plan change when Stripe
 * requires that first). It never cancels a subscription, expires a checkout,
 * touches an invoice or payment, or writes to an object whose ownership by
 * this account is not proven. It is safe to repeat. The caller decides when
 * it may run; anything this cannot prove is reported, never guessed:
 * `unconfirmed` counts what a later try may settle (a failed write or read),
 * `unprovable` what no retry can (ownership or data that cannot be proven). */
export async function stopRenewalsWhileDeletionPending(env, { uid, user, email }) {
  if (!assertStripeKeyMatchesEnvironment(env).ok) throw new Error('Billing environment configuration invalid');
  if (typeof env.JOBHACKAI_KV?.get !== 'function') throw new Error('Billing cache unavailable');
  const result = { stopped: 0, already: 0, unconfirmed: 0, unprovable: 0, openCheckouts: 0 };
  const mapped = new Set([user?.stripe_customer_id].filter(Boolean));
  const cached = await env.JOBHACKAI_KV.get(kvCusKey(uid));
  if (cached) mapped.add(cached);
  const customers = new Map();
  for (const id of mapped) {
    const res = await stripe(env, `/customers/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error('Mapped billing customer unavailable');
    const customer = await res.json();
    if (customer.id !== id) throw new Error('Billing customer mismatch');
    if (customer.deleted !== true) customers.set(id, customer);
  }
  for (const address of new Set([email, user?.email].filter(Boolean))) {
    for (const customer of await listAll(env, `/customers?email=${encodeURIComponent(address)}`)) {
      if (customer?.id && customer.deleted !== true && !customers.has(customer.id)) customers.set(customer.id, customer);
    }
  }
  for (const customer of customers.values()) {
    // Only a customer explicitly stamped with this account is ever written.
    if (customer.metadata?.firebaseUid !== uid ||
        !(await assertNoCrossUserStripeIds(env, { uid, stripeCustomerId: customer.id })).ok) {
      // A customer this account points at but does not provably own may still
      // renew. So may one that shares the email and carries no owner at all:
      // the deletion itself treats it as possibly this account's. It is read,
      // never written. One stamped with another account is someone else's.
      if (mapped.has(customer.id)) result.unprovable++;
      else if (!customer.metadata?.firebaseUid) {
        const theirs = await listAll(env, `/subscriptions?customer=${encodeURIComponent(customer.id)}&status=all`);
        if (theirs.some(sub => renewing.has(sub?.status) && !renewalStopped(sub))) result.unprovable++;
      }
      continue;
    }
    const subscriptions = await listAll(env, `/subscriptions?customer=${encodeURIComponent(customer.id)}&status=all`);
    for (const sub of subscriptions) {
      if (!sub?.id || !knownStatuses.has(sub.status) || objectId(sub.customer) !== customer.id) { result.unconfirmed++; continue; }
      if (!renewing.has(sub.status)) continue;
      const state = renewalState(sub);
      if (state === 'stopped') { result.already++; continue; }
      // A cancellation date that cannot be compared with the billing boundary
      // may be an earlier one; it is reported, not overwritten.
      if (state === 'unknown') { result.unprovable++; continue; }
      const stamp = sub.metadata?.environment;
      if (isForeignEnvironmentStamp(env, stamp) ||
          (canonicalEnvironmentName(env) !== 'prod' && !canonicalizeEnvironmentStamp(stamp)) ||
          (sub.metadata?.firebaseUid && sub.metadata.firebaseUid !== uid) ||
          !(await assertNoCrossUserStripeIds(env, { uid, stripeSubscriptionId: sub.id })).ok) {
        result.unprovable++; continue;
      }
      if (await setCancelAtPeriodEnd(env, sub, customer.id)) result.stopped++;
      else result.unconfirmed++;
    }
    // An open subscription checkout is left alone (expiring it can race with
    // its payment) but reported: if it completes, its subscription is new.
    for (const session of await listAll(env, `/checkout/sessions?customer=${encodeURIComponent(customer.id)}`)) {
      const stamp = session?.metadata?.environment;
      if (session?.status === 'open' && session.mode === 'subscription' && session.metadata?.firebaseUid === uid &&
          !isForeignEnvironmentStamp(env, stamp) &&
          (canonicalEnvironmentName(env) === 'prod' || canonicalizeEnvironmentStamp(stamp))) result.openCheckouts++;
    }
  }
  return result;
}

async function setCancelAtPeriodEnd(env, sub, customerId) {
  const path = `/subscriptions/${encodeURIComponent(sub.id)}`;
  const confirmed = body => body?.id === sub.id && objectId(body.customer) === customerId && renewalStopped(body);
  const request = () => stripe(env, path, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'cancel_at_period_end=true' });
  let res = await request();
  if (res.ok) return confirmed(await res.json());
  // Stripe refuses this flag (400) while a schedule manages the subscription.
  // Releasing keeps the subscription exactly as it is now and only drops the
  // scheduled future change, which a deletion request makes moot. An outage
  // or a rate limit is not such a refusal and releases nothing.
  const schedule = objectId(sub.schedule);
  if (schedule && res.status === 400) {
    const released = await stripe(env, `/subscription_schedules/${encodeURIComponent(schedule)}/release`, { method: 'POST' });
    if (released.ok && (await released.json())?.id === schedule) {
      res = await request();
      if (res.ok) return confirmed(await res.json());
    }
  }
  // A concurrent run may have settled it: accept only what a fresh read proves.
  const read = await stripe(env, path);
  if (!read.ok) return false;
  const current = await read.json();
  return current?.id === sub.id && objectId(current.customer) === customerId && (terminal.has(current.status) || renewalStopped(current));
}
