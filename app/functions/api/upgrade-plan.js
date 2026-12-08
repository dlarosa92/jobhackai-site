import { getBearer, verifyFirebaseIdToken } from '../_lib/firebase-auth.js';
import { accountOperationEnv } from '../_lib/account-operation-scope.js';
import { saveCheckoutAttribution } from '../_lib/checkout-attribution.js';
import { getUserPlanData, updateUserPlan, resetFeatureDailyUsage, resetUsageEvents } from '../_lib/db.js';
import {
  stripe,
  planToPrice,
  priceIdToPlan,
  planRank,
  statusRank,
  getPlanFromSubscription,
  pickBestSubscription,
  listSubscriptions,
  resolveStaleCustomerFromKV,
  cacheCustomerId,
  kvCusKey,
  invalidateBillingCaches
} from '../_lib/billing-utils.js';
import { assertStripeKeyMatchesEnvironment, redactId } from '../_lib/stripe-environment.js';
import { assertNoCrossUserStripeIds, readSubscriptionPeriod } from '../_lib/stripe-identity.js';
import { buildUpgradeCheckoutSessionBody, resolveCustomerByEmailOwnership, selectSubscriptionsToCancel, ENTITLED_SUBSCRIPTION_STATUSES } from '../_lib/billing-ownership.js';

/**
 * POST /api/upgrade-plan
 * Safely upgrades a user to a paid plan without creating duplicate subscriptions.
 */
