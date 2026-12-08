// An upgrade whose charge did not complete at once stays pending in Stripe
// (payment_behavior=pending_if_incomplete). When the customer later pays the
// invoice on Stripe's page, the only thing the app hears is the webhook. That
// moment must do what a direct successful upgrade does: grant the plan and
// cancel any other subscription the customer still has, and nothing else may
// trigger that cancellation.
// Run: node --test app/functions/_lib/__tests__/stripe-webhook-deferred-upgrade.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../../api/stripe-webhook.js';
import { pendingUpdateApplied } from '../billing-ownership.js';
import { cacheCustomerId } from '../billing-utils.js';
import {
  createFakeD1, createFakeKV, makeEnv, makeEvent, makeSubscription,
  postWebhook, stubStripeFetch
} from './billing-test-helper.mjs';

// The webhook logs every step; keep that out of the test runner's output channel.
for (const level of ['log', 'warn', 'error']) console[level] = () => {};

const START = 1755000000, END = 1757592000;
const devEnv = (over = {}) => makeEnv({
  ENVIRONMENT: 'dev', STRIPE_SECRET_KEY: 'sk_test_fake_suite_key', FRONTEND_URL: 'https://dev.jobhackai.io',
  GA4_MEASUREMENT_ID: 'G-TEST', GA4_API_SECRET: 's', ...over
});
const user = (over = {}) => ({
  id: 1, auth_id: 'uid_D', email: 'd@example.com', plan: 'weekly',
  stripe_customer_id: 'cus_D', stripe_subscription_id: 'sub_up', subscription_status: 'active',
  trial_ends_at: null, current_period_start: null, current_period_end: null,
  cancel_at: null, scheduled_plan: null, scheduled_at: null,
  has_ever_paid: 1, plan_updated_at: '2020-01-01T00:00:00.000Z',
  voice_sessions_remaining: 0, free_session_used: 0, pack_expires_at: null, ...over
});
const sub = (id, priceId, over = {}) => makeSubscription({
  id, customer: 'cus_D', priceId, metadata: { firebaseUid: 'uid_D' }, itemPeriodStart: START, itemPeriodEnd: END, ...over
});
const pendingMonthly = { expires_at: START + 82800, subscription_items: [{ id: 'si_1', price: { id: 'price_monthly_test' } }], trial_end: null };
const weeklyItems = { data: [{ id: 'si_1', price: { id: 'price_weekly_test' } }] };

// Runs one subscription.updated event through the shipped webhook against a
// fixture Stripe that holds `live` as the customer's subscriptions.
async function deliver({ object, previous, live, users = [user()], deleteStatus = 200, created, before }) {
  const db = createFakeD1({ users });
  const env = devEnv({ DB: db, JOBHACKAI_KV: createFakeKV() });
  const deleted = [], lists = [];
  const stub = stubStripeFetch([
    { match: (u, init) => u.includes('/v1/subscriptions/') && (init?.method || 'GET') === 'DELETE',
      reply: (u) => { deleted.push(u.split('/v1/subscriptions/')[1]); return { status: deleteStatus, json: deleteStatus === 200 ? { status: 'canceled' } : { error: { message: 'fixture' } } }; } },
    { match: (u) => u.includes('/v1/subscriptions?customer=cus_D'), reply: () => { lists.push(1); return { json: { data: live } }; } },
    { match: '/v1/customers/cus_D', reply: { json: { id: 'cus_D', email: 'd@example.com', metadata: { firebaseUid: 'uid_D' } } } }
  ]);
  const event = makeEvent('customer.subscription.updated', object, { livemode: false, created });
  if (previous) event.data.previous_attributes = previous;
  let res;
  try {
    if (before) await before(env, db);
    res = await postWebhook(onRequest, env, event);
  } finally { stub.restore(); }
  return { res, row: db.usersByAuthId('uid_D'), deleted, lists, ledger: db.ledgerRow(event.id) };
}

