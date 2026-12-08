// An upgrade of an existing subscription must grant the new plan only when
// the prorated charge has succeeded. These tests run the shipped route and the
// shipped click handler; only auth, customer resolution, Stripe and the
// browser are fixture edges.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { accountOperationEnv } from '../account-operation-scope.js';
import { assertStripeKeyMatchesEnvironment, redactId } from '../stripe-environment.js';
import { readSubscriptionPeriod } from '../stripe-identity.js';
import { planToPrice, priceIdToPlan, planRank, pickBestSubscription, kvCusKey } from '../billing-utils.js';
import { buildUpgradeCheckoutSessionBody, selectSubscriptionsToCancel, ENTITLED_SUBSCRIPTION_STATUSES } from '../billing-ownership.js';

const root = new URL('../../../../', import.meta.url);
const clientSource = readFileSync(new URL('js/stripe-integration.js', root), 'utf8');
const clientFunction = clientSource.slice(clientSource.indexOf('async function upgradePlan('), clientSource.indexOf('\nwindow.upgradePlan ='));
const bannerFunction = clientSource.slice(clientSource.indexOf('function showUpgradeInfoBanner('), clientSource.indexOf('// -------- Shared upgrade confirmation'));
const routeSource = readFileSync(new URL('../../api/upgrade-plan.js', import.meta.url), 'utf8');
const quiet = { log() {}, warn() {}, error() {} };
const INVOICE_URL = 'https://invoice.stripe.com/i/acct_fixture/test_fixture_invoice';

function weeklySubscription(overrides = {}) {
  return { id: 'sub_owner', customer: 'cus_owner', status: 'active', metadata: { plan: 'weekly' },
    latest_invoice: 'in_first', pending_update: null,
    current_period_start: 1788000000, current_period_end: 1790600000,
    items: { data: [{ id: 'si_owner', price: { id: 'price_weekly' } }] }, ...overrides };
}
function applied(subscription, priceId = 'price_monthly') {
  return { ...subscription, status: 'active', pending_update: null,
    latest_invoice: { id: 'in_upgrade', status: 'paid', hosted_invoice_url: INVOICE_URL },
    items: { data: [{ id: 'si_owner', price: { id: priceId } }] } };
}
function pending(subscription, invoice = { id: 'in_upgrade', status: 'open', hosted_invoice_url: INVOICE_URL }) {
  // Stripe keeps the old price and status and reports the change as pending.
  return { ...subscription, latest_invoice: invoice,
    pending_update: { expires_at: 1788080000, subscription_items: [{ id: 'si_owner', price: { id: 'price_monthly' } }] } };
}

