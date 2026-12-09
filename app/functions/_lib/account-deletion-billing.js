import { stripe, kvCusKey } from './billing-utils.js';
import { assertNoCrossUserStripeIds } from './stripe-identity.js';
import { assertStripeKeyMatchesEnvironment, isForeignEnvironmentStamp, canonicalEnvironmentName, canonicalizeEnvironmentStamp } from './stripe-environment.js';

// Never remove the identity on an incomplete billing scan. A bounded scan may
// refuse an unusually large account; it must not treat truncation as success.
async function listAll(env, path, init) {
  const rows = [];
  const cursors = new Set();
  let cursor = '';
  for (let page = 0; page < 100; page++) {
    const res = await stripe(env, `${path}&limit=100${cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ''}`, init);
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
// Invoice reads and writes name their API version, so that the invoice and its
// payments have one known shape whatever the account's default version is.
const INVOICE_API = { headers: { 'Stripe-Version': '2025-03-31.basil' } };
const invoiceWrite = body => ({ method: 'POST',
  headers: { ...INVOICE_API.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, ...(body ? { body } : {}) });
// A payment that is waiting for the customer (a failed or declined charge, an
// authentication not completed) moves no money; voiding its invoice cancels
// it. One that is processing or authorized (requires_capture) may still move
// money and is never settled around.
const waitingPayment = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action']);

// Checkout expiration can race with payment completion. A successful POST alone
// is not a settlement proof: rescan sessions, payments and subscriptions before
// allowing the caller to remove identity. This still needs admission coordination
// at every writer; scans cannot prevent a new request after the final read.
async function inspectCheckouts(env, customer, uid, { allowOpen, invoicePayments = new Set() }) {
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
    // The waiting payment of an unpaid invoice that this deletion voids
    // (owner decision O9). Voiding the invoice cancels it.
    if (invoicePayments.has(payment.id) && waitingPayment.has(payment.status) &&
        !(payment.metadata?.firebaseUid && payment.metadata.firebaseUid !== uid) &&
        !isForeignEnvironmentStamp(env, payment.metadata?.environment)) continue;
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

const invoiceSubscription = invoice =>
  objectId(invoice?.parent?.subscription_details?.subscription) || objectId(invoice?.subscription) || null;
const invoiceStamp = invoice =>
  invoice?.parent?.subscription_details?.metadata?.environment ?? invoice?.subscription_details?.metadata?.environment ?? null;
// The owner its subscription was stamped with when the invoice was made, if any.
const invoiceOwner = invoice =>
  invoice?.parent?.subscription_details?.metadata?.firebaseUid ?? invoice?.subscription_details?.metadata?.firebaseUid ?? null;
// Dev and QA share one Stripe test account: an invoice is touched only when it
// carries this environment's stamp (from its subscription). Production also
// accepts legacy unstamped invoices, as it does subscriptions.
function invoiceEnvironmentProven(env, invoice) {
  const stamp = invoiceStamp(invoice);
  if (isForeignEnvironmentStamp(env, stamp)) return false;
  return canonicalEnvironmentName(env) === 'prod' || Boolean(canonicalizeEnvironmentStamp(stamp));
}

// A payment already applied to an invoice (partly paid) or one Stripe holds
// open on it other than through a PaymentIntent cannot be voided around.
async function waitingInvoicePayments(env, invoice) {
  if (!Number.isSafeInteger(invoice.amount_paid) || invoice.amount_paid < 0) throw new Error('Invalid billing invoice');
  if (invoice.amount_paid > 0) throw new Error('Invoice partially paid');
  const ids = new Set();
  const legacy = objectId(invoice.payment_intent);
  if (legacy) ids.add(legacy);
  for (const row of await listAll(env, `/invoice_payments?invoice=${encodeURIComponent(invoice.id)}`, INVOICE_API)) {
    if (!row?.id || objectId(row.invoice) !== invoice.id || !['open', 'paid', 'canceled'].includes(row.status)) {
      throw new Error('Invalid invoice payment');
    }
    if (row.status === 'paid') throw new Error('Invoice partially paid');
    if (row.status !== 'open') continue;
    // Voiding cancels only the default payment; Stripe refuses to void an
    // invoice with another open payment, so that one holds the deletion before
    // any write.
    const intent = row.payment?.type === 'payment_intent' && row.is_default === true ? objectId(row.payment.payment_intent) : null;
    if (!intent) throw new Error('Invoice payment requires reconciliation');
    ids.add(intent);
  }
  return ids;
}

// Every invoice and schedule of a customer. Without `settle` (inactivity
// cleanup, and any customer not proven to be the account's own) anything
// unpaid holds the deletion for reconciliation, as before. With `settle` (a
// deletion the owner asked for, a customer proven to be theirs: owner
// decision O9) an unpaid invoice is returned to be forgiven instead: open and
// uncollectible ones are voided, a draft is deleted, or, when it belongs to a
// subscription (Stripe keeps those), its automatic collection is turned off.
// `final` (the last scan) accepts nothing else unpaid. A future schedule
// still holds the deletion.
async function inspectObligations(env, customer, uid, { settle = false, final = false } = {}) {
  const unpaid = [];
  const invoicePayments = new Set();
  for (const invoice of await listAll(env, `/invoices?customer=${encodeURIComponent(customer.id)}`, INVOICE_API)) {
    if (!invoice?.id || objectId(invoice.customer) !== customer.id ||
        !['draft', 'open', 'paid', 'void', 'uncollectible'].includes(invoice.status)) {
      throw new Error('Invalid billing invoice');
    }
    if (['paid', 'void'].includes(invoice.status)) continue;
    // A subscription's draft (Stripe keeps those) whose automatic collection
    // is off is never finalized or charged: nothing is owed on it.
    if (settle && invoice.status === 'draft' && invoiceSubscription(invoice) && invoice.auto_advance === false) continue;
    if (!settle || final) throw new Error('Invoice requires reconciliation');
    if (!invoiceEnvironmentProven(env, invoice)) throw new Error('Invoice environment ownership unverified');
    // Stamped for another account (a cross link on this customer): never forgiven here.
    if (invoiceOwner(invoice) && invoiceOwner(invoice) !== uid) throw new Error('Invoice ownership conflict');
    if (invoice.status !== 'draft') for (const id of await waitingInvoicePayments(env, invoice)) invoicePayments.add(id);
    unpaid.push(invoice);
  }
  for (const schedule of await listAll(env, `/subscription_schedules?customer=${encodeURIComponent(customer.id)}`)) {
    if (!schedule?.id || objectId(schedule.customer) !== customer.id ||
        !['not_started', 'active', 'completed', 'released', 'canceled'].includes(schedule.status)) {
      throw new Error('Invalid billing schedule');
    }
    if (['not_started', 'active'].includes(schedule.status)) throw new Error('Subscription schedule requires reconciliation');
  }
  return { unpaid, invoicePayments };
}

// Forgive one unpaid invoice (owner decision O9). Each write is confirmed by
// its answer or, when the answer is lost or refused, by a fresh read; anything
// else holds the deletion with sign-in intact. No idempotency key: a refused
// void (for example while a payment is processing) must be retried for real.
async function settleInvoice(env, invoice, customerId) {
  const path = `/invoices/${encodeURIComponent(invoice.id)}`;
  const mine = body => body?.id === invoice.id && objectId(body.customer) === customerId;
  let kind, request, done;
  if (invoice.status === 'open' || invoice.status === 'uncollectible') {
    kind = 'voided';
    request = () => stripe(env, `${path}/void`, invoiceWrite());
    done = body => mine(body) && body.status === 'void';
  } else if (invoiceSubscription(invoice)) {
    kind = 'paused';
    request = () => stripe(env, path, invoiceWrite('auto_advance=false'));
    done = body => mine(body) && (['paid', 'void'].includes(body.status) || (body.status === 'draft' && body.auto_advance === false));
  } else {
    kind = 'deleted';
    request = () => stripe(env, path, { method: 'DELETE', headers: INVOICE_API.headers });
    done = body => body?.id === invoice.id && body.deleted === true;
  }
  let res;
  try { res = await request(); } catch (_) { res = null; }
  if (res?.ok && done(await res.json().catch(() => null))) return kind;
  const read = await stripe(env, path, INVOICE_API);
  if (kind === 'deleted' && read.status === 404) return kind;
  if (!read.ok) throw new Error('Invoice settlement unconfirmed');
  const current = await read.json();
  if (kind === 'voided' ? done(current) : (mine(current) && done(current))) return kind;
  throw new Error('Invoice settlement unconfirmed');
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
    const { invoicePayments } = await inspectObligations(env, customer, uid, { settle: allowCancellation && owner === uid });
    const sessions = await inspectCheckouts(env, customer, uid, { allowOpen: allowCancellation, invoicePayments });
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
 * before the caller removes Firebase access. Email alone is never ownership.
 * Only for a deletion the owner asked for: after its subscriptions are
 * canceled, the unpaid invoices of customers proven to be the owner's are
 * forgiven (owner decision O9; see inspectObligations). A payment that is
 * processing, an invoice not proven to be the owner's or a settle step that
 * cannot be confirmed holds the deletion with sign-in intact. */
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
    const { invoicePayments } = await inspectObligations(env, customer, uid, { settle: true });
    await inspectCheckouts(env, customer, uid, { allowOpen: false, invoicePayments });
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
  // Canceling a subscription leaves its unpaid invoices payable (Stripe only
  // turns automatic collection off). Read every owned customer afresh, check
  // again that no payment is processing and nothing still renews, and only
  // then forgive anything: a hold found on one customer forgives nothing on
  // another.
  const toSettle = [];
  for (const customer of ownedCustomers) {
    const { unpaid, invoicePayments } = await inspectObligations(env, customer, uid, { settle: true });
    await inspectCheckouts(env, customer, uid, { allowOpen: false, invoicePayments });
    if ((await inspectSubscriptions(env, customer, uid)).length) throw new Error('Billing cancellation remains unsettled');
    for (const invoice of unpaid) toSettle.push({ invoice, customerId: customer.id });
  }
  const settled = { voided: 0, deleted: 0, paused: 0 };
  for (const { invoice, customerId } of toSettle) settled[await settleInvoice(env, invoice, customerId)]++;
  // A timeout or an outstanding payment after cancellation is still a failure;
  // the caller must preserve sign-in and report possible partial cancellation.
  for (const customer of ownedCustomers) {
    await inspectCheckouts(env, customer, uid, { allowOpen: false });
    await inspectObligations(env, customer, uid, { settle: true, final: true });
    if ((await inspectSubscriptions(env, customer, uid)).length) throw new Error('Billing cancellation remains unsettled');
  }
  return { canceledSubscriptions: pending.size, expiredCheckouts: openCheckouts.size,
    voidedInvoices: settled.voided, deletedInvoices: settled.deleted, pausedInvoices: settled.paused };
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

// The account's mapped customers (D1 and the KV cache) and every customer
// sharing its stored or current address. Being found here is not ownership.
async function candidateCustomers(env, { uid, user, email }) {
  if (!assertStripeKeyMatchesEnvironment(env).ok) throw new Error('Billing environment configuration invalid');
  if (typeof env.JOBHACKAI_KV?.get !== 'function') throw new Error('Billing cache unavailable');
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
  return { mapped, customers };
}

/** Read only, for the deletion dialog: the unpaid amount a deletion the owner
 * asks for now would forgive (owner decision O9), by currency. Counts the open
 * and uncollectible invoices that the deletion would void: those of customers
 * stamped with this account and proven to be this environment's. Never writes.
 * Returns null when anything cannot be read, so the page says it is unknown. */
export async function previewUnpaidInvoicesForDeletion(env, { uid, user, email }) {
  try {
    const { customers } = await candidateCustomers(env, { uid, user, email });
    const totals = new Map();
    for (const customer of customers.values()) {
      if (customer.metadata?.firebaseUid !== uid) continue;
      for (const invoice of await listAll(env, `/invoices?customer=${encodeURIComponent(customer.id)}`, INVOICE_API)) {
        if (!invoice?.id || objectId(invoice.customer) !== customer.id) return null;
        if (!['open', 'uncollectible'].includes(invoice.status) || !invoiceEnvironmentProven(env, invoice)) continue;
        // Stamped for another account: the deletion would hold, not forgive it.
        if (invoiceOwner(invoice) && invoiceOwner(invoice) !== uid) return null;
        const amount = invoice.amount_remaining;
        const currency = String(invoice.currency || '').toLowerCase();
        if (!Number.isSafeInteger(amount) || amount < 0 || !/^[a-z]{3}$/.test(currency)) return null;
        if (amount > 0) totals.set(currency, (totals.get(currency) || 0) + amount);
      }
    }
    return [...totals].map(([currency, amountDue]) => ({ currency, amountDue }));
  } catch (_) {
    return null;
  }
}

/** Stop renewals for a saved, user requested deletion that cannot run yet.
 * This is deliberately much less than cancelBillingBeforeDeletion: it only
 * sets cancel at period end (releasing a scheduled plan change when Stripe
 * requires that first), turns off automatic collection of open invoices, and
 * closes (expires) the account's open checkouts, so that no new purchase can
 * start from one (owner decision O10). It never cancels a subscription, voids
 * an invoice, touches a payment, or writes to an object whose ownership by
 * this account is not proven. It is safe to repeat. The caller decides when
 * it may run; anything this cannot prove is reported, never guessed:
 * `unconfirmed` counts what a later try may settle (a failed write or read),
 * `unprovable` what no retry can (ownership or data that cannot be proven),
 * `collectionUnconfirmed` an open invoice whose automatic collection could
 * not be confirmed off (kept apart, so that renewal is not misreported),
 * `closedCheckouts` the checkouts confirmed closed (expired), and
 * `openCheckouts` those still open because closing them could not be
 * confirmed (a later try may). A checkout that completed before it could be
 * closed is neither: its billing event refunds it, so the owner is not told
 * that it was closed. */
export async function stopRenewalsWhileDeletionPending(env, { uid, user, email }) {
  const result = { stopped: 0, already: 0, unconfirmed: 0, unprovable: 0, openCheckouts: 0, closedCheckouts: 0, pausedInvoices: 0, collectionUnconfirmed: 0 };
  const { mapped, customers } = await candidateCustomers(env, { uid, user, email });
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
    // An open invoice is not collected while the deletion waits: its
    // automatic collection (Stripe's payment retries) is turned off. The
    // deletion itself voids it (owner decision O9). Only invoices proven to
    // be this environment's are written; a failed write is tried again.
    // Another environment's invoice is left alone; one with no stamp (dev and
    // QA) or stamped for another account is reported, never written.
    let open;
    try {
      open = await listAll(env, `/invoices?customer=${encodeURIComponent(customer.id)}&status=open`, INVOICE_API);
    } catch (_) {
      result.collectionUnconfirmed++;
      open = [];
    }
    for (const invoice of open) {
      if (!invoice?.id || objectId(invoice.customer) !== customer.id || invoice.status !== 'open' ||
          invoice.auto_advance === false || isForeignEnvironmentStamp(env, invoiceStamp(invoice))) continue;
      if (!invoiceEnvironmentProven(env, invoice) || (invoiceOwner(invoice) && invoiceOwner(invoice) !== uid)) {
        result.unprovable++; continue;
      }
      if (await pauseInvoiceCollection(env, invoice, customer.id)) result.pausedInvoices++;
      else result.collectionUnconfirmed++;
    }
    // An open checkout of the owner is closed at once, so that no payment can
    // start from it (owner decision O10). One that completes anyway, in a race
    // with this request, is refunded by the billing event that reports it
    // (account-deletion-refund.js). Only a checkout proven to be this
    // account's and this environment's is closed; another one is left alone.
    for (const session of await listAll(env, `/checkout/sessions?customer=${encodeURIComponent(customer.id)}&status=open`)) {
      const stamp = session?.metadata?.environment;
      if (!session?.id || session.status !== 'open' || objectId(session.customer) !== customer.id ||
          !['payment', 'subscription'].includes(session.mode) || session.metadata?.firebaseUid !== uid ||
          (session.client_reference_id && session.client_reference_id !== uid) || isForeignEnvironmentStamp(env, stamp) ||
          (canonicalEnvironmentName(env) !== 'prod' && !canonicalizeEnvironmentStamp(stamp))) continue;
      const closed = await closeCheckout(env, session, customer.id);
      if (closed === 'expired') result.closedCheckouts++;
      else if (closed !== 'complete') result.openCheckouts++;
    }
  }
  return result;
}

// Answers 'expired' or 'complete' as confirmed by the answer, or by a fresh
// read when the answer is lost or refused, and null when the checkout may
// still be open. A checkout that completed meanwhile is no longer open either:
// its billing event refunds it.
async function closeCheckout(env, session, customerId) {
  const path = `/checkout/sessions/${encodeURIComponent(session.id)}`;
  const closed = body => body?.id === session.id && objectId(body.customer) === customerId &&
    ['expired', 'complete'].includes(body.status) ? body.status : null;
  try {
    const res = await stripe(env, `${path}/expire`, { method: 'POST' });
    const answer = res.ok ? closed(await res.json().catch(() => null)) : null;
    if (answer) return answer;
  } catch (_) { /* settled by the read below */ }
  const read = await stripe(env, path).catch(() => null);
  return read?.ok ? closed(await read.json().catch(() => null)) : null;
}

async function pauseInvoiceCollection(env, invoice, customerId) {
  const path = `/invoices/${encodeURIComponent(invoice.id)}`;
  const confirmed = body => body?.id === invoice.id && objectId(body.customer) === customerId &&
    (body.auto_advance === false || body.status !== 'open');
  try {
    const res = await stripe(env, path, invoiceWrite('auto_advance=false'));
    if (res.ok && confirmed(await res.json().catch(() => null))) return true;
  } catch (_) { /* settled by the read below */ }
  const read = await stripe(env, path, INVOICE_API).catch(() => null);
  return Boolean(read?.ok) && confirmed(await read.json().catch(() => null));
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
