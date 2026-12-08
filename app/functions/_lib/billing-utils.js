/**
 * Shared billing utility functions
 * Consolidates duplicate functions from upgrade-plan.js, stripe-checkout.js, billing-portal.js, and billing-status.js
 */

import { updateUserPlan, getUserPlanData } from './db.js';
import { assertNoCrossUserStripeIds } from './stripe-identity.js';
import { redactId } from './stripe-environment.js';
import { observeBillingWrite } from './account-operation-scope.js';

/**
 * KV key for storing customer ID by Firebase UID
 * @param {string} uid - Firebase UID
 * @returns {string} KV key
 */
export function kvCusKey(uid) {
  return `cusByUid:${uid}`;
}

/**
 * Validate that a Stripe customer ID exists and is not deleted.
 * Single source of truth for customer validation used by stripe-checkout, upgrade-plan, and billing-portal.
 * @param {Object} env - Environment variables
 * @param {string} customerId - Stripe customer ID
 * @returns {Promise<{valid: boolean, reason?: string}>} Validation result
 */
export async function validateStripeCustomer(env, customerId) {
  if (!customerId) {
    return { valid: false, reason: 'missing' };
  }

  try {
    const res = await stripe(env, `/customers/${customerId}`);
    const raw = await res.text().catch(() => '');
    let data = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch (_) {}

    const message = String(data?.error?.message || raw || '').toLowerCase();
    const isDeleted = data?.deleted === true;
    const isMissing = message.includes('no such customer');

    if (isDeleted || isMissing) {
      return { valid: false, reason: isDeleted ? 'deleted' : 'missing', status: res.status };
    }

    if (!res.ok) {
      return { valid: true, reason: 'non_fatal_check_failure', status: res.status };
    }

    return { valid: true, reason: 'ok', status: res.status };
  } catch (error) {
    return { valid: true, reason: 'validation_exception', error: error?.message || String(error) };
  }
}

/**
 * Billing KV cache keys that must be cleared when customer references are reset
 * or when subscription state changes (upgrade, cancel, etc.).
 * Single source of truth for the key list used by clearCustomerReferences,
 * invalidateBillingCaches, upgrade-plan, and cancel-subscription.
 * @param {string} uid - Firebase UID
 * @returns {string[]} KV keys to delete
 */
export function billingCacheKeysForUid(uid) {
  return [
    `planByUid:${uid}`,
    `billingStatus:${uid}`,
    `trialUsedByUid:${uid}`,
    `trialEndByUid:${uid}`
  ];
}

/**
 * Invalidate all billing-related KV caches for a user.
 * Call after subscription changes (upgrade, cancel, etc.) so other endpoints
 * do not serve stale plan/status until cache expiry.
 * @param {Object} env - Environment variables
 * @param {string} uid - Firebase UID
 */
export async function invalidateBillingCaches(env, uid) {
  if (!env.JOBHACKAI_KV) return;
  const keys = billingCacheKeysForUid(uid);
  await Promise.all(keys.map((key) => env.JOBHACKAI_KV.delete(key).catch(() => null)));
}

/**
 * Clear stale customer references from KV and D1.
 * Also clears related billing caches (planByUid, billingStatus, etc.) so other
 * endpoints do not serve stale paid/active state until cache expiry.
 * @param {Object} env - Environment variables
 * @param {string} uid - Firebase UID
 */
export async function clearCustomerReferences(env, uid) {
  try {
    await env.JOBHACKAI_KV?.delete(kvCusKey(uid));
  } catch (_) {}

  try {
    const billingKeys = billingCacheKeysForUid(uid);
    await Promise.all(billingKeys.map((key) => env.JOBHACKAI_KV?.delete(key).catch(() => null)));
  } catch (_) {}

  try {
    await updateUserPlan(env, uid, { stripeCustomerId: null });
  } catch (_) {}
}

/**
 * When stored customerId fails Stripe validation and came from KV, re-checks D1 for a valid ID.
 * D1 may have a newer valid customer—check before clearing references. Single source of truth
 * for this pattern used by stripe-checkout, upgrade-plan, and billing-portal.
 * @param {Object} env - Environment variables
 * @param {string} uid - Firebase UID
 * @param {string|null} customerId - Current stored customer ID (may be stale)
 * @param {string|null} customerIdSource - 'kv' | 'd1' | null
 * @param {string} [logPrefix='[BILLING]'] - Log prefix for context (e.g. '[CHECKOUT]', '[BILLING-PORTAL]')
 * @returns {Promise<{customerId: string|null}>} Resolved customerId (null if cleared or invalid)
 */