function routeHarness({ subscription = weeklySubscription(), others = [], answer, metadataAnswer = null, invoiceAnswer = null }) {
  const env = { ENVIRONMENT: 'qa', FIREBASE_PROJECT_ID: 'fixture', STRIPE_SECRET_KEY: 'sk_test_fixture',
    FRONTEND_URL: 'https://qa.jobhackai.io', STRIPE_PRICE_WEEKLY: 'price_weekly', STRIPE_PRICE_MONTHLY: 'price_monthly',
    STRIPE_PRICE_ESSENTIAL: 'price_essential', JOBHACKAI_KV: { get: async () => 'cus_owner', put: async () => {} } };
  const calls = [], planWrites = [], usageResets = [];
  const state = { subscription };
  const fixedTime = Date.parse('2026-12-08T12:00:00Z');
  class FixtureDate extends Date { constructor(...args) { super(...(args.length ? args : [fixedTime])); } static now() { return fixedTime; } }
  const ctx = vm.createContext({ console: quiet, Request, Response, URL, URLSearchParams, TextEncoder, Date: FixtureDate,
    crypto: { randomUUID: () => 'fixed-upgrade-attempt', subtle: webcrypto.subtle },
    accountOperationEnv, assertStripeKeyMatchesEnvironment, redactId, readSubscriptionPeriod,
    planToPrice, priceIdToPlan, planRank, pickBestSubscription, kvCusKey,
    buildUpgradeCheckoutSessionBody, selectSubscriptionsToCancel, ENTITLED_SUBSCRIPTION_STATUSES,
    getBearer: request => request.headers.get('Authorization')?.replace(/^Bearer /, ''),
    verifyFirebaseIdToken: async () => ({ uid: 'owner', payload: { email: 'owner@example.test' } }),
    resolveStaleCustomerFromKV: async (_env, _uid, customerId) => ({ customerId }),
    cacheCustomerId: async () => {}, listSubscriptions: async () => [state.subscription, ...others],
    invalidateBillingCaches: async () => {}, updateUserPlan: async (_env, uid, update) => { planWrites.push({ uid, ...update }); },
    resetFeatureDailyUsage: async (...args) => { usageResets.push(args[2]); }, resetUsageEvents: async (...args) => { usageResets.push(args[2]); },
    assertNoCrossUserStripeIds: async () => ({ ok: true }),
    saveCheckoutAttribution: async () => { throw Error('an existing subscription never saves checkout attribution'); },
    stripe: async (_env, path, options = {}) => {
      const form = new URLSearchParams(options.body || '');
      calls.push({ path, method: options.method || 'GET', form, key: options.headers?.['Idempotency-Key'] || null });
      if (path === '/subscriptions/sub_owner' && options.method === 'POST') {
        // A later call that only stamps metadata never changes price or payment state.
        if (!form.has('items[0][price]') && !form.has('trial_end')) {
          if (metadataAnswer) return metadataAnswer();
          return Response.json(state.subscription);
        }
        const result = answer(state.subscription, form);
        if (result instanceof Response) return result;
        state.subscription = result;
        return Response.json(result);
      }
      if (options.method === 'DELETE') return Response.json({ id: path.split('/').pop(), status: 'canceled' });
      if (path.startsWith('/invoices/') && !options.method) {
        // The invoice of an earlier pending change, read before a retry.
        if (invoiceAnswer) return invoiceAnswer(path.split('/').pop());
        const latest = state.subscription.latest_invoice;
        return Response.json({ id: path.split('/').pop(), status: (latest && typeof latest === 'object' && latest.status) || 'open' });
      }
      throw Error('Unexpected Stripe operation: ' + path);
    }
  });
  vm.runInContext(routeSource.replace(/^import\s[\s\S]*?;\n/gm, '').replace('export async function onRequest', 'async function onRequest'), ctx);
  const run = (body = { targetPlan: 'monthly' }) => ctx.onRequest({ env,
    request: new Request('https://qa.jobhackai.io/api/upgrade-plan', { method: 'POST', headers: {
      Authorization: 'Bearer valid', Origin: env.FRONTEND_URL
    }, body: JSON.stringify({ source: 'pricing-page', returnUrl: env.FRONTEND_URL + '/pricing', ...body }) }) });
  const priceChanges = () => calls.filter(call => call.method === 'POST' && call.form.has('items[0][price]'));
  return { calls, planWrites, usageResets, state, run, priceChanges };
}

test('a charge that needs action or is declined leaves the plan unchanged and reports the open invoice', async () => {
  const duplicate = { id: 'sub_other', customer: 'cus_owner', status: 'active', metadata: {}, items: { data: [{ id: 'si_other', price: { id: 'price_weekly' } }] } };
  const h = routeHarness({ others: [duplicate], answer: sub => pending(sub) });
  const response = await h.run();
  assert.equal(response.status, 402);
  assert.deepEqual(await response.json(), { ok: false, code: 'PAYMENT_REQUIRED', action: 'payment_required',
    plan: 'weekly', targetPlan: 'monthly', paymentUrl: INVOICE_URL });
  assert.equal(h.planWrites.length, 0, 'the paid plan is never written before the charge succeeds');
  assert.equal(h.usageResets.length, 0);
  assert.equal(h.calls.filter(call => call.method === 'DELETE').length, 0, 'no other subscription is cancelled for an upgrade that did not happen');
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1, 'nothing else is written to Stripe');
});

