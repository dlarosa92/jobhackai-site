import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settleCheckoutAfterDeletionRequest, LateCheckoutRetry } from '../account-deletion-refund.js';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { makeEnv, makeEvent, stubStripeFetch } from './billing-test-helper.mjs';

// Owner decision O10 (2026-12-09): a payment that completes after its owner
// asked for deletion is refunded in full, exactly once, and the subscription it
// started is canceled. Earlier purchases are never refunded, and nothing that
// cannot be proven to be the owner's is touched.

const REQUESTED = '2026-12-09 10:00:00';
const requestedSeconds = Date.parse('2026-12-09T10:00:00Z') / 1000;

function setup(t, { origin = 'user_request', createdAt = REQUESTED } = {}) {
  const db = sqliteD1(); t.after(() => db.close());
  const sql = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');
  db.exec(sql('schema.sql'));
  db.exec(sql('migrations/028_account_deletion_recovery.sql'));
  db.exec("INSERT INTO users(id,auth_id,email,plan,stripe_customer_id) VALUES(1,'owner','owner@example.test','free','cus_owner')");
  if (origin) {
    db.prepare("INSERT INTO account_deletion_admissions(id,auth_id,origin,created_at,updated_at) VALUES('adm','owner',?,?,?)")
      .bind(origin, createdAt, createdAt).run();
  }
  const env = makeEnv({ DB: db, ENVIRONMENT: 'qa', STRIPE_SECRET_KEY: 'sk_test_fixture' });
  const s = {
    customers: { cus_owner: { id: 'cus_owner', object: 'customer', metadata: { firebaseUid: 'owner' } } },
    subs: { sub_late: { id: 'sub_late', customer: 'cus_owner', status: 'active', created: requestedSeconds + 60, metadata: { firebaseUid: 'owner', environment: 'qa' } } },
    invoices: { in_first: { id: 'in_first', customer: 'cus_owner', status: 'paid', amount_paid: 3900 } },
    invoicePayments: [{ invoice: 'in_first', status: 'paid', is_default: true, payment: { type: 'payment_intent', payment_intent: 'pi_sub' } }],
    pis: {
      pi_pack: { id: 'pi_pack', customer: 'cus_owner', status: 'succeeded', amount_received: 3900 },
      pi_sub: { id: 'pi_sub', customer: 'cus_owner', status: 'succeeded', amount_received: 3900 }
    },
    refunds: [],
    // The first answer to each idempotency key, which Stripe replays.
    answers: {},
    // The status a new refund starts with.
    refundStatus: 'succeeded',
    writes: [],
    // 'throw' (no answer), 'lost' (made, answer lost), 'server', or an error code for a 400
    refundFails: null,
    cancelFails: false
  };
  const stub = stubStripeFetch([
    { match: u => u.includes('/v1/customers/'), reply: u => {
      const c = s.customers[decodeURIComponent(u.split('/v1/customers/')[1])];
      return c ? { json: c } : { status: 404, json: { error: { type: 'invalid_request_error' } } };
    } },
    { match: u => u.includes('/v1/subscriptions/'), reply: (u, init) => {
      const sub = s.subs[decodeURIComponent(u.split('/v1/subscriptions/')[1])];
      if (!sub) return { status: 404, json: { error: { type: 'invalid_request_error' } } };
      if (init.method === 'DELETE') {
        s.writes.push('cancel:' + sub.id);
        if (s.cancelFails) return { status: 500, json: { error: { message: 'private diagnostic' } } };
        sub.status = 'canceled';
      }
      return { json: sub };
    } },
    { match: u => u.includes('/v1/invoice_payments?'), reply: u => {
      assert.match(u, /invoice=in_first/);
      return { json: { data: s.invoicePayments, has_more: false } };
    } },
    { match: u => u.includes('/v1/invoices/'), reply: (u, init) => {
      assert.equal(new Headers(init.headers).get('Stripe-Version'), '2025-03-31.basil');
      const inv = s.invoices[decodeURIComponent(u.split('/v1/invoices/')[1])];
      return inv ? { json: inv } : { status: 404, json: { error: { type: 'invalid_request_error' } } };
    } },
    { match: u => u.includes('/v1/payment_intents/'), reply: u => {
      const pi = s.pis[decodeURIComponent(u.split('/v1/payment_intents/')[1])];
      return pi ? { json: pi } : { status: 404, json: { error: { type: 'invalid_request_error' } } };
    } },
    { match: u => u.includes('/v1/refunds/'), reply: u => {
      const refund = s.refunds.find(r => r.id === decodeURIComponent(u.split('/v1/refunds/')[1]));
      return refund ? { json: refund } : { status: 404, json: { error: { type: 'invalid_request_error' } } };
    } },
    { match: u => u.includes('/v1/refunds?'), reply: u => {
      const pi = new URL(u).searchParams.get('payment_intent');
      return { json: { data: s.refunds.filter(r => r.payment_intent === pi), has_more: false } };
    } },
    { match: (u, init) => u.endsWith('/v1/refunds') && init.method === 'POST', reply: (u, init) => {
      const body = new URLSearchParams(String(init.body));
      const key = new Headers(init.headers).get('Idempotency-Key');
      s.writes.push('refund:' + body.get('payment_intent') + ':' + body.get('amount'));
      if (s.refundFails === 'throw') throw new TypeError('network');
      if (s.refundFails === 'server') return { status: 500, json: { error: { message: 'private diagnostic' } } };
      if (s.refundFails && s.refundFails !== 'lost') return { status: 400, json: { error: { code: s.refundFails } } };
      // Stripe answers a repeated key with its first answer, as it was then.
      if (!s.answers[key]) {
        const refund = { id: 're_' + s.refunds.length, object: 'refund', key, payment_intent: body.get('payment_intent'),
          amount: Number(body.get('amount')), status: s.refundStatus, reason: body.get('reason'),
          metadata: { purpose: body.get('metadata[purpose]'), environment: body.get('metadata[environment]') } };
        s.refunds.push(refund);
        // answerSays: an answer that no longer matches the refund's state.
        s.answers[key] = { ...refund, ...(s.answerSays ? { status: s.answerSays } : {}) };
      }
      if (s.refundFails === 'lost') throw new TypeError('answer lost');
      return { json: s.answers[key] };
    } }
  ]);
  t.after(() => stub.restore());
  const pack = (over = {}) => ({ id: 'cs_pack', object: 'checkout.session', customer: 'cus_owner', mode: 'payment', status: 'complete',
    payment_status: 'paid', payment_intent: 'pi_pack', client_reference_id: 'owner', metadata: { firebaseUid: 'owner', environment: 'qa', plan: 'pack' }, ...over });
  const subscription = (over = {}) => ({ id: 'cs_sub', object: 'checkout.session', customer: 'cus_owner', mode: 'subscription', status: 'complete',
    payment_status: 'paid', payment_intent: null, subscription: 'sub_late', invoice: 'in_first',
    metadata: { firebaseUid: 'owner', environment: 'qa', plan: 'monthly' }, ...over });
  const after = (session, seconds = 60) => ({ event: makeEvent('checkout.session.completed', session, { livemode: false, created: requestedSeconds + seconds }), session });
  const settle = ({ event, session }, uid = 'owner') => settleCheckoutAfterDeletionRequest(env, { uid, event, session });
  return { db, env, s, stub, pack, subscription, after, settle };
}