export async function onRequest(context) {
  const { request } = context;
  const env = accountOperationEnv(context);
  const origin = request.headers.get('Origin') || '';

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders(origin, env) });
  }
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders(origin, env) });
  }

  try {
    const body = await request.json().catch(() => null);
    const targetPlanRaw = body?.targetPlan;
    const source = body?.source || 'unknown';
    const requestedReturnUrl = body?.returnUrl || request.headers.get('Referer') || '';

    const targetPlan = normalizePlan(targetPlanRaw);
    // Voice subscription plans (weekly/monthly) are valid upgrade targets so
    // existing subscribers can switch plans from /pricing without hitting
    // INVALID_PLAN. The pack stays excluded: it is a one-time payment product
    // handled by stripe-checkout (mode=payment), not a subscription change.
    if (!targetPlan || !['essential', 'pro', 'premium', 'weekly', 'monthly'].includes(targetPlan)) {
      return json({ ok: false, code: 'INVALID_PLAN' }, 400, origin, env);
    }

    if (!env.FIREBASE_PROJECT_ID || !env.STRIPE_SECRET_KEY) {
      return json({ ok: false, code: 'SERVER_CONFIG' }, 500, origin, env);
    }
    // Production is live-mode only, QA/dev test-mode only — refuse mismatches
    // before any Stripe mutation or D1 write can occur.
    const keyCheck = assertStripeKeyMatchesEnvironment(env);
    if (!keyCheck.ok) {
      console.error(`[BILLING-UPGRADE] stripe key/environment mismatch: ${keyCheck.reason}`);
      return json({ ok: false, code: 'SERVER_CONFIG' }, 503, origin, env);
    }

    const token = getBearer(request);
    if (!token) {
      return json({ ok: false, code: 'AUTH_REQUIRED' }, 401, origin, env);
    }

    let uid = null;
    let email = '';
    try {
      const authResult = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
      uid = authResult.uid;
      email = authResult.payload?.email || '';
    } catch (authError) {
      console.log('[BILLING-UPGRADE] Auth failed', {
        error: authError?.message || authError,
        name: authError?.name
      });
      return json({ ok: false, code: 'AUTH_REQUIRED' }, 401, origin, env);
    }

    const returnUrl = safeReturnUrl(requestedReturnUrl, env);

    console.log('[BILLING-UPGRADE] Request', {
      uid: redactId(uid),
      targetPlan,
      source,
      returnUrl
    });

    const { customerId, block } = await resolveCustomerId(env, uid, email);
    if (block) {
      return json({ ok: false, code: block.code, error: block.error }, block.status, origin, env);
    }
    if (!customerId) {
      return json({ ok: false, code: 'CUSTOMER_NOT_FOUND' }, 500, origin, env);
    }

    const subs = await listSubscriptions(env, customerId);
    const activeSubs = subs.filter((sub) =>
      sub && ENTITLED_SUBSCRIPTION_STATUSES.includes(sub.status)
    );

    if (activeSubs.length === 0) {
      const priceId = planToPrice(env, targetPlan);
      if (!priceId) {
        return json({ ok: false, code: 'INVALID_PLAN' }, 400, origin, env);
      }

      const sessionBody = buildUpgradeCheckoutSessionBody(env, { uid, customerId, priceId, targetPlan, returnUrl, source });

      const sessionSeed = `checkout-${targetPlan}:${(crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)}`;
      const idem = await makeUpgradeIdemKey(uid, sessionSeed);
      const sessionRes = await stripe(env, '/checkout/sessions', {
        method: 'POST',
        headers: { ...stripeFormHeaders(env), 'Idempotency-Key': idem },
        body: form(sessionBody)
      });

      if (!sessionRes.ok) {
        const errText = await sessionRes.text();
        let errData = {};
        try { errData = JSON.parse(errText); } catch (_) {}
        const stripeMessage = errData?.error?.message || errText || 'stripe_checkout_error';
        const responseStatus = sessionRes.status >= 400 && sessionRes.status < 500 ? 400 : 500;
        console.log('[BILLING-UPGRADE] Checkout session failed', {
          uid: redactId(uid),
          targetPlan,
          status: sessionRes.status,
          error: stripeMessage
        });
        return json({ ok: false, code: 'CHECKOUT_FAILED', error: stripeMessage }, responseStatus, origin, env);
      }

      const session = await sessionRes.json();
      // Only a newly created Checkout receives acquisition context. Existing
      // subscription changes keep the attribution from their original purchase.
      await saveCheckoutAttribution(env, { request, session, uid, customerId, analytics: body.analytics });
      return json({ ok: true, action: 'redirect', url: session.url }, 200, origin, env);
    }

    const { bestSub, currentPlan } = pickBestSubscription(activeSubs, env);
    const currentPlanRank = planRank(currentPlan);
    const targetPlanRank = planRank(targetPlan);
    const isTrialing = bestSub.status === 'trialing';

    if (currentPlanRank > targetPlanRank) {
      console.log('[BILLING-UPGRADE] Downgrade requested', {
        uid: redactId(uid),
        currentPlan,
        targetPlan,
        subId: redactId(bestSub.id)
      });
      const scheduleResult = await scheduleDowngrade(env, bestSub, targetPlan, source);
      if (!scheduleResult.ok) {
        return json({ ok: false, code: scheduleResult.code || 'DOWNGRADE_SCHEDULE_FAILED' }, 500, origin, env);
      }
      return json({
        ok: true,
        action: 'scheduled',
        plan: currentPlan,
        scheduledPlan: targetPlan,
        scheduledAt: scheduleResult.scheduledAt || null
      }, 200, origin, env);
    }

    if (currentPlanRank === targetPlanRank && !isTrialing) {
      console.log('[BILLING-UPGRADE] Already on plan', {
        uid: redactId(uid),
        currentPlan,
        targetPlan,
        subId: redactId(bestSub.id)
      });
      return json({ ok: false, code: 'ALREADY_ON_PLAN', plan: currentPlan }, 409, origin, env);
    }

    const item = bestSub.items?.data?.[0];
    const itemId = item?.id;
    const currentPriceId = item?.price?.id || null;
    const targetPriceId = planToPrice(env, targetPlan);

    if (!itemId || !targetPriceId) {
      console.log('[BILLING-UPGRADE] Missing subscription item or price', {
        uid: redactId(uid),
        subId: redactId(bestSub.id),
        itemId,
        targetPriceId
      });
      return json({ ok: false, code: 'SUBSCRIPTION_ITEM_MISSING' }, 500, origin, env);
    }

    const needsPriceChange = currentPriceId !== targetPriceId;
    const metadataBody = {
      'metadata[plan]': targetPlan,
      'metadata[upgrade_source]': source
    };
    const updateBody = {};

    if (needsPriceChange) {
      updateBody['items[0][id]'] = itemId;
      updateBody['items[0][price]'] = targetPriceId;
      updateBody.proration_behavior = 'always_invoice';
    }

    if (isTrialing) {
      updateBody.trial_end = 'now';
      updateBody.proration_behavior = updateBody.proration_behavior || 'always_invoice';
    }

    // A change that bills now must only take effect once that charge has
    // succeeded. With pending_if_incomplete Stripe keeps the subscription as
    // it is and reports the change under pending_update until the invoice is
    // paid; an unpaid change expires by itself. The plan metadata is stamped
    // by a second call after the change has applied, so a pending change can
    // never relabel the subscription.
    const chargesNow = !!updateBody.proration_behavior;
    if (chargesNow) {
      updateBody.payment_behavior = 'pending_if_incomplete';
      updateBody['expand[]'] = 'latest_invoice';
    } else {
      Object.assign(updateBody, metadataBody);
    }

    // The page told the customer what this request does to their card. When
    // it did not announce a charge to the saved payment method (it showed a
    // downgrade, "already on this plan" or a redirect to checkout, from a
    // plan it had stored) but Stripe's state means that charge, nothing is
    // sent: the page's plan is out of date and the customer has not agreed to
    // it. Pages that send no direction are unaffected.
    const shownDirection = typeof body?.confirmedDirection === 'string' ? body.confirmedDirection : '';
    if (chargesNow && ['down', 'same', 'checkout'].includes(shownDirection)) {
      console.log('[BILLING-UPGRADE] Page plan out of date; no charge sent', {
        uid: redactId(uid),
        subId: redactId(bestSub.id),
        currentPlan,
        targetPlan,
        shownDirection
      });
      return json({ ok: false, code: 'PLAN_OUT_OF_DATE', plan: currentPlan, targetPlan }, 409, origin, env);
    }

    const latestInvoiceId = typeof bestSub.latest_invoice === 'string'
      ? bestSub.latest_invoice
      : (bestSub.latest_invoice?.id || '');

    // An earlier attempt may have left a pending change whose invoice has been
    // paid since (a payment that settles later). A new request would ask
    // Stripe to replace that change, so wait for it instead. When its invoice
    // cannot be read, nothing is sent either.
    if (chargesNow && bestSub.pending_update) {
      const pendingInvoiceStatus = await readInvoiceStatus(env, latestInvoiceId);
      if (pendingInvoiceStatus === 'paid') {
        console.log('[BILLING-UPGRADE] Pending change already paid; waiting for Stripe to apply it', {
          uid: redactId(uid),
          subId: redactId(bestSub.id),
          currentPlan,
          targetPlan
        });
        return json({ ok: false, code: 'PAYMENT_PROCESSING', action: 'payment_processing', plan: currentPlan, targetPlan }, 409, origin, env);
      }
      if (!pendingInvoiceStatus) {
        console.error('[BILLING-UPGRADE] Pending change invoice unreadable; nothing sent', {
          uid: redactId(uid),
          subId: redactId(bestSub.id)
        });
        return json({ ok: false, code: 'BILLING_STATE_UNAVAILABLE', plan: currentPlan }, 503, origin, env);
      }
    }

    // The key covers one attempt against one billing state. A failed attempt
    // leaves a new invoice and a pending change on the subscription, so the
    // next attempt (for example after the card was replaced) reaches Stripe
    // again and replaces that pending change. Only requests that start from
    // the same billing state, such as a double click, share a key.
    const billingState = `${latestInvoiceId}:${bestSub.pending_update?.expires_at || ''}`;
    const idem = await makeUpgradeIdemKey(uid, `${bestSub.id}:${targetPlan}:${billingState}`);

    const updateRes = await stripe(env, `/subscriptions/${bestSub.id}`, {
      method: 'POST',
      headers: { ...stripeFormHeaders(env), 'Idempotency-Key': idem },
      body: form(updateBody)
    });

    if (!updateRes.ok) {
      const errText = await updateRes.text();
      let errData = {};
      try { errData = JSON.parse(errText); } catch (_) {}
      const stripeMessage = errData?.error?.message || errText || 'stripe_update_error';
      const responseStatus = updateRes.status >= 400 && updateRes.status < 500 ? 400 : 500;
      console.log('[BILLING-UPGRADE] Subscription update failed', {
        uid: redactId(uid),
        subId: redactId(bestSub.id),
        status: updateRes.status,
        error: stripeMessage
      });
      return json({ ok: false, code: 'UPDATE_FAILED', error: stripeMessage }, responseStatus, origin, env);
    }

    const updatedSub = await updateRes.json();
    await invalidateBillingCaches(env, uid);

    if (chargesNow) {
      const outcome = upgradeOutcome(updatedSub, { needsPriceChange, targetPriceId, wasTrialing: isTrialing });
      if (outcome !== 'applied') {
        // Nothing below may run: no plan write, no duplicate consolidation,
        // no usage reset. The subscription is still on its previous plan.
        const invoiceStatus = (updatedSub?.latest_invoice && typeof updatedSub.latest_invoice === 'object')
          ? (updatedSub.latest_invoice.status || 'none')
          : 'not_expanded';
        const notApplied = {
          uid: redactId(uid),
          subId: redactId(bestSub.id),
          currentPlan,
          targetPlan,
          outcome,
          subscriptionStatus: updatedSub?.status || null,
          invoiceStatus
        };
        if (outcome === 'pending') {
          console.log('[BILLING-UPGRADE] Upgrade not applied', notApplied);
          return json({
            ok: false,
            code: 'PAYMENT_REQUIRED',
            action: 'payment_required',
            plan: currentPlan,
            targetPlan,
            paymentUrl: openInvoiceUrl(updatedSub?.latest_invoice)
          }, 402, origin, env);
        }
        if (outcome === 'processing') {
          // The invoice is paid but Stripe has not applied the change yet.
          // The webhook grants the plan when it does.
          console.log('[BILLING-UPGRADE] Upgrade not applied', notApplied);
          return json({ ok: false, code: 'PAYMENT_PROCESSING', action: 'payment_processing', plan: currentPlan, targetPlan }, 409, origin, env);
        }
        console.error('[BILLING-UPGRADE] Upgrade outcome unclear; nothing granted by this request', notApplied);
        return json({ ok: false, code: 'UPDATE_NOT_APPLIED', plan: currentPlan }, 502, origin, env);
      }

      // Label the subscription now that the change is real. The plan itself
      // is read from the price, so a failure here changes nothing for the user.
      try {
        const metaIdem = await makeUpgradeIdemKey(uid, `${bestSub.id}:${targetPlan}:${billingState}:metadata`);
        const metaRes = await stripe(env, `/subscriptions/${bestSub.id}`, {
          method: 'POST',
          headers: { ...stripeFormHeaders(env), 'Idempotency-Key': metaIdem },
          body: form(metadataBody)
        });
        if (!metaRes.ok) {
          console.warn('[BILLING-UPGRADE] Metadata stamp failed (non-blocking)', redactId(bestSub.id), metaRes.status);
        }
      } catch (e) {
        console.warn('[BILLING-UPGRADE] Metadata stamp error (non-blocking)', redactId(bestSub.id), e?.message || e);
      }
    }

    // Update D1 immediately for upgrades (webhook will still confirm later)
    try {
      const guard = await assertNoCrossUserStripeIds(env, { uid, stripeCustomerId: customerId, stripeSubscriptionId: updatedSub?.id || bestSub.id });
      if (!guard.ok) {
        console.error(`[BILLING-UPGRADE] cross-user Stripe id conflict; skipping D1 write for uid=${redactId(uid)}`);
      } else {
        const subForPeriod = updatedSub?.id ? updatedSub : bestSub;
        const period = readSubscriptionPeriod(subForPeriod, { priceToPlan: (pid) => priceIdToPlan(env, pid) });
        if (period.error) {
          // Never write a guessed period. The webhook is the durable write
          // path and will surface the same ambiguity in the event ledger.
          console.error(`[BILLING-UPGRADE] subscription period unresolved (${period.error}); skipping immediate D1 write for uid=${redactId(uid)}`);
          throw new Error(`period_${period.error}`);
        }
        await updateUserPlan(env, uid, {
          plan: targetPlan,
          stripeCustomerId: customerId,
          stripeSubscriptionId: updatedSub?.id || bestSub.id,
          subscriptionStatus: updatedSub?.status || bestSub.status,
          trialEndsAt: updatedSub?.trial_end ? new Date(updatedSub.trial_end * 1000).toISOString() : null,
          currentPeriodStart: period.currentPeriodStart,
          currentPeriodEnd: period.currentPeriodEnd,
          cancelAt: (updatedSub?.cancel_at_period_end && updatedSub?.cancel_at)
            ? new Date(updatedSub.cancel_at * 1000).toISOString()
            : null,
          scheduledPlan: null,
          scheduledAt: null,
          hasEverPaid: 1
        });
      }
    } catch (e) {
      console.warn('[BILLING-UPGRADE] D1 update failed (non-blocking):', e?.message || e);
    }

    // Cancel other active subscriptions immediately to prevent duplicate billing
    await cancelOtherSubscriptions(env, activeSubs, updatedSub?.id || bestSub.id);

    // Reset usage when upgrading from trial to paid plan
    // This ensures users get a fresh start with their new plan limits
    // Use isTrialing instead of currentPlan === 'trial' because currentPlan relies on
    // subscription metadata which may be missing/incorrect, while isTrialing directly
    // checks the subscription status which is the reliable source of truth
    if (isTrialing && ['essential', 'pro', 'premium'].includes(targetPlan)) {
      console.log('[BILLING-UPGRADE] Resetting usage for trial upgrade', {
        uid: redactId(uid),
        fromPlan: currentPlan,
        toPlan: targetPlan,
        subscriptionStatus: bestSub.status
      });
      
      // Reset interview questions usage (uses feature_daily_usage table)
      await resetFeatureDailyUsage(env, uid, 'interview_questions').catch((error) => {
        console.error('[BILLING-UPGRADE] Failed to reset interview questions usage (non-blocking):', error);
      });
      
      // Reset resume feedback usage (uses usage_events table)
      await resetUsageEvents(env, uid, 'resume_feedback').catch((error) => {
        console.error('[BILLING-UPGRADE] Failed to reset resume feedback usage (non-blocking):', error);
      });
    }

    console.log('[BILLING-UPGRADE] Subscription updated', {
      uid: redactId(uid),
      targetPlan,
      subId: redactId(bestSub.id),
      customerId: redactId(customerId)
    });

    return json({
      ok: true,
      action: 'updated',
      plan: targetPlan,
      subscriptionId: updatedSub?.id || bestSub.id,
      customerId
    }, 200, origin, env);
  } catch (error) {
    console.log('[BILLING-UPGRADE] Exception', {
      message: error?.message || String(error),
      stack: error?.stack ? String(error.stack).substring(0, 200) : ''
    });
    return json({ ok: false, code: 'SERVER_ERROR' }, 500, origin, env);
  }
}