test('the price change asks Stripe to apply it only after payment, and carries no plan metadata', async () => {
  const h = routeHarness({ answer: sub => pending(sub) });
  await h.run();
  const [change] = h.priceChanges();
  assert.equal(change.form.get('payment_behavior'), 'pending_if_incomplete');
  assert.equal(change.form.get('proration_behavior'), 'always_invoice');
  assert.equal(change.form.get('items[0][id]'), 'si_owner');
  assert.equal(change.form.get('items[0][price]'), 'price_monthly');
  assert.equal(change.form.get('expand[]'), 'latest_invoice');
  assert.equal([...change.form.keys()].some(key => key.startsWith('metadata')), false,
    'plan metadata must not be stamped by a call whose change may stay pending');
});

test('a successful charge grants the plan, then stamps metadata and consolidates duplicates', async () => {
  const duplicate = { id: 'sub_other', customer: 'cus_owner', status: 'active', metadata: {}, items: { data: [{ id: 'si_other', price: { id: 'price_weekly' } }] } };
  const h = routeHarness({ others: [duplicate], answer: sub => applied(sub) });
  const response = await h.run();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true); assert.equal(body.action, 'updated'); assert.equal(body.plan, 'monthly');
  assert.equal(h.planWrites.length, 1);
  assert.equal(h.planWrites[0].plan, 'monthly'); assert.equal(h.planWrites[0].subscriptionStatus, 'active');
  const posts = h.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].form.get('metadata[plan]'), 'monthly');
  assert.equal(posts[1].form.get('metadata[upgrade_source]'), 'pricing-page');
  assert.equal(posts[1].form.has('items[0][price]'), false);
  assert.deepEqual(h.calls.filter(call => call.method === 'DELETE').map(call => call.path), ['/subscriptions/sub_other']);
});

test('a failed metadata stamp never undoes or blocks a paid upgrade', async () => {
  for (const metadataAnswer of [
    () => Response.json({ error: { message: 'fixture outage' } }, { status: 500 }),
    () => { throw Error('fixture network failure'); }
  ]) {
    const h = routeHarness({ answer: sub => applied(sub), metadataAnswer });
    const response = await h.run();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).action, 'updated');
    assert.equal(h.planWrites.length, 1); assert.equal(h.planWrites[0].plan, 'monthly');
  }
});

test('an answer that is neither applied nor pending is never treated as an upgrade', async () => {
  const h = routeHarness({ answer: sub => ({ ...sub, latest_invoice: { id: 'in_upgrade', status: 'open', hosted_invoice_url: INVOICE_URL } }) });
  const response = await h.run();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, code: 'UPDATE_NOT_APPLIED', plan: 'weekly' });
  assert.equal(h.planWrites.length, 0);
});

test('only an open invoice on a Stripe address is offered as the payment page', async () => {
  for (const invoice of [
    { id: 'in_upgrade', status: 'open', hosted_invoice_url: 'https://invoice.stripe.com.example.test/i/x' },
    { id: 'in_upgrade', status: 'open', hosted_invoice_url: 'http://invoice.stripe.com/i/x' },
    { id: 'in_upgrade', status: 'void', hosted_invoice_url: INVOICE_URL },
    { id: 'in_upgrade', status: 'open', hosted_invoice_url: null },
    'in_upgrade'
  ]) {
    const h = routeHarness({ answer: sub => pending(sub, invoice) });
    const body = await (await h.run()).json();
    assert.equal(body.code, 'PAYMENT_REQUIRED'); assert.equal(body.paymentUrl, null);
  }
});

test('a retry after a failed charge is a new Stripe request; a repeat of the same click is not', async () => {
  const h = routeHarness({ answer: sub => pending(sub) });
  await h.run();
  const first = h.priceChanges()[0].key;
  // Same state, same day: a double click must reuse the key.
  const again = routeHarness({ answer: sub => pending(sub) });
  await again.run();
  assert.equal(again.priceChanges()[0].key, first);
  // The failed attempt left a new invoice on the subscription: the retry
  // (for example after the card was replaced) must reach Stripe again.
  await h.run();
  const retry = h.priceChanges()[1].key;
  assert.notEqual(retry, first);
  assert.match(first, /^owner:[0-9a-f]{16}$/); assert.match(retry, /^owner:[0-9a-f]{16}$/);
});