test('a pack paid after the request is refunded in full once; a repeated event refunds nothing more', async t => {
  const f = setup(t);
  const run = f.after(f.pack());
  assert.deepEqual(await f.settle(run), { status: 'settled', refunded: 3900, canceled: 0 });
  assert.deepEqual(f.s.writes, ['refund:pi_pack:3900']);
  assert.equal(f.s.refunds[0].reason, 'requested_by_customer');
  assert.equal(f.s.refunds[0].metadata.purpose, 'account_deletion_after_request');
  assert.equal(f.s.refunds[0].metadata.environment, 'qa', 'stamped, so the other environment leaves its events alone');
  assert.match(f.s.refunds[0].key, /^account-deletion-refund-pi_pack-3900$/);
  // Stripe delivers the same event again, and the async success event follows:
  // both find the refund made and add none.
  assert.deepEqual(await f.settle(run), { status: 'settled', refunded: 3900, canceled: 0 });
  assert.deepEqual(await f.settle(f.after(f.pack(), 90)), { status: 'settled', refunded: 3900, canceled: 0 });
  assert.deepEqual(f.s.writes, ['refund:pi_pack:3900'], 'one refund in all');
});

test('a subscription started after the request is canceled first, then its first payment is refunded once', async t => {
  const f = setup(t);
  const run = f.after(f.subscription());
  assert.deepEqual(await f.settle(run), { status: 'settled', refunded: 3900, canceled: 1 });
  assert.deepEqual(f.s.writes, ['cancel:sub_late', 'refund:pi_sub:3900'], 'canceled immediately, before the refund');
  assert.equal(f.s.subs.sub_late.status, 'canceled');
  assert.deepEqual(await f.settle(run), { status: 'settled', refunded: 3900, canceled: 0 });
  assert.equal(f.s.writes.length, 2);
});