export async function resolveStaleCustomerFromKV(env, uid, customerId, customerIdSource, logPrefix = '[BILLING]') {
  if (!customerId) {
    return { customerId };
  }

  const validation = await validateStripeCustomer(env, customerId);
  if (validation.valid) {
    return { customerId };
  }

  console.log(`${logPrefix} Stored customer is stale in Stripe.`, {
    uid: redactId(uid),
    customerId: redactId(customerId),
    reason: validation.reason
  });

  let d1HasDifferentValidId = false;
  if (customerIdSource === 'kv') {
    try {
      const userPlan = await getUserPlanData(env, uid);
      const d1CustomerId = userPlan?.stripeCustomerId;
      if (d1CustomerId && d1CustomerId !== customerId) {
        const d1Validation = await validateStripeCustomer(env, d1CustomerId);
        if (d1Validation.valid) {
          d1HasDifferentValidId = true;
          customerId = d1CustomerId;
          console.log(`${logPrefix} D1 has valid customer; KV was stale`, { uid: redactId(uid), customerId: redactId(customerId) });
        }
      }
    } catch (e) {
      console.warn(`${logPrefix} D1 re-check failed (non-fatal):`, e?.message || e);
    }
  }

  if (!d1HasDifferentValidId) {
    await clearCustomerReferences(env, uid);
    return { customerId: null };
  }

  try {
    await env.JOBHACKAI_KV?.put(kvCusKey(uid), customerId);
  } catch (_) {}
  return { customerId };
}

/**
 * Cache customer ID in KV and D1.
 * @param {Object} env - Environment variables
 * @param {string} uid - Firebase UID
 * @param {string} customerId - Stripe customer ID
 */
export async function cacheCustomerId(env, uid, customerId) {
  if (!customerId) return;

  // Never cache or persist a customer id that another user's row already
  // holds — duplicate stripe_customer_id values are how webhook events got
  // routed to the wrong user during the billing-integrity incident.
  try {
    const guard = await assertNoCrossUserStripeIds(env, { uid, stripeCustomerId: customerId, stripeSubscriptionId: null });
    if (!guard.ok) {
      console.error(`[BILLING] cross-user customer id conflict; not caching ${redactId(customerId)} for uid=${redactId(uid)}`);
      return;
    }
  } catch (guardErr) {
    // Fail closed: if ownership cannot be verified, nothing is cached or
    // persisted. Writing anyway on a transient D1 error could attach another
    // user's customer id — the exact cross-user routing failure this guard
    // exists to prevent. The id is re-cached on the next successful call.
    console.error('[BILLING] ownership guard unavailable; refusing to cache customer id (fail closed):', guardErr?.message || guardErr);
    return;
  }

  try {
    await env.JOBHACKAI_KV?.put(kvCusKey(uid), customerId);
  } catch (_) {}

  try {
    // Caching the id is not a plan change: leave plan_updated_at alone so a
    // click on a plan never makes the webhook skip a plan event in flight.
    await updateUserPlan(env, uid, { stripeCustomerId: customerId, keepPlanTimestamp: true });
  } catch (_) {}
}

/**
 * Helper function to make Stripe API requests.
 * Uses a 15-second timeout to avoid hanging requests causing upstream 5xx.
 * @param {Object} env - Environment variables
 * @param {string} path - Stripe API path (e.g., '/customers')
 * @param {Object} init - Fetch options
 * @returns {Promise<Response>} Fetch response
 */
export function stripe(env, path, init = {}) {
  const url = `https://api.stripe.com/v1${path}`;
  const headers = new Headers(init?.headers || {});
  headers.set('Authorization', `Bearer ${env.STRIPE_SECRET_KEY}`);

  let signal = init?.signal;
  let timeoutId = null;
  try {
    if (!signal && typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), 15000);
      signal = controller.signal;
    }
  } catch (e) {
    console.log('🟡 [BILLING] AbortController not available, continuing without timeout');
  }

  const fetchOptions = { ...init, headers };
  if (signal) fetchOptions.signal = signal;

  let fetchPromise;
  try {
    fetchPromise = observeBillingWrite(env, init.method, () => fetch(url, fetchOptions));
  } catch (error) {
    if (timeoutId) clearTimeout(timeoutId);
    throw error;
  }
  if (timeoutId) {
    return fetchPromise.finally(() => { if (timeoutId) clearTimeout(timeoutId); });
  }
  return fetchPromise;
}

/**
 * Convert plan name to Stripe price ID
 * @param {Object} env - Environment variables
 * @param {string} plan - Plan name ('essential', 'pro', 'premium')
 * @returns {string|null} Stripe price ID or null
 */
export function planToPrice(env, plan) {
  const resolve = (base) => (
    env[`STRIPE_PRICE_${base}_MONTHLY`] ||
    env[`PRICE_${base}_MONTHLY`] ||
    env[`STRIPE_PRICE_${base}`] ||
    env[`PRICE_${base}`] ||
    null
  );
  const essential = resolve('ESSENTIAL');
  const pro = resolve('PRO');
  const premium = resolve('PREMIUM');
  const map = {
    // New voice plans (repositioning). Exact env names per the runbook:
    // STRIPE_PRICE_WEEKLY / STRIPE_PRICE_MONTHLY / STRIPE_PRICE_PACK.
    weekly: env.STRIPE_PRICE_WEEKLY || null,
    monthly: env.STRIPE_PRICE_MONTHLY || null,
    pack: env.STRIPE_PRICE_PACK || null,
    // Legacy plans (grandfathered)
    trial: essential,  // Map trial to Essential price (3-day trial applied via subscription_data)
    essential,
    pro,
    premium
  };
  return map[plan] || null;
}