test('a trial conversion whose first charge does not complete keeps the trial and its usage', async () => {
  const trial = { id: 'sub_owner', customer: 'cus_owner', status: 'trialing', metadata: { plan: 'trial', original_plan: 'trial' },
    latest_invoice: 'in_trial', pending_update: null, trial_end: 1788200000,
    current_period_start: 1788000000, current_period_end: 1788200000,
    items: { data: [{ id: 'si_owner', price: { id: 'price_essential' } }] } };
  const h = routeHarness({ subscription: trial, answer: (sub, form) => {
    assert.equal(form.get('trial_end'), 'now'); assert.equal(form.get('payment_behavior'), 'pending_if_incomplete');
    return { ...sub, latest_invoice: { id: 'in_convert', status: 'open', hosted_invoice_url: INVOICE_URL },
      pending_update: { expires_at: 1788080000, trial_end: 1788000100 } };
  } });
  const response = await h.run({ targetPlan: 'essential' });
  assert.equal(response.status, 402);
  const body = await response.json();
  assert.equal(body.code, 'PAYMENT_REQUIRED'); assert.equal(body.plan, 'trial');
  assert.equal(h.planWrites.length, 0); assert.equal(h.usageResets.length, 0);
});

test('a Stripe refusal of the change is still reported as a failed update without a grant', async () => {
  const h = routeHarness({ answer: () => Response.json({ error: { message: 'fixture refusal' } }, { status: 400 }) });
  const response = await h.run();
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'UPDATE_FAILED');
  assert.equal(h.planWrites.length, 0);
});

const trialSubscription = () => ({ id: 'sub_owner', customer: 'cus_owner', status: 'trialing', metadata: { plan: 'trial', original_plan: 'trial' },
  latest_invoice: 'in_trial', pending_update: null, trial_end: 1788200000,
  current_period_start: 1788000000, current_period_end: 1788200000,
  items: { data: [{ id: 'si_owner', price: { id: 'price_essential' } }] } });

test('a trial conversion whose charge succeeds grants the plan, resets trial usage and stamps metadata', async () => {
  const h = routeHarness({ subscription: trialSubscription(), answer: sub => ({ ...sub, status: 'active', trial_end: 1788000100,
    latest_invoice: { id: 'in_convert', status: 'paid' } }) });
  const response = await h.run({ targetPlan: 'essential' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).action, 'updated');
  assert.equal(h.planWrites.length, 1);
  assert.equal(h.planWrites[0].plan, 'essential'); assert.equal(h.planWrites[0].subscriptionStatus, 'active');
  assert.deepEqual(h.usageResets.sort(), ['interview_questions', 'resume_feedback']);
  const posts = h.calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].form.get('trial_end'), 'now'); assert.equal(posts[0].form.has('metadata[plan]'), false);
  assert.equal(posts[1].form.get('metadata[plan]'), 'essential');
});

test('a trial that Stripe reports as still running is not a conversion', async () => {
  const h = routeHarness({ subscription: trialSubscription(), answer: sub => ({ ...sub, latest_invoice: { id: 'in_convert', status: 'paid' } }) });
  const response = await h.run({ targetPlan: 'essential' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'UPDATE_NOT_APPLIED');
  assert.equal(h.planWrites.length, 0); assert.equal(h.usageResets.length, 0);
});

test('the new price alone is not enough: the invoice of the change must be paid', async () => {
  for (const invoice of [{ id: 'in_upgrade', status: 'open', hosted_invoice_url: INVOICE_URL }, { id: 'in_upgrade', status: 'draft' }, 'in_upgrade', null, undefined]) {
    const duplicate = { id: 'sub_other', customer: 'cus_owner', status: 'active', metadata: {}, items: { data: [{ id: 'si_other', price: { id: 'price_weekly' } }] } };
    const h = routeHarness({ others: [duplicate], answer: sub => ({ ...applied(sub), status: 'past_due', latest_invoice: invoice }) });
    const response = await h.run();
    assert.equal(response.status, 502, JSON.stringify(invoice));
    assert.deepEqual(await response.json(), { ok: false, code: 'UPDATE_NOT_APPLIED', plan: 'weekly' });
    assert.equal(h.planWrites.length, 0);
    assert.equal(h.calls.filter(call => call.method === 'DELETE').length, 0);
    assert.equal(h.calls.filter(call => call.method === 'POST').length, 1, 'no metadata stamp');
  }
});

test('a pending change whose invoice is already paid is reported as processing, never as a failed payment', async () => {
  const h = routeHarness({ answer: sub => pending(sub, { id: 'in_upgrade', status: 'paid', hosted_invoice_url: INVOICE_URL }) });
  const response = await h.run();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, code: 'PAYMENT_PROCESSING', action: 'payment_processing', plan: 'weekly', targetPlan: 'monthly' });
  assert.equal(h.planWrites.length, 0);
  assert.equal(h.calls.filter(call => call.method === 'DELETE').length, 0);
});