test('a deferred upgrade paid on Stripe grants the plan and cancels the other subscriptions', async () => {
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  const r = await deliver({
    object: upgraded,
    previous: { pending_update: pendingMonthly, items: weeklyItems },
    live: [upgraded, sub('sub_dup', 'price_weekly_test'), sub('sub_dup2', 'price_weekly_test', { status: 'past_due' }), sub('sub_old', 'price_weekly_test', { status: 'canceled' })]
  });
  assert.equal(r.res.status, 200);
  assert.equal(r.row.plan, 'monthly');
  assert.equal(r.row.stripe_subscription_id, 'sub_up');
  assert.deepEqual(r.deleted.sort(), ['sub_dup', 'sub_dup2'], 'every other entitled subscription is cancelled; the upgraded one and ended ones are not');
  assert.equal(r.ledger?.status, 'processed');
});

test('a single subscription needs no cancellation', async () => {
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  const r = await deliver({ object: upgraded, previous: { pending_update: pendingMonthly, items: weeklyItems }, live: [upgraded] });
  assert.equal(r.row.plan, 'monthly');
  assert.deepEqual(r.deleted, []);
});

test('while the upgrade is still pending nothing is granted and nothing is cancelled', async () => {
  const stillWeekly = sub('sub_up', 'price_weekly_test', { extra: { pending_update: pendingMonthly } });
  const r = await deliver({ object: stillWeekly, previous: { pending_update: null }, live: [stillWeekly, sub('sub_dup', 'price_weekly_test')] });
  assert.equal(r.res.status, 200);
  assert.equal(r.row.plan, 'weekly');
  assert.deepEqual(r.deleted, []);
  assert.equal(r.lists.length, 0, 'the customer\'s subscriptions are not even listed');
});

test('an expired pending upgrade cancels nothing', async () => {
  const stillWeekly = sub('sub_up', 'price_weekly_test', { extra: { pending_update: null } });
  const r = await deliver({ object: stillWeekly, previous: { pending_update: pendingMonthly }, live: [stillWeekly, sub('sub_dup', 'price_weekly_test')] });
  assert.equal(r.row.plan, 'weekly');
  assert.deepEqual(r.deleted, []);
  assert.equal(r.lists.length, 0);
});

test('an ordinary plan change with no pending update behind it cancels nothing', async () => {
  const changed = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  for (const previous of [{ items: weeklyItems }, undefined, { pending_update: null, items: weeklyItems }]) {
    const r = await deliver({ object: changed, previous, live: [changed, sub('sub_dup', 'price_weekly_test')] });
    assert.equal(r.row.plan, 'monthly');
    assert.deepEqual(r.deleted, []);
    assert.equal(r.lists.length, 0);
  }
});

test('cancellation acts on what Stripe shows now, not on the event alone', async () => {
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  const previous = { pending_update: pendingMonthly, items: weeklyItems };
  const dup = sub('sub_dup', 'price_weekly_test');
  const cases = {
    'the upgraded subscription is gone': [dup],
    'it is no longer active': [sub('sub_up', 'price_monthly_test', { status: 'past_due' }), dup],
    'it has a new pending change': [sub('sub_up', 'price_monthly_test', { extra: { pending_update: pendingMonthly } }), dup],
    'it is on another price': [sub('sub_up', 'price_weekly_test'), dup],
    'another subscription ranks higher': [upgraded, sub('sub_high', 'price_premium_test')]
  };
  for (const [name, live] of Object.entries(cases)) {
    const r = await deliver({ object: upgraded, previous, live });
    assert.equal(r.res.status, 200, name);
    assert.deepEqual(r.deleted, [], name);
  }
});

test('a failed cancellation or an unreadable list never blocks the paid upgrade', async () => {
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  const previous = { pending_update: pendingMonthly, items: weeklyItems };
  const r = await deliver({ object: upgraded, previous, live: [upgraded, sub('sub_dup', 'price_weekly_test')], deleteStatus: 500 });
  assert.equal(r.res.status, 200);
  assert.equal(r.row.plan, 'monthly');
  assert.deepEqual(r.deleted, ['sub_dup'], 'it was attempted once');
  assert.equal(r.ledger?.status, 'processed');
  const broken = await deliver({ object: upgraded, previous, live: null });
  assert.equal(broken.res.status, 200);
  assert.equal(broken.row.plan, 'monthly');
  assert.deepEqual(broken.deleted, []);
});

