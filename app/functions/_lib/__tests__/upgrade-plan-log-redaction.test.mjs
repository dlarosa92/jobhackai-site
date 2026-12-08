import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { accountOperationEnv } from '../account-operation-scope.js';
import { assertStripeKeyMatchesEnvironment, redactId } from '../stripe-environment.js';
import { readSubscriptionPeriod } from '../stripe-identity.js';
import { planToPrice, priceIdToPlan, planRank, pickBestSubscription, kvCusKey } from '../billing-utils.js';
import { updateUserPlan as realUpdateUserPlan, resetFeatureDailyUsage as realResetFDU, resetUsageEvents as realResetUE } from '../db.js';
import { buildUpgradeCheckoutSessionBody, selectSubscriptionsToCancel, ENTITLED_SUBSCRIPTION_STATUSES } from '../billing-ownership.js';

// Runs the shipped /api/upgrade-plan route. Auth, customer lookup, Stripe and
// D1 are fixture edges; every console line (route and shared helpers) is kept.
const routeSource = readFileSync(new URL('../../api/upgrade-plan.js', import.meta.url), 'utf8');
const UID = 'fixtureFirebaseUid0123456789';
const SUB_ID = 'sub_fixtureSubscription0001';
const LEVELS = ['log', 'info', 'warn', 'error', 'debug'];

function harness(t, { subscription = null, checkoutStatus = 200 } = {}) {
  const lines = [];
  const capture = Object.fromEntries(LEVELS.map(level => [level, (...args) => lines.push(args)]));
  for (const level of LEVELS) t.mock.method(console, level, capture[level]);
  const env = { ENVIRONMENT: 'qa', FIREBASE_PROJECT_ID: 'fixture', STRIPE_SECRET_KEY: 'sk_test_fixture',
    FRONTEND_URL: 'https://qa.jobhackai.io', STRIPE_PRICE_WEEKLY: 'price_weekly', STRIPE_PRICE_MONTHLY: 'price_monthly',
    STRIPE_PRICE_ESSENTIAL: 'price_essential', DB: { prepare: () => ({ ...{ first: async () => ({ id: 7 }), run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }) }, bind: () => ({ first: async () => ({ id: 7 }), run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }) }) }) }, JOBHACKAI_KV: { get: async () => 'cus_fixtureCustomer01', put: async () => {} } };
  const ctx = vm.createContext({ console: capture, Request, Response, URL, URLSearchParams, TextEncoder, Date,
    crypto: { randomUUID: () => 'fixed-upgrade-attempt', subtle: webcrypto.subtle },
    accountOperationEnv, assertStripeKeyMatchesEnvironment, redactId, readSubscriptionPeriod,
    planToPrice, priceIdToPlan, planRank, pickBestSubscription, kvCusKey,
    buildUpgradeCheckoutSessionBody, selectSubscriptionsToCancel, ENTITLED_SUBSCRIPTION_STATUSES,
    getBearer: request => request.headers.get('Authorization')?.replace(/^Bearer /, ''),
    verifyFirebaseIdToken: async () => ({ uid: UID, payload: { email: 'owner@example.test' } }),
    resolveStaleCustomerFromKV: async (_env, _uid, customerId) => ({ customerId }),
    cacheCustomerId: async () => {}, listSubscriptions: async () => subscription ? [subscription] : [],
    invalidateBillingCaches: async () => {}, updateUserPlan: realUpdateUserPlan,
    resetFeatureDailyUsage: realResetFDU, resetUsageEvents: realResetUE,
    assertNoCrossUserStripeIds: async () => ({ ok: true }), saveCheckoutAttribution: async () => {},
    stripe: async (_env, path, options = {}) => {
      if (path === '/checkout/sessions') {
        return checkoutStatus === 200
          ? Response.json({ id: 'cs_test_fixture', url: 'https://checkout.example.test/fixture' })
          : Response.json({ error: { message: 'Your card was declined.' } }, { status: checkoutStatus });
      }
      if (path === '/subscriptions/' + SUB_ID) {
        // Stripe answers a paid change with the subscription on its new price.
        const price = new URLSearchParams(options.body || '').get('items[0][price]');
        return Response.json({ ...subscription, status: 'active', pending_update: null,
          latest_invoice: { id: 'in_fixture', status: 'paid' },
          items: price ? { data: [{ ...subscription.items.data[0], price: { id: price } }] } : subscription.items });
      }
      if (path === '/subscription_schedules') return Response.json({ id: 'sched_fixture' });
      if (path === '/subscription_schedules/sched_fixture') return Response.json({ id: 'sched_fixture' });
      throw Error('Unexpected Stripe operation: ' + path);
    }
  });
  vm.runInContext(routeSource.replace(/^import\s[\s\S]*?;\n/gm, '').replace('export async function onRequest', 'async function onRequest'), ctx);
  return {
    lines,
    tagged: tag => lines.filter(args => String(args[0]).includes(tag)),
    run: targetPlan => ctx.onRequest({ env, request: new Request('https://qa.jobhackai.io/api/upgrade-plan', {
      method: 'POST', headers: { Authorization: 'Bearer valid', Origin: env.FRONTEND_URL },
      body: JSON.stringify({ targetPlan, source: 'pricing-page', returnUrl: env.FRONTEND_URL + '/pricing' })
    }) })
  };
}

function text(args) {
  return args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
}

function subscription(priceId, period = true) {
  const now = Math.floor(Date.now() / 1000);
  return { id: SUB_ID, status: 'active', created: now - 100, items: { data: priceId ? [{ id: 'si_fixture', quantity: 1,
    price: { id: priceId }, ...(period ? { current_period_start: now - 100, current_period_end: now + 86400 } : {}) }] : [] } };
}

const cases = [
  ['Checkout session failed', 'monthly', { checkoutStatus: 402 }, 400],
  ['Downgrade requested', 'weekly', { subscription: subscription('price_monthly') }, 200],
  ['Already on plan', 'monthly', { subscription: subscription('price_monthly') }, 409],
  ['Missing subscription item or price', 'monthly', { subscription: subscription(null) }, 500],
  ['Subscription updated', 'monthly', { subscription: subscription('price_weekly') }, 200]
];

for (const [tag, targetPlan, options, status] of cases) {
  test(`upgrade route "${tag}" logs never contain the Firebase UID or subscription id in clear`, async t => {
    const h = harness(t, options);
    const response = await h.run(targetPlan);
    assert.equal(response.status, status);
    const lines = h.tagged('[BILLING-UPGRADE] ' + tag);
    assert.equal(lines.length, 1, `expected one "${tag}" line`);
    assert.ok(h.lines.length > 1);
    for (const args of h.lines) {
      assert.equal(text(args).includes(UID), false, 'Firebase UID logged in clear: ' + text(args));
      assert.equal(text(args).includes(SUB_ID), false, 'subscription id logged in clear: ' + String(args[0]));
    }
    assert.ok(text(lines[0]).includes(redactId(UID)), 'the line keeps the redacted UID for correlation');
  });
}