test('a request the page described as free of charge is refused when Stripe would charge for it', async () => {
  // The page showed "not charged today", "nothing is charged" or "you will be
  // redirected to checkout" from a plan it had stored; Stripe says this is an
  // upgrade that bills the saved payment method now.
  for (const confirmedDirection of ['down', 'same', 'checkout']) {
    const h = routeHarness({ answer: () => { throw Error('nothing may be sent to Stripe'); } });
    const response = await h.run({ targetPlan: 'monthly', confirmedDirection });
    assert.equal(response.status, 409, confirmedDirection);
    assert.deepEqual(await response.json(), { ok: false, code: 'PLAN_OUT_OF_DATE', plan: 'weekly', targetPlan: 'monthly' });
    assert.equal(h.calls.length, 0, 'no Stripe call at all');
    assert.equal(h.planWrites.length, 0); assert.equal(h.usageResets.length, 0);
  }
  // A trial conversion bills now as well, whatever the page had stored.
  const trial = routeHarness({ subscription: trialSubscription(), answer: () => { throw Error('nothing may be sent to Stripe'); } });
  const refused = await trial.run({ targetPlan: 'essential', confirmedDirection: 'same' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'PLAN_OUT_OF_DATE');
  assert.equal(trial.calls.length, 0);
});

test('a request whose dialog announced a charge, or that sent no direction, goes through as before', async () => {
  for (const confirmedDirection of ['up', 'trial', 'unknown', 'DOWN', '', 7, null, undefined]) {
    const h = routeHarness({ answer: sub => applied(sub) });
    const response = await h.run({ targetPlan: 'monthly', confirmedDirection });
    assert.equal(response.status, 200, String(confirmedDirection));
    assert.equal(h.priceChanges().length, 1);
    assert.equal(h.planWrites[0].plan, 'monthly');
  }
});

test('a retry while the earlier pending change is already paid waits for Stripe instead of replacing it', async () => {
  // What the subscription list shows after an attempt whose payment settled later.
  const waiting = () => pending(weeklySubscription(), 'in_upgrade');
  const paid = routeHarness({ subscription: waiting(), answer: () => { throw Error('the pending change must not be replaced'); },
    invoiceAnswer: id => Response.json({ id, status: 'paid' }) });
  const response = await paid.run();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, code: 'PAYMENT_PROCESSING', action: 'payment_processing', plan: 'weekly', targetPlan: 'monthly' });
  assert.deepEqual(paid.calls.map(call => [call.method, call.path]), [['GET', '/invoices/in_upgrade']]);
  assert.equal(paid.planWrites.length, 0);

  // When that invoice cannot be read, nothing is sent either.
  for (const invoiceAnswer of [
    () => Response.json({ error: { message: 'fixture outage' } }, { status: 500 }),
    () => { throw Error('fixture network failure'); },
    id => Response.json({ id })
  ]) {
    const h = routeHarness({ subscription: waiting(), answer: () => { throw Error('nothing may be sent'); }, invoiceAnswer });
    const res = await h.run();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, code: 'BILLING_STATE_UNAVAILABLE', plan: 'weekly' });
    assert.equal(h.priceChanges().length, 0); assert.equal(h.planWrites.length, 0);
  }

  // An unpaid pending change is replaced by the retry, as designed.
  for (const status of ['open', 'void', 'draft', 'uncollectible']) {
    const h = routeHarness({ subscription: waiting(), answer: sub => applied(sub), invoiceAnswer: id => Response.json({ id, status }) });
    const res = await h.run();
    assert.equal(res.status, 200, status);
    assert.equal(h.priceChanges().length, 1);
  }

  // Without a pending change no invoice is read.
  const plain = routeHarness({ answer: sub => applied(sub), invoiceAnswer: () => { throw Error('no invoice read expected'); } });
  assert.equal((await plain.run()).status, 200);
});