test('an event older than the stored plan state cancels nothing', async () => {
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  const r = await deliver({
    object: upgraded, previous: { pending_update: pendingMonthly, items: weeklyItems },
    live: [upgraded, sub('sub_dup', 'price_weekly_test')],
    users: [user({ plan_updated_at: '2030-01-01T00:00:00.000Z' })], created: START
  });
  assert.equal(r.res.status, 200);
  assert.equal(r.row.plan, 'weekly', 'the stale event does not change the plan');
  assert.deepEqual(r.deleted, []);
});

test('choosing the plan again while the paid upgrade is on its way does not make the webhook skip it', async () => {
  // Every click on a plan caches the customer id. The event of the paid
  // upgrade was created before that click (here five seconds) and is
  // processed after it, so a timestamp moved by the click would outrank it.
  const upgraded = sub('sub_up', 'price_monthly_test', { extra: { pending_update: null } });
  let stampAfterClick, customerAfterClick;
  const r = await deliver({
    object: upgraded,
    previous: { pending_update: pendingMonthly, items: weeklyItems },
    live: [upgraded, sub('sub_dup', 'price_weekly_test')],
    users: [user({ stripe_customer_id: null })],
    created: Math.floor(Date.now() / 1000) - 5,
    before: async (env, db) => {
      await cacheCustomerId(env, 'uid_D', 'cus_D');
      ({ plan_updated_at: stampAfterClick, stripe_customer_id: customerAfterClick } = db.usersByAuthId('uid_D'));
    }
  });
  assert.equal(customerAfterClick, 'cus_D', 'the customer id is still cached');
  assert.equal(stampAfterClick, '2020-01-01T00:00:00.000Z', 'caching the customer id is not a plan change');
  assert.equal(r.res.status, 200);
  assert.equal(r.row.plan, 'monthly', 'the paid upgrade is granted');
  assert.deepEqual(r.deleted, ['sub_dup']);
});

test('a pending trial end counts as applied only when the trial is over', () => {
  const ev = (object, previous) => ({ type: 'customer.subscription.updated', data: { object, previous_attributes: previous } });
  const trialEnd = { expires_at: 1, subscription_items: null, trial_end: 1 };
  assert.equal(pendingUpdateApplied(ev(sub('s', 'price_weekly_test', { extra: { pending_update: null } }), { pending_update: trialEnd, status: 'trialing' })), true);
  assert.equal(pendingUpdateApplied(ev(sub('s', 'price_weekly_test', { status: 'trialing', extra: { pending_update: null } }), { pending_update: trialEnd })), false);
  assert.equal(pendingUpdateApplied(ev(sub('s', 'price_weekly_test', { extra: { pending_update: null } }), { pending_update: trialEnd })), false);
  for (const bad of [null, undefined, {}, { data: {} }, { data: { object: null, previous_attributes: { pending_update: trialEnd } } }]) {
    assert.equal(pendingUpdateApplied(bad), false);
  }
});

// ----- The failed invoice of a pending upgrade -----
// Sends one invoice.payment_failed event; `subscription` is what Stripe
// returns for the invoice's subscription. Reports whether an email was sent.
async function failInvoice({ subscription, billingReason, row = user({ plan: 'trial', subscription_status: 'trialing' }) }) {
  const db = createFakeD1({ users: [row] });
  const env = devEnv({ DB: db, JOBHACKAI_KV: createFakeKV(), RESEND_API_KEY: 're_fixture' });
  const emails = [];
  const stub = stubStripeFetch([
    { match: (u) => u.includes('api.resend.com'), reply: (u, init) => { emails.push(JSON.parse(init.body).subject); return { json: { id: 'email_fixture' } }; } },
    { match: '/v1/subscriptions/sub_up', reply: { json: subscription } },
    { match: '/v1/customers/cus_D', reply: { json: { id: 'cus_D', email: 'd@example.com', metadata: { firebaseUid: 'uid_D' } } } }
  ]);
  const invoice = { id: 'in_failed', object: 'invoice', customer: 'cus_D', subscription: 'sub_up', billing_reason: billingReason };
  const event = makeEvent('invoice.payment_failed', invoice, { livemode: false });
  let res;
  try { res = await postWebhook(onRequest, env, event); } finally { stub.restore(); }
  return { res, row: db.usersByAuthId('uid_D'), emails, ledger: db.ledgerRow(event.id) };
}
const pendingTrialEnd = { expires_at: START + 82800, subscription_items: null, trial_end: START };