// Status of one invoice, or null when it cannot be read.
async function readInvoiceStatus(env, invoiceId) {
  if (!invoiceId) return null;
  try {
    const res = await stripe(env, `/invoices/${encodeURIComponent(invoiceId)}`);
    if (!res.ok) return null;
    const invoice = await res.json();
    return typeof invoice?.status === 'string' ? invoice.status : null;
  } catch (_) {
    return null;
  }
}

// What Stripe did with a change that bills now. 'applied' needs positive
// evidence: no pending change, the subscription shows what was asked for,
// and the invoice the change produced is paid. A pending change whose
// invoice is already paid is 'processing' (Stripe applies it shortly); any
// other pending change is waiting for the customer's payment.
function upgradeOutcome(sub, { needsPriceChange, targetPriceId, wasTrialing }) {
  if (!sub || typeof sub !== 'object') return 'unknown';
  const invoice = (sub.latest_invoice && typeof sub.latest_invoice === 'object') ? sub.latest_invoice : null;
  if (sub.pending_update) return invoice?.status === 'paid' ? 'processing' : 'pending';
  if (needsPriceChange && sub.items?.data?.[0]?.price?.id !== targetPriceId) return 'unknown';
  if (wasTrialing && sub.status === 'trialing') return 'unknown';
  if (invoice?.status !== 'paid') return 'unknown';
  return 'applied';
}