// ----- The shared click handler -----
function clientHarness(answer, { storedPlan = 'weekly' } = {}) {
  const stored = new Map([['user-plan', storedPlan]]);
  const events = [], toasts = [], banners = [], navigations = [], fetches = [], bodies = [];
  const element = () => ({ style: {}, children: [], appendChild(child) { this.children.push(child); }, addEventListener() {}, remove() {} });
  const document = { getElementById: () => null, createElement: () => element(), body: element() };
  const ctx = vm.createContext({ console: quiet, URL, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    requestUpgradeConfirmation: async () => true, document,
    createInlineToast: (message, variant) => toasts.push({ message, variant }),
    window: { location: { href: 'https://qa.jobhackai.io/pricing?plan=monthly#plans', pathname: '/pricing', search: '?plan=monthly' }, dispatchEvent: event => events.push(event),
      FirebaseAuthManager: { getCurrentUser: () => ({ getIdToken: async () => 'fixture-token' }) },
      addEventListener() {}, removeEventListener() {}, setTimeout: () => 0, clearTimeout() {} },
    fetch: async (url, init) => { fetches.push(url); bodies.push(init?.body ? JSON.parse(init.body) : null); return answer(url); }
  });
  vm.runInContext(directionHelpers() + '\n' + bannerFunction + '\n' + clientFunction, ctx);
  const realBanner = ctx.showUpgradeInfoBanner;
  ctx.showUpgradeInfoBanner = (...args) => { banners.push(args); return realBanner(...args); };
  return { ctx, stored, events, toasts, banners, navigations, fetches, bodies, document,
    run: button => ctx.upgradePlan('monthly', { source: 'pricing-page', skipConfirmation: true, button }),
    runWithDialog: (plan = 'monthly') => ctx.upgradePlan(plan, { source: 'pricing-page' }) };
}
function directionHelpers() {
  const start = clientSource.indexOf('const IN_PLACE_UPGRADE_PLANS');
  const end = clientSource.indexOf('function upgradeConfirmationSubtitle(');
  assert.ok(start > 0 && end > start);
  return clientSource.slice(start, end);
}

test('the page keeps the old plan and offers the payment page when the upgrade charge is incomplete', async () => {
  const h = clientHarness(() => Response.json({ ok: false, code: 'PAYMENT_REQUIRED', action: 'payment_required',
    plan: 'weekly', targetPlan: 'monthly', paymentUrl: INVOICE_URL }, { status: 402 }));
  const button = { disabled: false, textContent: 'Upgrade to Monthly' };
  await h.run(button);
  assert.equal(h.stored.get('user-plan'), 'weekly', 'the new plan is never stored locally');
  assert.equal(h.stored.has('dev-plan'), false);
  assert.equal(h.events.length, 0, 'no planChanged event');
  assert.deepEqual(h.fetches, ['/api/upgrade-plan'], 'no plan sync is requested for an upgrade that did not happen');
  assert.equal(h.banners.length, 1);
  const [message, href, linkText] = h.banners[0];
  assert.match(message, /plan has not changed/i);
  assert.equal(href, INVOICE_URL); assert.equal(linkText, 'Complete payment');
  assert.equal(h.toasts.length, 0, 'the specific message replaces the generic failure toast');
  assert.equal(h.ctx.window.location.href, 'https://qa.jobhackai.io/pricing?plan=monthly#plans', 'the page does not navigate by itself');
  assert.equal(button.disabled, false); assert.equal(button.textContent, 'Upgrade to Monthly');
  const banner = h.document.body.children[0];
  assert.equal(banner.children[1].href, INVOICE_URL); assert.equal(banner.children[1].textContent, 'Complete payment');
});