test('a purchase completed before the request, and accounts with no request of the owner, are never refunded', async t => {
  const earlier = setup(t);
  assert.deepEqual(await earlier.settle(earlier.after(earlier.pack(), -1)), { status: 'not_applicable' });
  assert.deepEqual(await earlier.settle(earlier.after(earlier.subscription(), -3600)), { status: 'not_applicable' });
  // The request second itself counts as after the request.
  assert.equal((await earlier.settle(earlier.after(earlier.pack(), 0))).status, 'settled');
  // A deletion for inactivity refunds nothing: an operator is asked, and a
  // retry grants as usual if that deletion is called off. An earlier purchase
  // stays untouched there too. An older deletion that left only a tombstone
  // has no known time: nothing is refunded and the webhook logs it.
  for (const [options, expected] of [
    [{ origin: 'inactivity' }, { status: 'review', reason: 'not_owner_request' }],
    [{ origin: null }, { status: 'not_applicable', reason: 'no_saved_request' }]
  ]) {
    const f = setup(t, options);
    assert.deepEqual(await f.settle(f.after(f.pack())), expected);
    assert.deepEqual(await f.settle(f.after(f.subscription())), expected);
    if (options.origin) assert.deepEqual(await f.settle(f.after(f.pack(), -1)), { status: 'not_applicable' });
    assert.equal(f.stub.calls.length, 0, 'no Stripe call at all');
  }
  assert.equal(earlier.stub.calls.filter(c => c.init.method && c.init.method !== 'GET').length, 1, 'only the payment after the request');
});

test('a subscription started before the request is never refunded when its delayed payment settles after it', async t => {
  const f = setup(t);
  f.s.subs.sub_late.created = requestedSeconds - 86400;
  // The session completed unpaid before the request; the debit settles days later.
  const late = { event: makeEvent('checkout.session.async_payment_succeeded', f.subscription(), { livemode: false, created: requestedSeconds + 3 * 86400 }), session: f.subscription() };
  assert.deepEqual(await f.settle(late), { status: 'not_applicable', reason: 'earlier_subscription' });
  assert.deepEqual(f.s.writes, [], 'not canceled, not refunded');
  // A subscription whose start cannot be read is not guessed.
  delete f.s.subs.sub_late.created;
  assert.deepEqual(await f.settle(late), { status: 'review', reason: 'subscription_unknown' });
  assert.deepEqual(f.s.writes, []);
});

test('a free start is canceled with nothing to refund; a payment still pending is left to its own event', async t => {
  const f = setup(t);
  assert.deepEqual(await f.settle(f.after(f.subscription({ payment_status: 'no_payment_required', invoice: null }))),
    { status: 'settled', refunded: 0, canceled: 1 });
  assert.deepEqual(f.s.writes, ['cancel:sub_late']);
  const g = setup(t);
  assert.deepEqual(await g.settle(g.after(g.pack({ payment_status: 'unpaid' }))), { status: 'not_applicable' });
  assert.equal(g.stub.calls.length, 0);
});