test('a declined trial upgrade sends no "past due" email and leaves the trial as it is', async () => {
  const trial = sub('sub_up', 'price_weekly_test', { status: 'trialing', trialEnd: END, metadata: { firebaseUid: 'uid_D', original_plan: 'trial' }, extra: { pending_update: pendingTrialEnd, latest_invoice: 'in_failed' } });
  const r = await failInvoice({ subscription: trial, billingReason: 'subscription_update' });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.emails, []);
  assert.equal(r.row.plan, 'trial'); assert.equal(r.row.subscription_status, 'trialing');
  assert.equal(r.ledger?.status, 'processed');
});

test('a declined upgrade of a past due subscription sends no second warning either', async () => {
  const pastDue = sub('sub_up', 'price_weekly_test', { status: 'past_due', extra: { pending_update: pendingMonthly, latest_invoice: { id: 'in_failed', status: 'open' } } });
  const r = await failInvoice({ subscription: pastDue, billingReason: 'subscription_update', row: user({ subscription_status: 'past_due' }) });
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.emails, []);
});

test('a failed renewal is still recorded and still emailed, pending update or not', async () => {
  for (const extra of [{}, { pending_update: pendingMonthly }, { pending_update: pendingMonthly, latest_invoice: 'in_failed' }]) {
    const pastDue = sub('sub_up', 'price_weekly_test', { status: 'past_due', extra });
    const r = await failInvoice({ subscription: pastDue, billingReason: 'subscription_cycle', row: user() });
    assert.equal(r.res.status, 200);
    assert.equal(r.row.subscription_status, 'past_due');
    assert.equal(r.emails.length, 1);
  }
  // A failed charge with no pending update behind it keeps today's behaviour.
  const plain = await failInvoice({ subscription: sub('sub_up', 'price_weekly_test', { status: 'past_due' }), billingReason: 'subscription_update', row: user() });
  assert.equal(plain.emails.length, 1);
});

test('only the pending upgrade\'s own invoice is skipped: another failed invoice is still recorded and emailed', async () => {
  // The subscription has a pending upgrade (latest invoice in_pending), and a
  // different, older invoice fails: that one is a real failed payment.
  for (const latest of ['in_pending', { id: 'in_pending', status: 'open' }, null, undefined]) {
    const pastDue = sub('sub_up', 'price_weekly_test', { status: 'past_due', extra: { pending_update: pendingMonthly, latest_invoice: latest } });
    const r = await failInvoice({ subscription: pastDue, billingReason: 'subscription_update', row: user() });
    assert.equal(r.res.status, 200);
    assert.equal(r.row.subscription_status, 'past_due', JSON.stringify(latest));
    assert.equal(r.emails.length, 1, JSON.stringify(latest));
  }
});

test('a failed upgrade charge during a trial never says "past due", even after the pending upgrade expired', async () => {
  // Processed late: the pending update is gone, the trial simply continues.
  for (const billingReason of ['subscription_update', 'manual']) {
    const trial = sub('sub_up', 'price_weekly_test', { status: 'trialing', trialEnd: END, metadata: { firebaseUid: 'uid_D', original_plan: 'trial' }, extra: { pending_update: null, latest_invoice: 'in_later' } });
    const r = await failInvoice({ subscription: trial, billingReason });
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.emails, [], billingReason);
    assert.equal(r.row.plan, 'trial'); assert.equal(r.row.subscription_status, 'trialing');
    assert.equal(r.ledger?.status, 'processed');
  }
});