test('without a trustworthy payment page the banner points at billing management', async () => {
  for (const paymentUrl of [null, 'https://invoice.stripe.com.example.test/i/x', 'javascript:alert(1)', 'http://invoice.stripe.com/i/x']) {
    const h = clientHarness(() => Response.json({ ok: false, code: 'PAYMENT_REQUIRED', plan: 'weekly', paymentUrl }, { status: 402 }));
    await h.run();
    assert.equal(h.banners.length, 1);
    assert.equal(h.banners[0][1], 'account-setting.html'); assert.equal(h.banners[0][2], 'Open billing portal');
    assert.equal(h.stored.get('user-plan'), 'weekly');
  }
});

test('a payment that is still processing stores nothing and says the plan follows', async () => {
  const h = clientHarness(() => Response.json({ ok: false, code: 'PAYMENT_PROCESSING', plan: 'weekly', targetPlan: 'monthly' }, { status: 409 }));
  await h.run();
  assert.equal(h.stored.get('user-plan'), 'weekly');
  assert.equal(h.events.length, 0);
  assert.equal(h.banners.length, 1);
  assert.match(h.banners[0][0], /being processed/i);
  assert.equal(h.banners[0][1], 'account-setting.html');
  assert.equal(h.toasts.length, 0);
});

test('the existing banners keep their link label', async () => {
  const h = clientHarness(() => Response.json({ ok: false, code: 'ALREADY_ON_PLAN', plan: 'monthly' }, { status: 409 }));
  await h.run();
  const banner = h.document.body.children[0];
  assert.equal(banner.children[1].textContent, 'Open billing portal');
  assert.equal(banner.children[1].href, 'account-setting.html');
});

test('the page tells the server what its dialog said about the charge', async () => {
  const answer = () => Response.json({ ok: false, code: 'PAYMENT_PROCESSING', plan: 'weekly' }, { status: 409 });
  for (const [storedPlan, target, expected] of [['weekly', 'monthly', 'up'], ['monthly', 'weekly', 'down'], ['monthly', 'monthly', 'same'], ['trial', 'weekly', 'trial'], ['free', 'monthly', 'checkout']]) {
    const h = clientHarness(answer, { storedPlan });
    await h.runWithDialog(target);
    assert.equal(h.bodies[0].confirmedDirection, expected, `${storedPlan} to ${target}`);
    assert.equal(h.bodies[0].targetPlan, target);
  }
  // No dialog, no statement about the charge.
  const silent = clientHarness(answer);
  await silent.run();
  assert.equal('confirmedDirection' in silent.bodies[0], false);
});

test('when the server finds the page plan out of date nothing is stored and the page asks for a reload', async () => {
  const h = clientHarness(url => url === '/api/upgrade-plan'
    ? Response.json({ ok: false, code: 'PLAN_OUT_OF_DATE', plan: 'weekly', targetPlan: 'monthly' }, { status: 409 })
    : Response.json({ ok: true }), { storedPlan: 'monthly' });
  await h.runWithDialog('monthly');
  assert.equal(h.stored.get('user-plan'), 'monthly', 'the page stores nothing itself');
  assert.equal(h.stored.has('dev-plan'), false);
  assert.equal(h.events.length, 0);
  assert.deepEqual(h.fetches, ['/api/upgrade-plan', '/api/sync-stripe-plan'], 'the stored plan is brought back in line with billing');
  assert.equal(h.banners.length, 1);
  const [message, href, linkText] = h.banners[0];
  assert.match(message, /out of date/i); assert.match(message, /nothing was charged/i); assert.match(message, /account settings/i);
  assert.equal(href, '/pricing?plan=monthly'); assert.equal(linkText, 'Reload page');
  assert.equal(h.toasts.length, 0);

  // A failed sync changes nothing about the message.
  const offline = clientHarness(url => { if (url === '/api/upgrade-plan') return Response.json({ ok: false, code: 'PLAN_OUT_OF_DATE' }, { status: 409 }); throw Error('offline'); }, { storedPlan: 'monthly' });
  await offline.runWithDialog('monthly');
  assert.equal(offline.banners.length, 1); assert.equal(offline.toasts.length, 0);
});