test('a lost or failed refund answer is retried and still refunds exactly once', async t => {
  for (const failure of ['throw', 'server', 'lost']) {
    const f = setup(t);
    f.s.refundFails = failure;
    await assert.rejects(f.settle(f.after(f.pack())), LateCheckoutRetry, failure);
    f.s.refundFails = null;
    const second = await f.settle(f.after(f.pack()));
    assert.equal(second.status, 'settled', failure);
    assert.equal(f.s.refunds.length, 1, failure + ': one refund');
    assert.equal(f.s.refunds[0].amount, 3900);
    assert.equal(second.refunded, 3900, failure);
  }
  // Refused because it is already refunded: counted on the next try.
  const g = setup(t);
  g.s.refundFails = 'charge_already_refunded';
  await assert.rejects(g.settle(g.after(g.pack())), LateCheckoutRetry);
});

test('a pending refund is settled only once it succeeds, and one that fails is never reported as settled', async t => {
  // Pending: tried again with the next delivery, with no second refund.
  const f = setup(t);
  f.s.refundStatus = 'pending';
  await assert.rejects(f.settle(f.after(f.pack())), LateCheckoutRetry);
  await assert.rejects(f.settle(f.after(f.pack())), LateCheckoutRetry);
  f.s.refunds[0].status = 'succeeded';
  assert.deepEqual(await f.settle(f.after(f.pack())), { status: 'settled', refunded: 3900, canceled: 0 });
  assert.deepEqual(f.s.writes, ['refund:pi_pack:3900']);
  // The answer is lost while the refund is pending, and it fails before the
  // event comes again: Stripe would replay the old pending answer to the same
  // key, so no second refund is made and an operator is asked instead.
  for (const lost of [true, false]) {
    const g = setup(t);
    g.s.refundStatus = 'pending';
    g.s.refundFails = lost ? 'lost' : null;
    await assert.rejects(g.settle(g.after(g.pack())), LateCheckoutRetry);
    g.s.refundFails = null;
    g.s.refunds[0].status = 'failed';
    assert.deepEqual(await g.settle(g.after(g.pack())), { status: 'review', reason: 'refund_failed' });
    assert.deepEqual(g.s.writes, ['refund:pi_pack:3900'], 'never refunded twice, never reported settled');
  }
  // An answer is not trusted (it can be a replay): the refund's current state
  // is read, so a refund still pending is not reported settled.
  const h = setup(t);
  h.s.refundStatus = 'pending';
  h.s.answerSays = 'succeeded';
  await assert.rejects(h.settle(h.after(h.pack())), LateCheckoutRetry);
  h.s.refunds[0].status = 'canceled';
  assert.deepEqual(await h.settle(h.after(h.pack())), { status: 'review', reason: 'refund_failed' });
  assert.deepEqual(h.s.writes, ['refund:pi_pack:3900']);
  // A refund that needs the customer goes to an operator.
  const k = setup(t);
  k.s.refundStatus = 'requires_action';
  assert.deepEqual(await k.settle(k.after(k.pack())), { status: 'review', reason: 'refund_action_required' });
  assert.deepEqual(k.s.writes, ['refund:pi_pack:3900']);
});

test('a refund Stripe refuses, or a payment in an unexpected state, goes to operator review', async t => {
  const f = setup(t);
  f.s.refundFails = 'charge_disputed';
  assert.deepEqual(await f.settle(f.after(f.pack())), { status: 'review', reason: 'refund_refused' });
  const g = setup(t);
  g.s.pis.pi_pack.status = 'processing';
  await assert.rejects(g.settle(g.after(g.pack())), LateCheckoutRetry, 'a processing payment is tried again later');
  g.s.pis.pi_pack.status = 'requires_payment_method';
  assert.deepEqual(await g.settle(g.after(g.pack())), { status: 'review', reason: 'payment_state' });
  assert.deepEqual(g.s.writes, []);
});

test('an earlier partial refund is counted and only the rest is refunded', async t => {
  const f = setup(t);
  f.s.refunds.push({ id: 're_old', payment_intent: 'pi_pack', amount: 900, status: 'succeeded' },
    { id: 're_failed', payment_intent: 'pi_pack', amount: 3900, status: 'failed' });
  assert.deepEqual(await f.settle(f.after(f.pack())), { status: 'settled', refunded: 3000, canceled: 0 });
  assert.deepEqual(f.s.writes, ['refund:pi_pack:3000']);
});