// The Stripe hosted page for the invoice an incomplete upgrade created. Only
// an open invoice on a Stripe address is passed to the browser.
function openInvoiceUrl(invoice) {
  if (!invoice || typeof invoice !== 'object' || invoice.status !== 'open') return null;
  const raw = invoice.hosted_invoice_url;
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.hostname !== 'stripe.com' && !url.hostname.endsWith('.stripe.com')) return null;
    return url.toString();
  } catch (_) {
    return null;
  }
}

function normalizePlan(plan) {
  return typeof plan === 'string' ? plan.trim().toLowerCase() : null;
}

async function resolveCustomerId(env, uid, email) {
  let customerId = null;
  let customerIdSource = null;
  let matchedCustomer = null;

  try {
    customerId = await env.JOBHACKAI_KV?.get(kvCusKey(uid));
    if (customerId) customerIdSource = 'kv';
  } catch (e) {
    console.log('[BILLING-UPGRADE] KV read error', e?.message || e);
  }

  if (!customerId) {
    try {
      const userPlan = await getUserPlanData(env, uid);
      if (userPlan?.stripeCustomerId) {
        customerId = userPlan.stripeCustomerId;
        customerIdSource = 'd1';
        await env.JOBHACKAI_KV?.put(kvCusKey(uid), customerId);
      }
    } catch (e) {
      console.log('[BILLING-UPGRADE] D1 lookup error', e?.message || e);
    }
  }

  // Validate stored customer to avoid stale IDs causing checkout failures.
  // When customerId comes from KV, D1 may have a newer valid id—check before clearing D1.
  if (customerId) {
    const resolved = await resolveStaleCustomerFromKV(env, uid, customerId, customerIdSource, '[BILLING-UPGRADE]');
    customerId = resolved.customerId;
  }

  if (!customerId && email) {
    // Same ownership rules as checkout (_lib/billing-ownership.js): email
    // matching alone never selects a customer, un-stamped matches are never
    // adopted, and an un-stamped customer with an entitled subscription
    // blocks the request — otherwise we would create a second billable
    // customer for someone who is already paying.
    const resolution = await resolveCustomerByEmailOwnership(env, uid, email);
    if (resolution.block) return { customerId: null, block: resolution.block };
    matchedCustomer = resolution.matchedCustomer;
    if (matchedCustomer?.id) {
      customerId = matchedCustomer.id;
      console.log('[BILLING-UPGRADE] Found Stripe customer by email fallback', {
        customerId: redactId(customerId),
        matchedUidPresent: !!matchedCustomer?.metadata?.firebaseUid
      });
    }
  }

  if (!customerId) {
    const res = await stripe(env, '/customers', {
      method: 'POST',
      headers: stripeFormHeaders(env),
      body: form({ email, 'metadata[firebaseUid]': uid })
    });
    if (!res.ok) {
      console.log('[BILLING-UPGRADE] Stripe customer create failed', res.status);
      return { customerId: null, block: null };
    }
    const customer = await res.json();
    customerId = customer?.id || null;
    matchedCustomer = customerId ? customer : null;
  }

  if (customerId) {
    await cacheCustomerId(env, uid, customerId);
    // No metadata backfill: every customer reaching this point is either
    // uid-owned already or was created above with metadata[firebaseUid].
  }

  return { customerId, block: null };
}