// ----- The confirmation dialog says what will happen to the customer's money -----
function dialogContext() {
  const start = clientSource.indexOf('const IN_PLACE_UPGRADE_PLANS');
  const end = clientSource.indexOf('function showUpgradeConfirmation(');
  assert.ok(start > 0 && end > start, 'the dialog wording helpers sit before the dialog');
  const ctx = vm.createContext({});
  vm.runInContext(clientSource.slice(start, end), ctx);
  return ctx;
}
const dialogSubtitle = (mode, currentPlan, targetPlan) => dialogContext().upgradeConfirmationSubtitle(mode, currentPlan, targetPlan);
const CHECKOUT_TEXT = 'You will be redirected to secure checkout to complete your upgrade.';

test('a subscriber moving to a higher plan is told the saved payment method is charged now', () => {
  for (const [current, target] of [['weekly', 'monthly'], ['Weekly', 'Monthly'], ['essential', 'weekly'], ['essential', 'pro'], ['monthly', 'premium'], ['pro', 'premium']]) {
    const text = dialogSubtitle('checkout', current, target);
    assert.match(text, /saved payment method is charged the prorated difference today/i, `${current} to ${target}`);
    assert.match(text, /payment goes through/i);
    assert.doesNotMatch(text, /redirected|checkout/i);
  }
});

test('a subscriber moving to a lower plan is told nothing is charged today', () => {
  for (const [current, target] of [['monthly', 'weekly'], ['premium', 'monthly'], ['pro', 'essential'], ['weekly', 'essential']]) {
    const text = dialogSubtitle('checkout', current, target);
    assert.match(text, /end of your current billing period/i, `${current} to ${target}`);
    assert.match(text, /not charged today/i);
    assert.doesNotMatch(text, /prorated|redirected|checkout/i);
  }
});

test('the same plan, or a plan the page does not know, never promises a charge', () => {
  for (const plan of ['weekly', 'monthly']) {
    const text = dialogSubtitle('checkout', plan, plan);
    assert.match(text, /already on this plan/i); assert.match(text, /nothing is charged/i);
  }
  for (const target of ['pack', 'unknown', '', null, undefined]) {
    const text = dialogSubtitle('checkout', 'weekly', target);
    assert.doesNotMatch(text, /prorated difference today|redirected/i, String(target));
    assert.match(text, /any amount due/i);
  }
});

test('a trial customer is told the trial ends and the new plan is charged now', () => {
  const text = dialogSubtitle('checkout', 'trial', 'weekly');
  assert.match(text, /trial ends today/i);
  assert.match(text, /saved payment method/i);
  assert.doesNotMatch(text, /redirected|checkout/i);
});

test('a customer without a subscription is still told that checkout opens', () => {
  for (const plan of ['free', 'pack', '', null, undefined, 'unknown']) {
    assert.equal(dialogSubtitle('checkout', plan, 'monthly'), CHECKOUT_TEXT);
  }
  assert.equal(dialogSubtitle('update', 'free', 'monthly'), 'Your plan will update and your new benefits will unlock right away.');
});

test('the page ranks plans exactly as the server does', () => {
  const ranks = vm.runInContext('UPGRADE_PLAN_RANKS', dialogContext());
  for (const plan of ['trial', 'essential', 'weekly', 'monthly', 'pro', 'premium']) assert.equal(ranks[plan], planRank(plan), plan);
  assert.equal(Object.keys(ranks).length, 6);
});

test('the dialog words itself from the plan it shows and the plan that was chosen', () => {
  const dialog = clientSource.slice(clientSource.indexOf('function showUpgradeConfirmation('), clientSource.indexOf('async function requestUpgradeConfirmation('));
  assert.match(dialog, /options\.subtitle \|\| upgradeConfirmationSubtitle\(mode, currentPlan, plan\)/);
  assert.match(dialog, /direction === 'down' \? `Switch to \$\{copy\.label\}\?` : `Upgrade to \$\{copy\.label\}\?`/);
  assert.doesNotMatch(dialog, /You will be redirected/);
});