/**
 * Convert Stripe price ID to plan name
 * @param {Object} env - Environment variables
 * @param {string} priceId - Stripe price ID
 * @param {Object} options - Options object
 * @param {boolean} options.defaultToEssential - If true, provides safe defaults: returns 'free' for null/undefined price IDs, and 'essential' for unknown (non-null) price IDs. If false, returns null for both cases (default: false)
 * @returns {string|null} Plan name ('essential', 'pro', 'premium', 'free', or null)
 */
export function priceIdToPlan(env, priceId, options = {}) {
  const { defaultToEssential = false } = options;

  if (!priceId) {
    return defaultToEssential ? 'free' : null;
  }

  if (priceId === planToPrice(env, 'weekly')) return 'weekly';
  if (priceId === planToPrice(env, 'monthly')) return 'monthly';
  if (priceId === planToPrice(env, 'pack')) return 'pack';

  const essential = planToPrice(env, 'essential');
  const pro = planToPrice(env, 'pro');
  const premium = planToPrice(env, 'premium');

  if (priceId === essential) return 'essential';
  if (priceId === pro) return 'pro';
  if (priceId === premium) return 'premium';

  // Unknown price ID
  if (defaultToEssential) {
    console.log('🟡 [BILLING-UTILS] Unknown price ID, defaulting to essential', priceId);
    return 'essential';
  }

  return null;
}

/**
 * Get plan name from a Stripe subscription object
 * @param {Object} sub - Stripe subscription object
 * @param {Object} env - Environment variables
 * @returns {string|null} Plan name or null
 */
export function getPlanFromSubscription(sub, env) {
  if (!sub) return null;

  // Check for trial subscription
  if (sub.status === 'trialing') {
    const originalPlan = sub.metadata?.original_plan || sub.metadata?.plan;
    if (originalPlan === 'trial') return 'trial';
  }

  // Get plan from price ID
  const priceId = sub.items?.data?.[0]?.price?.id;
  return priceIdToPlan(env, priceId) || 'essential';
}

/**
 * List all subscriptions for a Stripe customer
 * @param {Object} env - Environment variables
 * @param {string} customerId - Stripe customer ID
 * @returns {Promise<Array>} Array of subscription objects
 */
export async function listSubscriptions(env, customerId) {
  const res = await stripe(env, `/subscriptions?customer=${customerId}&status=all&limit=25`);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Stripe list subscriptions failed (${res.status}): ${errText}`);
  }
  const data = await res.json();
  return data?.data || [];
}

/**
 * Get numeric rank for a plan (higher is better)
 * @param {string} plan - Plan name
 * @returns {number} Numeric rank (-1 for unknown)
 */
export function planRank(plan) {
  const ranks = {
    trial: 0,
    essential: 1,
    weekly: 2,
    monthly: 3,
    pro: 4,
    premium: 5
  };
  return ranks[plan] ?? -1;
}

/**
 * Get numeric rank for a subscription status (higher is better)
 * @param {string} status - Subscription status
 * @returns {number} Numeric rank (0 for unknown)
 */
export function statusRank(status) {
  // Entitled statuses only; everything else (canceled, incomplete, …) is 0.
  // Ordering is by recoverability, and pickBestSubscription applies status
  // BEFORE plan: when duplicates exist, the survivor is the subscription most
  // likely to collect (active > trialing > past_due > unpaid), and the upgrade
  // flow then moves that survivor to the plan the user actually requested.
  // Ranking 'unpaid' at/above past_due would make a higher-plan unpaid sub
  // "current", so an upgrade request would hit ALREADY_ON_PLAN or the
  // downgrade path and the duplicates would never be consolidated.
  // 'unpaid' still ranks above every ended status so it is never cancelled in
  // favour of a canceled/incomplete one. Locked in by billing-endpoint-guards.
  const ranks = {
    active: 4,
    trialing: 3,
    past_due: 2,
    unpaid: 1
  };
  return ranks[status] ?? 0;
}

/**
 * Pick the best subscription from a list based on status, plan, and creation date
 * @param {Array} subs - Array of subscription objects
 * @param {Object} env - Environment variables
 * @returns {Object} Object with { bestSub, currentPlan }
 */
export function pickBestSubscription(subs, env) {
  const scored = subs.map((sub) => {
    const plan = getPlanFromSubscription(sub, env);
    return {
      sub,
      plan,
      statusScore: statusRank(sub.status),
      planScore: planRank(plan),
      created: sub.created || 0
    };
  });

  scored.sort((a, b) => {
    if (a.statusScore !== b.statusScore) return b.statusScore - a.statusScore;
    if (a.planScore !== b.planScore) return b.planScore - a.planScore;
    return b.created - a.created;
  });

  if (scored.length > 1) {
    console.log('[BILLING-UTILS] Multiple active subscriptions detected', {
      count: scored.length,
      chosen: redactId(scored[0]?.sub?.id)
    });
  }

  return {
    bestSub: scored[0].sub,
    currentPlan: scored[0].plan
  };
}