async function makeUpgradeIdemKey(uid, seed) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const raw = `${uid}:${seed}:${day}`;
    const enc = new TextEncoder();
    const buf = await crypto.subtle.digest('SHA-256', enc.encode(raw));
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${uid}:${hex.slice(0, 16)}`;
  } catch (_) {
    return `${uid}:${seed}:${Date.now()}`;
  }
}

function safeReturnUrl(returnUrl, env) {
  const fallback = env.FRONTEND_URL || 'https://dev.jobhackai.io';
  try {
    const base = new URL(fallback);
    const url = new URL(returnUrl || fallback, base);
    if (url.origin !== base.origin) return fallback;
    return url.toString();
  } catch (_) {
    return fallback;
  }
}

function stripeFormHeaders(env) {
  return {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    'Content-Type': 'application/x-www-form-urlencoded'
  };
}

function form(obj) {
  const params = new URLSearchParams();
  Object.entries(obj).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  });
  return params.toString();
}

function corsHeaders(origin, env) {
  const fallbackOrigins = ['https://dev.jobhackai.io', 'https://qa.jobhackai.io'];
  const configured = (env && env.FRONTEND_URL) ? env.FRONTEND_URL : null;
  const allowedList = configured ? [configured, ...fallbackOrigins] : fallbackOrigins;
  const allowed = origin && allowedList.includes(origin) ? origin : (configured || 'https://dev.jobhackai.io');
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Vary': 'Origin',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  };
}

function json(body, status, origin, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(origin, env)
  });
}

async function cancelOtherSubscriptions(env, subs, keepSubId) {
  const toCancel = selectSubscriptionsToCancel(subs, keepSubId);
  for (const sub of toCancel) {
    try {
      const res = await stripe(env, `/subscriptions/${sub.id}`, { method: 'DELETE' });
      if (!res.ok) {
        console.warn('[BILLING-UPGRADE] Failed to cancel extra subscription', redactId(sub.id), res.status);
      }
    } catch (e) {
      console.warn('[BILLING-UPGRADE] Error canceling extra subscription', redactId(sub.id), e?.message || e);
    }
  }
}

async function scheduleDowngrade(env, sub, targetPlan, source) {
  const targetPriceId = planToPrice(env, targetPlan);
  if (!targetPriceId) {
    return { ok: false, code: 'INVALID_PLAN' };
  }

  const item = sub?.items?.data?.[0];
  const currentPriceId = item?.price?.id || null;
  const quantity = item?.quantity || 1;
  // Period fields may live on the subscription root or on subscription items
  // depending on the (unpinned) Stripe API version — Stripe wants epoch seconds here.
  const period = readSubscriptionPeriod(sub, { priceToPlan: (pid) => priceIdToPlan(env, pid) });
  if (period.error) {
    // Scheduling a downgrade against a guessed period would set the phase
    // boundary wrong; fail clearly instead.
    return { ok: false, code: 'SUBSCRIPTION_PERIOD_UNRESOLVED' };
  }
  const periodStart = period.currentPeriodStart
    ? Math.floor(Date.parse(period.currentPeriodStart) / 1000)
    : Math.floor(Date.now() / 1000);
  const periodEnd = period.currentPeriodEnd
    ? Math.floor(Date.parse(period.currentPeriodEnd) / 1000)
    : null;
  if (!currentPriceId || !periodEnd) {
    return { ok: false, code: 'SUBSCRIPTION_ITEM_MISSING' };
  }

  let scheduleId = sub.schedule || null;
  if (!scheduleId) {
    const createRes = await stripe(env, '/subscription_schedules', {
      method: 'POST',
      headers: stripeFormHeaders(env),
      body: form({ from_subscription: sub.id })
    });
    if (!createRes.ok) {
      return { ok: false, code: 'SCHEDULE_CREATE_FAILED' };
    }
    const created = await createRes.json();
    scheduleId = created?.id || null;
  }

  if (!scheduleId) {
    return { ok: false, code: 'SCHEDULE_CREATE_FAILED' };
  }

  const updateBody = {
    end_behavior: 'release',
    'phases[0][items][0][price]': currentPriceId,
    'phases[0][items][0][quantity]': quantity,
    'phases[0][start_date]': periodStart,
    'phases[0][end_date]': periodEnd,
    'phases[1][items][0][price]': targetPriceId,
    'phases[1][items][0][quantity]': quantity,
    'phases[1][start_date]': periodEnd,
    'phases[1][proration_behavior]': 'none',
    'metadata[scheduled_plan]': targetPlan,
    'metadata[upgrade_source]': source || 'unknown'
  };

  const updateRes = await stripe(env, `/subscription_schedules/${scheduleId}`, {
    method: 'POST',
    headers: stripeFormHeaders(env),
    body: form(updateBody)
  });

  if (!updateRes.ok) {
    return { ok: false, code: 'SCHEDULE_UPDATE_FAILED' };
  }

  return {
    ok: true,
    scheduledAt: new Date(periodEnd * 1000).toISOString()
  };
}