test('a failed cancellation refunds nothing until the subscription is confirmed canceled', async t => {
  const f = setup(t);
  f.s.cancelFails = true;
  await assert.rejects(f.settle(f.after(f.subscription())), LateCheckoutRetry);
  assert.deepEqual(f.s.writes, ['cancel:sub_late']);
  f.s.cancelFails = false;
  assert.deepEqual(await f.settle(f.after(f.subscription())), { status: 'settled', refunded: 3900, canceled: 1 });
  assert.deepEqual(f.s.writes, ['cancel:sub_late', 'cancel:sub_late', 'refund:pi_sub:3900']);
});

test('nothing that cannot be proven to be the owner\'s is canceled or refunded', async t => {
  const cases = [
    ['another account\'s session', f => f.pack({ metadata: { firebaseUid: 'someone-else', environment: 'qa' } }), 'session_ownership'],
    ['a session of another reference', f => f.pack({ client_reference_id: 'someone-else' }), 'session_ownership'],
    ['a session of the dev environment', f => f.pack({ metadata: { firebaseUid: 'owner', environment: 'dev' } }), 'session_ownership'],
    ['an unstamped session', f => f.pack({ metadata: { firebaseUid: 'owner' } }), 'session_ownership'],
    ['a session not complete', f => f.pack({ status: 'open' }), 'session_state'],
    ['a setup session', f => f.pack({ mode: 'setup' }), 'session_state'],
    ['a customer of another account', f => { f.s.customers.cus_owner.metadata.firebaseUid = 'someone-else'; return f.pack(); }, 'customer_ownership'],
    ['a deleted customer', f => { f.s.customers.cus_owner.deleted = true; return f.pack(); }, 'customer_ownership'],
    ['a customer another user row holds', f => {
      f.db.exec("INSERT INTO users(id,auth_id,email,plan,stripe_customer_id) VALUES(2,'other','other@example.test','free','cus_owner')");
      return f.pack();
    }, 'customer_ownership'],
    ['a payment of another customer', f => { f.s.pis.pi_pack.customer = 'cus_other'; return f.pack(); }, 'payment_ownership'],
    ['a pack with no payment', f => f.pack({ payment_intent: null }), 'payment_unknown'],
    ['a subscription of another account', f => { f.s.subs.sub_late.metadata.firebaseUid = 'someone-else'; return f.subscription(); }, 'subscription_ownership'],
    ['a subscription of the dev environment', f => { f.s.subs.sub_late.metadata.environment = 'dev'; return f.subscription(); }, 'subscription_ownership'],
    ['a subscription of another customer', f => { f.s.subs.sub_late.customer = 'cus_other'; return f.subscription(); }, 'subscription_ownership']
  ];
  for (const [name, make, reason] of cases) {
    const f = setup(t);
    assert.deepEqual(await f.settle(f.after(make(f))), { status: 'review', reason }, name);
    assert.deepEqual(f.s.writes, [], name + ': nothing written');
  }
});

test('a subscription payment made outside a payment intent is canceled but left to an operator, not refunded', async t => {
  const f = setup(t);
  f.s.invoicePayments = [{ invoice: 'in_first', status: 'paid', is_default: true, payment: { type: 'out_of_band_payment' } }];
  assert.deepEqual(await f.settle(f.after(f.subscription())), { status: 'review', reason: 'payment_unknown' });
  assert.deepEqual(f.s.writes, ['cancel:sub_late']);
  const g = setup(t);
  g.s.invoices.in_first.status = 'open';
  assert.deepEqual(await g.settle(g.after(g.subscription())), { status: 'review', reason: 'payment_unknown' });
});

test('an outage while reading is retried, never treated as nothing to refund', async t => {
  const f = setup(t);
  f.stub.restore();
  const failing = stubStripeFetch([{ match: () => true, reply: () => ({ status: 503, json: { error: { message: 'private diagnostic' } } }) }]);
  t.after(() => failing.restore());
  await assert.rejects(f.settle(f.after(f.pack())), LateCheckoutRetry);
});
