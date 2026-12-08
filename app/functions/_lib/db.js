import { saveCookieConsent } from './consent-storage.js';
/**
 * D1 Database Helper for JobHackAI
 * 
 * Provides simple wrappers around the D1 binding (env.DB) for:
 * - User management (getOrCreateUserByAuthId)
 * - Resume session tracking (createResumeSession)
 * - Feedback session storage (createFeedbackSession)
 * - Usage event logging (logUsageEvent)
 * - History retrieval (getResumeFeedbackHistory)
 * 
 * Design principles:
 * - Small and boring - no ORMs or heavy abstractions
 * - Assumes env.DB is correctly bound per environment (DEV/QA/PROD)
 * - Uses TEXT for dates (ISO 8601 format) for SQLite/D1 compatibility
 */

import { sanitizeRoleSpecificFeedback } from './feedback-validator.js';
import { tombstoneEmailHash } from './tombstone-email.js';
import { redactId } from './stripe-environment.js';

/**
 * Resolve the D1 binding from the environment.
 *
 * Some environments bind D1 under a name other than `DB` (e.g. `JOBHACKAI_DB`).
 * To prevent silent persistence failures, we resolve from a small allowlist.
 */
const DB_BINDING_NAMES = ['DB', 'JOBHACKAI_DB', 'INTERVIEW_QUESTIONS_DB', 'IQ_D1'];

// Subscription plans that mark has_ever_paid when written: legacy tiers plus
// the dev0 voice subscriptions. Shared by updateUserPlan and the batch-safe
// buildUserPlanUpdateStatement so the two write paths cannot drift. The
// Interview Pack is a one-time purchase: its grant sets has_ever_paid itself
// (voice-entitlements.js) and never flows through a plan update.
export const PAID_SUBSCRIPTION_PLANS = new Set(['weekly', 'monthly', 'essential', 'pro', 'premium']);

export function getDb(env) {
  if (!env) return null;
  const direct = env.DB;
  if (direct && typeof direct.prepare === 'function') return direct;
  for (const name of DB_BINDING_NAMES) {
    const candidate = env[name];
    if (candidate && typeof candidate.prepare === 'function') return candidate;
  }
  return null;
}

// Refuse recreation atomically with the insert. A separate tombstone read
// (including the webhook's early check) can race deletion intent. Both tables
// are required: missing schema must fail closed. Existing-row mutations still
// require full request/webhook operation admission. Binds: auth_id, auth_id.
const USER_CREATION_FENCE = `WHERE NOT EXISTS (
  SELECT 1 FROM account_deletion_admissions WHERE auth_id = ?
) AND NOT EXISTS (
  SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?
)`;

function hasEmail(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Before migration 037 the welcome email marker column does not exist.
const WELCOME_MARKER_MISSING = /no such column: welcome_email_sent_at\b/;

function selectIdentity(db, authId, withMarker) {
  const columns = withMarker ? 'id, email, welcome_email_sent_at' : 'id, email';
  return db.prepare(`SELECT ${columns} FROM users WHERE auth_id = ?`).bind(authId).first();
}

async function findUserByAuthId(db, authId) {
  // First, try with plan column (new schema)
  try {
    return await db.prepare(
      'SELECT id, auth_id, email, plan, created_at, updated_at FROM users WHERE auth_id = ?'
    ).bind(authId).first();
  } catch (planError) {
    // If plan column doesn't exist, try without it (fallback for pre-migration state)
    if (planError.message && planError.message.includes('no such column: plan')) {
      console.warn('[DB] Plan column not found, using fallback query. Migration 007 may need to be run.');
      const existing = await db.prepare(
        'SELECT id, auth_id, email, created_at, updated_at FROM users WHERE auth_id = ?'
      ).bind(authId).first();
      // Add plan property with default value
      if (existing) {
        existing.plan = 'free';
      }
      return existing;
    }
    throw planError;
  }
}

// Inserts the user behind the deletion fence. Returns null when nothing was
// inserted: the fence refused creation, or a concurrent first request already
// created the row (ON CONFLICT DO NOTHING). last_login_at is written only for
// user initiated requests, so background creation never records a sign in.
async function insertUserBehindDeletionFence(db, authId, email, recordLogin) {
  const returning = 'RETURNING id, auth_id, email, created_at, updated_at';
  if (recordLogin) {
    try {
      return await db.prepare(
        `INSERT INTO users (auth_id, email, last_login_at)
         SELECT ?, ?, datetime('now') ${USER_CREATION_FENCE}
         ON CONFLICT(auth_id) DO NOTHING
         ${returning}`
      ).bind(authId, email, authId, authId).first();
    } catch (insertErr) {
      if (!/(?:no such column:|no column named) last_login_at\b/.test(insertErr.message || '')) {
        throw insertErr;
      }
      console.warn('[DB] last_login_at column not yet migrated, inserting without it');
    }
  }
  return db.prepare(
    `INSERT INTO users (auth_id, email)
     SELECT ?, ? ${USER_CREATION_FENCE}
     ON CONFLICT(auth_id) DO NOTHING
     ${returning}`
  ).bind(authId, email, authId, authId).first();
}

/**
 * Make sure the D1 user record exists for a verified Firebase identity and
 * carries its Firebase email. The API middleware calls this for every
 * authenticated request, inside account operation admission, so the record
 * exists from the first verified sign in request onward.
 *
 * Writes only auth_id and email (exactly as Firebase records it). It never
 * writes last_login_at, last_activity_at, terms, credits or interview data, so
 * creating or repairing a record never manufactures user activity. A non blank
 * email is never replaced here; email changes stay with getOrCreateUserByAuthId.
 * The deletion fence applies to creation and to filling a blank email.
 *
 * With { welcomeEmail: true } the same read also returns the welcome email
 * state (migration 037's marker), so an account already welcomed costs the
 * API middleware no extra query: 'due' (marker NULL), 'done', or 'unknown'
 * while the column does not exist yet. A missing column never breaks the
 * identity sync: the read falls back to the columns it always had.
 *
 * @returns {Promise<{outcome: 'present'|'created'|'email_filled'|'blocked_by_deletion'|'unavailable',
 *   welcomeEmail?: 'due'|'done'|'unknown'}>} Database errors are thrown for the caller to log.
 */
export async function ensureUserIdentity(env, authId, email = null, { welcomeEmail = false } = {}) {
  const db = getDb(env);
  if (!db || typeof authId !== 'string' || !authId) return { outcome: 'unavailable' };
  const firebaseEmail = hasEmail(email) ? email : null;

  let withMarker = welcomeEmail === true;
  let existing;
  try {
    existing = await selectIdentity(db, authId, withMarker);
  } catch (error) {
    if (!withMarker || !WELCOME_MARKER_MISSING.test(String(error?.message))) throw error;
    withMarker = false;
    existing = await selectIdentity(db, authId, false);
  }
  const welcome = row => welcomeEmail !== true ? {}
    : { welcomeEmail: !withMarker ? 'unknown' : row?.welcome_email_sent_at == null ? 'due' : 'done' };
  if (existing && (hasEmail(existing.email) || !firebaseEmail)) return { outcome: 'present', ...welcome(existing) };

  // One statement: create the row, or fill a blank email on a row created
  // concurrently or earlier without one. Nothing else on an existing row changes.
  const written = await db.prepare(
    `INSERT INTO users (auth_id, email)
     SELECT ?, ? ${USER_CREATION_FENCE}
     ON CONFLICT(auth_id) DO UPDATE SET email = excluded.email, updated_at = datetime('now')
       WHERE (users.email IS NULL OR TRIM(users.email) = '') AND excluded.email IS NOT NULL
     RETURNING id`
  ).bind(authId, firebaseEmail, authId, authId).first();
  // A record created here has no marker yet: due.
  if (written) return { outcome: existing ? 'email_filled' : 'created', ...welcome(existing) };

  // Nothing written: a concurrent request already completed the row, or the
  // deletion fence refused it. A row still missing, or still without the email
  // we had, means the fence refused.
  const current = await selectIdentity(db, authId, withMarker);
  const complete = current && (hasEmail(current.email) || !firebaseEmail);
  return complete ? { outcome: 'present', ...welcome(current) } : { outcome: 'blocked_by_deletion' };
}

/**
 * Get or create a user by Firebase auth ID
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {string|null} email - User email (optional)
 * @returns {Promise<Object>} User record { id, auth_id, email, created_at, updated_at }
 */
export async function getOrCreateUserByAuthId(env, authId, email = null, { updateActivity = true } = {}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    // Try to find existing user
    const existing = await findUserByAuthId(db, authId);

    if (existing) {
      // Refresh last_login_at and clear any pending deletion warning for
      // user-initiated requests. Background callers (webhooks, cron) pass
      // updateActivity: false to avoid falsely resetting inactivity timers.
      //
      // Debounce: Only write last_login_at if the last update was >1 hour ago.
      // This saves ~80% of D1 writes from auth without affecting retention logic.
      let shouldWriteActivity = updateActivity;
      let debounceKey = null;
      if (shouldWriteActivity && env) {
        try {
          const kv = env.JOBHACKAI_KV;
          if (kv) {
            debounceKey = `loginDebounce:${authId}`;
            const lastWrite = await kv.get(debounceKey);
            if (lastWrite) {
              // Already wrote within the last hour — skip the D1 write
              shouldWriteActivity = false;
            }
            // Note: KV debounce key will be set AFTER successful D1 write
          }
        } catch (debounceErr) {
          // KV failure is non-fatal — fall through to always write
          console.warn('[DB] Login debounce check failed (non-fatal):', debounceErr.message);
        }
      }

      if (email && email !== existing.email) {
        try {
          if (shouldWriteActivity) {
            await db.prepare(
              'UPDATE users SET email = ?, last_login_at = datetime(\'now\'), deletion_warning_sent_at = NULL, updated_at = datetime(\'now\') WHERE id = ?'
            ).bind(email, existing.id).run();
            // Set debounce key only after successful D1 write
            if (debounceKey && env?.JOBHACKAI_KV) {
              try {
                await env.JOBHACKAI_KV.put(debounceKey, '1', { expirationTtl: 3600 });
              } catch (kvErr) {
                // KV write failure is non-fatal — debounce key will be set on next successful write
                console.warn('[DB] Failed to set debounce key after D1 write (non-fatal):', kvErr.message);
              }
            }
          } else {
            await db.prepare(
              'UPDATE users SET email = ?, updated_at = datetime(\'now\') WHERE id = ?'
            ).bind(email, existing.id).run();
          }
        } catch (colErr) {
          if (colErr.message && colErr.message.includes('no such column')) {
            console.warn('[DB] Activity columns not yet migrated, falling back');
            await db.prepare(
              'UPDATE users SET email = ?, updated_at = datetime(\'now\') WHERE id = ?'
            ).bind(email, existing.id).run();
          } else {
            throw colErr;
          }
        }
        existing.email = email;
        existing.updated_at = new Date().toISOString();
      } else if (shouldWriteActivity) {
        try {
          await db.prepare(
            'UPDATE users SET last_login_at = datetime(\'now\'), deletion_warning_sent_at = NULL WHERE id = ?'
          ).bind(existing.id).run();
          // Set debounce key only after successful D1 write
          if (debounceKey && env?.JOBHACKAI_KV) {
            try {
              await env.JOBHACKAI_KV.put(debounceKey, '1', { expirationTtl: 3600 });
            } catch (kvErr) {
              // KV write failure is non-fatal — debounce key will be set on next successful write
              console.warn('[DB] Failed to set debounce key after D1 write (non-fatal):', kvErr.message);
            }
          }
        } catch (colErr) {
          if (colErr.message && colErr.message.includes('no such column')) {
            console.warn('[DB] Activity columns not yet migrated, skipping last_login_at update');
          } else {
            throw colErr;
          }
        }
      }
      return existing;
    }

    const result = await insertUserBehindDeletionFence(db, authId, email, updateActivity);
    if (!result) {
      // Nothing inserted: a concurrent first request created the row (ON
      // CONFLICT DO NOTHING), or the fence refused creation. Only a row that is
      // still missing means refusal. A concurrent row goes once more through the
      // existing-row path above, so email and activity handling stay identical.
      if (await findUserByAuthId(db, authId)) {
        return getOrCreateUserByAuthId(env, authId, email, { updateActivity });
      }
      throw new Error('account_creation_blocked_by_deletion');
    }

    // Add plan property if it wasn't returned (pre-migration state)
    if (!result.plan) {
      result.plan = 'free';
    }

    console.log('[DB] Created new user:', { id: result.id, authId });
    return result;
  } catch (error) {
    console.error('[DB] Error in getOrCreateUserByAuthId:', error);
    throw error;
  }
}

/**
 * Get user plan from D1 (source of truth)
 * Returns the effective plan, accounting for scheduled plan changes that have taken effect
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<string>} Plan name ('free', 'trial', 'essential', 'pro', 'premium')
 */
export async function getUserPlan(env, authId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available, defaulting to free');
    return 'free';
  }

  try {
    const user = await db.prepare(
      'SELECT plan, scheduled_plan, scheduled_at FROM users WHERE auth_id = ?'
    ).bind(authId).first();
    
    if (!user) return 'free';
    
    // Calculate effective plan - check if scheduled change has taken effect
    let effectivePlan = user.plan || 'free';
    if (user.scheduled_plan && user.scheduled_at) {
      const now = new Date();
      const scheduledDate = new Date(user.scheduled_at);
      if (now >= scheduledDate) {
        // Scheduled change has already taken effect, use the scheduled plan
        effectivePlan = user.scheduled_plan;
      }
    }
    
    return effectivePlan;
  } catch (error) {
    console.error('[DB] Error in getUserPlan:', error);
    return 'free';
  }
}

/**
 * Update user plan in D1
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {Object} planData - Plan update data
 * @param {string} planData.plan - Plan name
 * @param {string|null} planData.stripeCustomerId - Stripe customer ID
 * @param {string|null} planData.stripeSubscriptionId - Stripe subscription ID
 * @param {string|null} planData.subscriptionStatus - Subscription status
 * @param {string|null} planData.trialEndsAt - ISO 8601 datetime
 * @param {string|null} planData.currentPeriodEnd - ISO 8601 datetime
 * @param {string|null} planData.cancelAt - ISO 8601 datetime
 * @param {string|null} planData.scheduledPlan - Scheduled plan change
 * @param {string|null} planData.scheduledAt - ISO 8601 datetime for scheduled change
 * @param {number|boolean|null} planData.hasEverPaid - Whether user has ever been on a paid plan (1/true)
 * @param {number|boolean|null} planData.has_ever_paid - Alias for hasEverPaid
 * @returns {Promise<boolean>} Success
 */
export async function updateUserPlan(env, authId, {
  plan,
  stripeCustomerId = undefined,
  stripeSubscriptionId = undefined,
  subscriptionStatus = undefined,
  trialEndsAt = undefined,
  currentPeriodStart = undefined,
  currentPeriodEnd = undefined,
  cancelAt = undefined,
  scheduledPlan = undefined,
  scheduledAt = undefined,
  planEventTimestamp = undefined, // ISO 8601 datetime string from Stripe event.created
  // A write that says nothing about the plan (the customer id cache) must not
  // move plan_updated_at: the webhook orders Stripe events against it, and a
  // later timestamp there makes it skip a real plan event that is still on
  // its way.
  keepPlanTimestamp = false,
  hasEverPaid = undefined,
  has_ever_paid = undefined
}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false;
  }

  try {
    // Look up user — do NOT auto-create. Auto-creating here would resurrect
    // users deleted by /api/user/delete when a follow-on Stripe webhook
    // (customer.subscription.deleted) fires after the users row is removed.
    const existingUser = await db.prepare(
      'SELECT id FROM users WHERE auth_id = ?'
    ).bind(authId).first();
    if (!existingUser) {
      console.warn('[DB] updateUserPlan: user not found, skipping plan update for:', redactId(authId));
      return false;
    }

    // Build UPDATE query dynamically to only set provided fields
    const updates = [];
    const binds = [];

    if (plan !== undefined) {
      updates.push('plan = ?');
      binds.push(plan);
    }
    if (stripeCustomerId !== undefined) {
      updates.push('stripe_customer_id = ?');
      binds.push(stripeCustomerId);
    }
    if (stripeSubscriptionId !== undefined) {
      updates.push('stripe_subscription_id = ?');
      binds.push(stripeSubscriptionId);
    }
    if (subscriptionStatus !== undefined) {
      updates.push('subscription_status = ?');
      binds.push(subscriptionStatus);
    }
    if (trialEndsAt !== undefined) {
      updates.push('trial_ends_at = ?');
      binds.push(trialEndsAt);
    }
    if (currentPeriodEnd !== undefined) {
      updates.push('current_period_end = ?');
      binds.push(currentPeriodEnd);
    }
    if (currentPeriodStart !== undefined) {
      // Databases that have not run migration 022 lack this column; skip it
      // gracefully so this code can deploy before the migration is applied.
      let hasPeriodStartColumn = true;
      try {
        await db.prepare('SELECT current_period_start FROM users LIMIT 1').first();
      } catch (colErr) {
        const msg = String(colErr?.message || '').toLowerCase();
        if (msg.includes('no such column') || msg.includes('unknown column') || msg.includes('no such')) {
          hasPeriodStartColumn = false;
        } else {
          throw colErr;
        }
      }
      if (hasPeriodStartColumn) {
        updates.push('current_period_start = ?');
        binds.push(currentPeriodStart);
      }
    }
    if (cancelAt !== undefined) {
      updates.push('cancel_at = ?');
      binds.push(cancelAt);
    }
    if (scheduledPlan !== undefined) {
      updates.push('scheduled_plan = ?');
      binds.push(scheduledPlan);
    }
    if (scheduledAt !== undefined) {
      updates.push('scheduled_at = ?');
      binds.push(scheduledAt);
    }

    const paidPlans = PAID_SUBSCRIPTION_PLANS;
    const normalizedHasEverPaid = hasEverPaid !== undefined ? hasEverPaid : has_ever_paid;
    const shouldMarkEverPaid = (plan !== undefined && paidPlans.has(plan))
      || (normalizedHasEverPaid !== undefined && Number(normalizedHasEverPaid) === 1);
    if (shouldMarkEverPaid) {
      let hasEverPaidColumn = true;
      try {
        await db.prepare(
          'SELECT has_ever_paid FROM users WHERE auth_id = ?'
        ).bind(authId).first();
      } catch (colErr) {
        const msg = String(colErr?.message || '').toLowerCase();
        if (msg.includes('no such column') || msg.includes('unknown column') || msg.includes('no such')) {
          hasEverPaidColumn = false;
        } else {
          throw colErr;
        }
      }
      if (hasEverPaidColumn) {
        updates.push('has_ever_paid = ?');
        binds.push(1);
      }
    }

    // Always update timestamps
    // Use planEventTimestamp if provided (from Stripe event.created), otherwise use current time
    let timestampUpdates = 1;
    if (planEventTimestamp !== undefined) {
      updates.push('plan_updated_at = ?');
      binds.push(planEventTimestamp);
      timestampUpdates += 1;
    } else if (!keepPlanTimestamp) {
      updates.push('plan_updated_at = datetime(\'now\')');
      timestampUpdates += 1;
    }
    updates.push('updated_at = datetime(\'now\')');

    if (updates.length === timestampUpdates) {
      // Only timestamps to update - nothing to do
      return true;
    }

    binds.push(authId);

    const query = `UPDATE users SET ${updates.join(', ')} WHERE auth_id = ?`;
    await db.prepare(query).bind(...binds).run();

    console.log('[DB] Updated user plan:', { authId: redactId(authId), plan });
    return true;
  } catch (error) {
    const errMsg = String(error?.message || '');
    if (errMsg.includes('UNIQUE constraint failed')) {
      // Migration 023's partial unique indexes refused a write that would
      // have attached this Stripe customer/subscription id to a second user.
      // Distinct marker so operators can tell this apart from generic errors.
      const column = errMsg.includes('stripe_customer_id') ? 'stripe_customer_id'
        : errMsg.includes('stripe_subscription_id') ? 'stripe_subscription_id'
        : 'unknown';
      console.error(`[DB] updateUserPlan unique-conflict: write refused by index on ${column}`);
    } else {
      console.error('[DB] Error in updateUserPlan:', error);
    }
    return false;
  }
}

/**
 * Build (without executing) the users-row UPDATE for a plan change, for use
 * inside a single atomic db.batch() alongside the webhook event ledger's
 * processed-mark. Mirrors updateUserPlan's column semantics (undefined =
 * skip, null = write NULL) but performs no reads and no column probes:
 * migration 022 is a hard pre-deploy dependency of the code that calls this,
 * so current_period_start and has_ever_paid are guaranteed present.
 *
 * Returns null when there is nothing beyond timestamps to write.
 */
export function buildUserPlanUpdateStatement(db, authId, {
  plan,
  stripeCustomerId = undefined,
  stripeSubscriptionId = undefined,
  subscriptionStatus = undefined,
  trialEndsAt = undefined,
  currentPeriodStart = undefined,
  currentPeriodEnd = undefined,
  cancelAt = undefined,
  scheduledPlan = undefined,
  scheduledAt = undefined,
  planEventTimestamp = undefined,
  hasEverPaid = undefined
} = {}) {
  if (!db || !authId) return null;

  const updates = [];
  const binds = [];
  const push = (column, value) => { updates.push(`${column} = ?`); binds.push(value); };

  if (plan !== undefined) push('plan', plan);
  if (stripeCustomerId !== undefined) push('stripe_customer_id', stripeCustomerId);
  if (stripeSubscriptionId !== undefined) push('stripe_subscription_id', stripeSubscriptionId);
  if (subscriptionStatus !== undefined) push('subscription_status', subscriptionStatus);
  if (trialEndsAt !== undefined) push('trial_ends_at', trialEndsAt);
  if (currentPeriodStart !== undefined) push('current_period_start', currentPeriodStart);
  if (currentPeriodEnd !== undefined) push('current_period_end', currentPeriodEnd);
  if (cancelAt !== undefined) push('cancel_at', cancelAt);
  if (scheduledPlan !== undefined) push('scheduled_plan', scheduledPlan);
  if (scheduledAt !== undefined) push('scheduled_at', scheduledAt);

  const paidPlans = PAID_SUBSCRIPTION_PLANS;
  if ((plan !== undefined && paidPlans.has(plan)) || (hasEverPaid !== undefined && Number(hasEverPaid) === 1)) {
    push('has_ever_paid', 1);
  }

  if (updates.length === 0) return null;

  if (planEventTimestamp !== undefined) {
    push('plan_updated_at', planEventTimestamp);
  } else {
    updates.push("plan_updated_at = datetime('now')");
  }
  updates.push("updated_at = datetime('now')");

  binds.push(authId);
  return db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE auth_id = ?`).bind(...binds);
}

/**
 * Batch-safe variants of resetFeatureDailyUsage / resetUsageEvents: the user
 * lookup is folded into a subquery so the DELETE can ride inside the same
 * atomic db.batch() as the plan write it belongs to (trial conversion).
 * A missing user row makes the subquery NULL, deleting nothing.
 */
export function buildResetFeatureDailyUsageStatement(db, authId, feature) {
  if (!db || !authId) return null;
  return db.prepare(
    'DELETE FROM feature_daily_usage WHERE user_id = (SELECT id FROM users WHERE auth_id = ?1) AND feature = ?2'
  ).bind(authId, feature);
}

export function buildResetUsageEventsStatement(db, authId, feature) {
  if (!db || !authId) return null;
  return db.prepare(
    'DELETE FROM usage_events WHERE user_id = (SELECT id FROM users WHERE auth_id = ?1) AND feature = ?2'
  ).bind(authId, feature);
}

/**
 * Write a tombstone for a deleted user so delayed Stripe webhooks don't recreate the row.
 * D1 is authoritative; callers should also write to KV (deleted:${uid}) as best-effort cache.
 * The email column keeps only a one way hash of the normalized address
 * (tombstone-email.js), never the address itself.
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {string|null} email Address to hash for trial protection
 * @returns {Promise<boolean>} True if tombstone was written, false on error
 */
export async function writeDeletedTombstone(env, authId, email = null) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available for tombstone write');
    return false;
  }
  try {
    // Try with email column (migration 018)
    const emailHash = await tombstoneEmailHash(email);
    await db.prepare(
      'INSERT OR REPLACE INTO deleted_auth_ids (auth_id, email, deleted_at) VALUES (?, ?, datetime(\'now\'))'
    ).bind(authId, emailHash).run();
    return true;
  } catch (error) {
    // Fallback for pre-migration 018 environments where email column doesn't exist.
    // SQLite reports a missing INSERT column as "has no column named email".
    const msg = String(error?.message || '').toLowerCase();
    if (msg.includes('no such column') || msg.includes('no column named') || msg.includes('unknown column') || msg.includes('no such')) {
      try {
        console.warn('[DB] Email column not found in deleted_auth_ids, using fallback query. Migration 018 may need to be run.');
        await db.prepare(
          'INSERT OR REPLACE INTO deleted_auth_ids (auth_id, deleted_at) VALUES (?, datetime(\'now\'))'
        ).bind(authId).run();
        return true;
      } catch (fallbackErr) {
        console.error('[DB] Error writing deleted tombstone (fallback):', fallbackErr);
        return false;
      }
    }
    console.error('[DB] Error writing deleted tombstone:', error);
    return false;
  }
}

/**
 * Check if a user was intentionally deleted (tombstone exists in D1).
 * Used by Stripe webhook to avoid recreating users when KV tombstone is unavailable.
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<boolean>} True if tombstone exists
 */
export async function isDeletedUser(env, authId) {
  const db = getDb(env);
  if (!db) return false;
  try {
    const row = await db.prepare(
      'SELECT 1 FROM deleted_auth_ids WHERE auth_id = ?'
    ).bind(authId).first();
    return !!row;
  } catch (error) {
    console.warn('[DB] Error checking deleted tombstone:', error?.message || error);
    return false;
  }
}

/**
 * Get full user plan data including subscription metadata
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<Object|null>} User plan data or null
 */
export async function getUserPlanData(env, authId) {
  const db = getDb(env);
  if (!db) {
    return null;
  }

  try {
    const user = await db.prepare(
      `SELECT plan, stripe_customer_id, stripe_subscription_id, subscription_status,
              trial_ends_at, current_period_end, cancel_at, scheduled_plan, scheduled_at,
              plan_updated_at
       FROM users WHERE auth_id = ?`
    ).bind(authId).first();

    if (!user) return null;

    // Calculate effective plan - check if scheduled change has taken effect
    let effectivePlan = user.plan || 'free';
    let scheduledPlanChange = null;
    if (user.scheduled_plan && user.scheduled_at) {
      const now = new Date();
      const scheduledDate = new Date(user.scheduled_at);
      if (now >= scheduledDate) {
        // Scheduled change has already taken effect, use the scheduled plan as effective
        effectivePlan = user.scheduled_plan;
        // Do not expose scheduledPlanChange if the effective date has passed
        scheduledPlanChange = null;
      } else {
        // Scheduled change is in the future — expose it to the API consumer
        scheduledPlanChange = {
          newPlan: user.scheduled_plan,
          effectiveDate: user.scheduled_at
        };
      }
    }

    return {
      plan: effectivePlan, // Return effective plan, not raw plan
      stripeCustomerId: user.stripe_customer_id,
      stripeSubscriptionId: user.stripe_subscription_id,
      subscriptionStatus: user.subscription_status,
      trialEndsAt: user.trial_ends_at,
      currentPeriodEnd: user.current_period_end,
      cancelAt: user.cancel_at,
      scheduledPlanChange,
      planUpdatedAt: user.plan_updated_at
    };
  } catch (error) {
    console.error('[DB] Error in getUserPlanData:', error);
    return null;
  }
}

/**
 * Check if user is eligible for a trial (D1 is source of truth)
 * A user is eligible if they are on the free plan, have never had a trial (trial_ends_at IS NULL),
 * and have not previously paid (has_ever_paid = 0).
 * When no user row exists, checks deleted_auth_ids by email to prevent trial re-use
 * for returning users who register under a new Firebase UID after account deletion.
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {string} email - Optional email address to check against deleted_auth_ids
 * @returns {Promise<boolean>}
 */
export async function isTrialEligible(env, authId, email = null) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    // Surface the error to callers so they can decide (checkout should return 500)
    throw new Error('D1 binding not available');
  }
  try {
    // Check email tombstone first (migration 018) - this must run regardless of whether
    // a user row exists, since getOrCreateUserByAuthId may have already created a user
    // row from other API endpoints before checkout is reached.
    if (email) {
      try {
        // Tombstones store a one way hash of the normalized address, so the
        // same address in another case or with spaces still matches.
        // REMOVE AFTER TOMBSTONE CONVERSION: the raw match (second value) only
        // covers rows written before hashing. Drop it once the inactive account
        // cleaner reports tombstones.remaining = 0 in every environment.
        const emailHash = await tombstoneEmailHash(email);
        const deletedRow = await db.prepare(
          'SELECT 1 FROM deleted_auth_ids WHERE email IN (?, ?)'
        ).bind(emailHash, email).first();
        if (deletedRow) {
          // Email exists in deleted_auth_ids — user previously deleted account, not eligible for trial
          return false;
        }
      } catch (emailColErr) {
        // Gracefully handle pre-migration 018 environments where email column doesn't exist
        const msg = String(emailColErr?.message || '').toLowerCase();
        if (msg.includes('no such column') || msg.includes('unknown column') || msg.includes('no such')) {
          // Column doesn't exist yet - skip email tombstone check (migration 018 not applied)
          console.warn('[DB] Email column not found in deleted_auth_ids, skipping email tombstone check. Migration 018 may need to be run.');
        } else {
          // Re-throw unexpected errors
          throw emailColErr;
        }
      }
    }

    // Read core columns first (present in migration 007)
    const user = await db.prepare(
      'SELECT plan, trial_ends_at FROM users WHERE auth_id = ?'
    ).bind(authId).first();
    if (!user) {
      // No user row — new user is eligible for trial (email check already passed above)
      return true;
    }
    const isOnFreePlan = (user.plan || 'free') === 'free';
    const hadTrial = user.trial_ends_at !== null;
    // has_ever_paid may be added in a later migration (e.g., Migration 010).
    // Attempt to read it; if the column doesn't exist, treat as not paid (0).
    let everPaid = 0;
    try {
      const paidRow = await db.prepare(
        'SELECT has_ever_paid FROM users WHERE auth_id = ?'
      ).bind(authId).first();
      if (paidRow && paidRow.has_ever_paid !== undefined && paidRow.has_ever_paid !== null) {
        everPaid = Number(paidRow.has_ever_paid) === 1 ? 1 : 0;
      }
    } catch (colErr) {
      // If column missing, treat as not paid. Re-throw unexpected errors.
      const msg = String(colErr?.message || '').toLowerCase();
      if (msg.includes('no such column') || msg.includes('unknown column') || msg.includes('no such')) {
        everPaid = 0;
      } else {
        throw colErr;
      }
    }
    return isOnFreePlan && !hadTrial && everPaid === 0;
  } catch (error) {
    console.error('[DB] Error in isTrialEligible:', error);
    // Propagate error to caller so it can return a 500 and avoid misleading 400s
    throw error;
  }
}

/**
 * Atomic attempt to reserve a free ATS usage (returns true if succeeded, false if already used)
 * Uses a unique partial index on (user_id, feature) WHERE feature='ats_score' to enforce one-time use.
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @returns {Promise<boolean>} True if claim succeeded, false if already used
 */
export async function claimFreeATSUsage(env, userId) {
  const db = getDb(env);
  if (!db) throw new Error('D1 unavailable');
  try {
    await db.prepare(`
      INSERT INTO usage_events (user_id, feature, tokens_used, meta_json, created_at)
      VALUES (?, 'ats_score', null, NULL, datetime('now'))
    `).bind(userId).run();
    return true;
  } catch (e) {
    const msg = String(e?.message || '').toLowerCase();
    if (msg.includes('unique') || msg.includes('constraint') || msg.includes('duplicate')) {
      return false;
    }
    throw e;
  }
}

/**
 * Create a resume session
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {Object} options - Session options
 * @param {string|null} options.title - User-friendly title
 * @param {string|null} options.role - Target role (job title)
 * @param {string|null} options.rawTextLocation - KV key for resume text (e.g., "resume:${resumeId}")
 * @returns {Promise<Object>} Resume session { id, user_id, title, role, created_at, raw_text_location }
 */
export async function createResumeSession(env, userId, { title = null, role = null, rawTextLocation = null } = {}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    // Try with updated_at first (migration 016 adds the column via ALTER TABLE
    // which can't set an expression default in SQLite, so we set it explicitly)
    let result;
    try {
      result = await db.prepare(
        `INSERT INTO resume_sessions (user_id, title, role, raw_text_location, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         RETURNING id, user_id, title, role, created_at, updated_at, raw_text_location`
      ).bind(userId, title, role, rawTextLocation).first();
    } catch (colErr) {
      const msg = colErr?.message || '';
      if (msg.includes('no such column')) {
        console.warn('[DB] createResumeSession: updated_at column not found (migration 016 not applied), inserting without it');
        result = await db.prepare(
          `INSERT INTO resume_sessions (user_id, title, role, raw_text_location)
           VALUES (?, ?, ?, ?)
           RETURNING id, user_id, title, role, created_at, raw_text_location`
        ).bind(userId, title, role, rawTextLocation).first();
      } else {
        throw colErr;
      }
    }

    console.log('[DB] Created resume session:', { id: result.id, userId, role });
    return result;
  } catch (error) {
    console.error('[DB] Error in createResumeSession:', error);
    throw error;
  }
}

/**
 * Create a feedback session
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} resumeSessionId - Resume session ID
 * @param {Object|string} feedbackJson - Full structured feedback (will be JSON.stringify'd if object)
 * @returns {Promise<Object>} Feedback session { id, resume_session_id, feedback_json, created_at }
 */
export async function createFeedbackSession(env, resumeSessionId, feedbackJson) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    const feedbackStr = typeof feedbackJson === 'string' 
      ? feedbackJson 
      : JSON.stringify(feedbackJson);

    const result = await db.prepare(
      `INSERT INTO feedback_sessions (resume_session_id, feedback_json) 
       VALUES (?, ?) 
       RETURNING id, resume_session_id, feedback_json, created_at`
    ).bind(resumeSessionId, feedbackStr).first();

    console.log('[DB] Created feedback session:', { id: result.id, resumeSessionId });
    return result;
  } catch (error) {
    console.error('[DB] Error in createFeedbackSession:', error);
    throw error;
  }
}

/**
 * Log a usage event
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @param {string} feature - Feature name (e.g., 'resume_feedback')
 * @param {number|null} tokensUsed - Token count from OpenAI
 * @param {Object|null} meta - Additional metadata
 * @returns {Promise<Object>} Usage event { id, user_id, feature, tokens_used, meta_json, created_at }
 */
export async function logUsageEvent(env, userId, feature, tokensUsed = null, meta = null) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    const metaStr = meta ? JSON.stringify(meta) : null;

    const result = await db.prepare(
      `INSERT INTO usage_events (user_id, feature, tokens_used, meta_json)
       VALUES (?, ?, ?, ?)
       RETURNING id, user_id, feature, tokens_used, meta_json, created_at`
    ).bind(userId, feature, tokensUsed, metaStr).first();

    // Update last_activity_at for the user and clear any deletion warning
    try {
      await db.prepare(
        'UPDATE users SET last_activity_at = datetime(\'now\'), deletion_warning_sent_at = NULL WHERE id = ?'
      ).bind(userId).run();
    } catch (activityErr) {
      // Gracefully handle pre-migration environments where columns don't exist yet
      if (activityErr.message && activityErr.message.includes('no such column')) {
        console.warn('[DB] Activity columns not yet migrated, skipping last_activity_at update');
      } else {
        console.warn('[DB] Failed to update last_activity_at (non-blocking):', activityErr.message);
      }
    }

    console.log('[DB] Logged usage event:', { id: result.id, userId, feature, tokensUsed });
    return result;
  } catch (error) {
    console.error('[DB] Error in logUsageEvent:', error);
    throw error;
  }
}

/**
 * Get resume feedback history for a user
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @param {Object} options - Query options
 * @param {number} options.limit - Maximum number of results (default 20)
 * @returns {Promise<Array>} List of history items
 */
export async function getResumeFeedbackHistory(env, userId, { limit = 20 } = {}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return [];
  }

  try {
    // Get unique resume sessions with their latest feedback session (if any)
    // Uses correlated subqueries to get the most recent feedback per resume session
    // This ensures one row per resume_session even when multiple feedback_sessions exist
    // Also fetches ats_score from resume_sessions column or extracts from feedback_json
    const results = await db.prepare(`
      SELECT 
        rs.id as session_id,
        rs.title,
        rs.role,
        rs.created_at,
        rs.ats_score,
        (SELECT id FROM feedback_sessions 
         WHERE resume_session_id = rs.id 
         ORDER BY created_at DESC 
         LIMIT 1) as feedback_id,
        (SELECT created_at FROM feedback_sessions 
         WHERE resume_session_id = rs.id 
         ORDER BY created_at DESC 
         LIMIT 1) as feedback_created_at,
        (SELECT feedback_json FROM feedback_sessions 
         WHERE resume_session_id = rs.id 
         ORDER BY created_at DESC 
         LIMIT 1) as feedback_json
      FROM resume_sessions rs
      WHERE rs.user_id = ?
        AND EXISTS (SELECT 1 FROM feedback_sessions fs WHERE fs.resume_session_id = rs.id)
      ORDER BY rs.created_at DESC
      LIMIT ?
    `).bind(userId, limit).all();

    // Transform to clean history items, extracting ats_score if needed. Only return paid/trial/essential/pro/premium feedback sessions
    const items = results.results
      .filter(row => !!row.feedback_id) // Only include sessions with feedback (paid runs)
      .map(row => {
        let atsScore = row.ats_score;
        let fileName = null;
        let resumeId = null;
        let feedback = null;
        if (row.feedback_json) {
          try {
            feedback = JSON.parse(row.feedback_json);
            fileName = feedback?.fileName || null;
            resumeId = feedback?.resumeId || null;
          } catch (e) {
            // Ignore parse errors
          }
        }
        if (atsScore === null && feedback) {
          if (typeof feedback.overallScore === 'number') {
            atsScore = feedback.overallScore;
          } else if (feedback.aiFeedback && typeof feedback.aiFeedback.overallScore === 'number') {
            atsScore = feedback.aiFeedback.overallScore;
          } else if (feedback.atsRubric && Array.isArray(feedback.atsRubric)) {
            atsScore = Math.round(feedback.atsRubric.reduce((sum, item) => sum + (item.score || 0), 0));
          }
        }
        return {
          sessionId: String(row.session_id),
          title: row.title,
          role: row.role,
          createdAt: row.created_at,
          atsScore: atsScore,
          hasFeedback: !!row.feedback_id,
          fileName,
          resumeId
        };
      });

    console.log('[DB] Retrieved history:', { userId, count: items.length });
    return items;
  } catch (error) {
    console.error('[DB] Error in getResumeFeedbackHistory:', error);
    return [];
  }
}

/**
 * Get a specific feedback session by ID with full payload
 * Used for history detail view (D1-only, no OpenAI calls)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} sessionId - Resume session ID
 * @param {number} userId - User ID (required for security - ownership check)
 * @returns {Promise<Object|null>} Full feedback session or null if not found/unauthorized
 */
export async function getFeedbackSessionById(env, sessionId, userId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  if (!userId || typeof userId !== 'number') {
    console.warn('[DB] userId is required for getFeedbackSessionById');
    return null;
  }

  try {
    // Join resume_sessions and feedback_sessions, enforcing user ownership
    const row = await db.prepare(`
      SELECT 
        rs.id as session_id,
        rs.user_id,
        rs.title,
        rs.role,
        rs.created_at as session_created_at,
        rs.ats_score,
        rs.raw_text_location,
        fs.id as feedback_id,
        fs.feedback_json,
        fs.created_at as feedback_created_at
      FROM resume_sessions rs
      LEFT JOIN feedback_sessions fs ON fs.resume_session_id = rs.id
      WHERE rs.id = ? AND rs.user_id = ?
      ORDER BY fs.created_at DESC
      LIMIT 1
    `).bind(sessionId, userId).first();

    if (!row) {
      return null;
    }

    // Parse feedback_json
    let feedbackData = null;
    if (row.feedback_json) {
      try {
        feedbackData = JSON.parse(row.feedback_json);
        
        // CRITICAL: Sanitize roleSpecificFeedback on read to prevent returning corrupted legacy data
        // This ensures history detail never returns malformed sections arrays even if DB row is poisoned
        if (feedbackData?.roleSpecificFeedback) {
          const rsf = feedbackData.roleSpecificFeedback;
          
          // New format: sanitize
          if (typeof rsf === 'object' && !Array.isArray(rsf)) {
            const sanitized = sanitizeRoleSpecificFeedback(rsf);
            if (sanitized) {
              feedbackData.roleSpecificFeedback = sanitized;
            } else {
              // Malformed - remove it
              delete feedbackData.roleSpecificFeedback;
            }
          }
          // Old format: filter to objects only
          else if (Array.isArray(rsf)) {
            const filtered = rsf.filter(
              item => item && typeof item === 'object' && !Array.isArray(item)
            );
            if (filtered.length > 0) {
              feedbackData.roleSpecificFeedback = filtered;
            } else {
              // No valid objects - remove it
              delete feedbackData.roleSpecificFeedback;
            }
          }
          // Invalid type - remove it
          else {
            delete feedbackData.roleSpecificFeedback;
          }
        }
      } catch (e) {
        console.warn('[DB] Failed to parse feedback_json:', e);
      }
    }

    // Calculate ats_score if not stored
    let atsScore = row.ats_score;
    if (atsScore === null && feedbackData && feedbackData.atsRubric) {
      // Round to match calcOverallScore behavior for consistency
      atsScore = Math.round(feedbackData.atsRubric.reduce((sum, item) => sum + (item.score || 0), 0));
    }

    return {
      sessionId: String(row.session_id),
      userId: row.user_id,
      title: row.title,
      role: row.role,
      createdAt: row.session_created_at,
      atsScore: atsScore,
      rawTextLocation: row.raw_text_location,
      feedbackId: row.feedback_id ? String(row.feedback_id) : null,
      feedbackCreatedAt: row.feedback_created_at,
      // Full feedback payload for UI restoration
      feedback: feedbackData
    };
  } catch (error) {
    console.error('[DB] Error in getFeedbackSessionById:', error);
    
    // Only return null for schema mismatch errors (missing columns, etc.)
    // This prevents 500 errors when D1 schema is out of date
    // Other errors (connection failures, permission issues, etc.) should still throw
    const errorMessage = error?.message || String(error);
    // Check for schema mismatch errors (missing columns/tables)
    // Both error types are checked directly for consistency
    const isSchemaMismatch = 
      errorMessage.includes('no such column') ||
      errorMessage.includes('no such table');
    
    if (isSchemaMismatch) {
      console.warn('[DB] Schema mismatch detected, treating as "not found"');
      return null;
    }
    
    // Re-throw genuine database errors so they surface as 500 errors
    throw error;
  }
}

/**
 * Delete a resume feedback session by ID (with ownership check)
 * Cascades to delete related feedback_sessions (via FK) and optionally removes KV data
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} sessionId - Resume session ID
 * @param {number} userId - User ID (required for security - ownership check)
 * @returns {Promise<boolean>} True if deleted, false if not found/unauthorized
 */
export async function deleteResumeFeedbackSession(env, sessionId, userId) {
  const db = getDb(env);
  if (!db) {
    throw new Error('[DB] D1 binding not available');
  }

  if (!userId || typeof userId !== 'number') {
    throw new Error('userId is required for deleteResumeFeedbackSession');
  }

  try {
    const session = await db.prepare(`
      SELECT id, user_id, raw_text_location
      FROM resume_sessions
      WHERE id = ? AND user_id = ?
    `).bind(sessionId, userId).first();

    if (!session) {
      return false;
    }

    const result = await db.prepare(`
      DELETE FROM resume_sessions
      WHERE id = ? AND user_id = ?
    `).bind(sessionId, userId).run();

    const rowsAffected =
      typeof result?.meta?.changes === 'number'
        ? result.meta.changes
        : typeof result?.changes === 'number'
          ? result.changes
          : 0;

    if (rowsAffected === 0) {
      return false;
    }

    if (session.raw_text_location && env.JOBHACKAI_KV) {
      try {
        await env.JOBHACKAI_KV.delete(session.raw_text_location);
        console.log('[DB] Deleted KV entry:', session.raw_text_location);
      } catch (kvError) {
        console.warn('[DB] Failed to delete KV entry (non-fatal):', kvError);
      }
    }

    console.log('[DB] Deleted resume session:', { sessionId, userId });
    return true;
  } catch (error) {
    console.error('[DB] Error in deleteResumeFeedbackSession:', error);
    throw error;
  }
}

/**
 * Update resume session with ATS score
 * Called after feedback is generated to cache the score
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} sessionId - Resume session ID
 * @param {number} atsScore - Overall ATS score (0-100)
 * @returns {Promise<boolean>} Success
 */
export async function updateResumeSessionAtsScore(env, sessionId, atsScore) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false;
  }

  try {
    await db.prepare(
      'UPDATE resume_sessions SET ats_score = ?, updated_at = datetime(\'now\') WHERE id = ?'
    ).bind(atsScore, sessionId).run();

    console.log('[DB] Updated ats_score:', { sessionId, atsScore });
    return true;
  } catch (error) {
    // Fallback for pre-migration environments where updated_at column doesn't exist yet
    const msg = error?.message || '';
    if (msg.includes('no such column')) {
      try {
        await db.prepare(
          'UPDATE resume_sessions SET ats_score = ? WHERE id = ?'
        ).bind(atsScore, sessionId).run();
        console.warn('[DB] Updated ats_score without updated_at (migration 016 not applied):', { sessionId, atsScore });
        return true;
      } catch (fallbackErr) {
        console.error('[DB] Fallback updateResumeSessionAtsScore error:', fallbackErr);
        return false;
      }
    }
    console.error('[DB] Error in updateResumeSessionAtsScore:', error);
    return false;
  }
}

/**
 * Get resume session by resumeId (looks up by raw_text_location)
 * Simple lookup: one table, one query, returns session or null
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {string} resumeId - Resume ID (e.g., "uid:timestamp")
 * @returns {Promise<Object|null>} Resume session with rule_based_scores_json or null
 */
export async function getResumeSessionByResumeId(env, userId, resumeId) {
  const db = getDb(env);
  if (!db) {
    return null;
  }

  try {
    const rawTextLocation = `resume:${resumeId}`;
    const result = await db.prepare(
      `SELECT id, user_id, title, role, created_at, raw_text_location, ats_score, rule_based_scores_json, ats_ready
       FROM resume_sessions 
       WHERE user_id = ? AND raw_text_location = ?
       ORDER BY created_at DESC
       LIMIT 1`
    ).bind(userId, rawTextLocation).first();

    return result || null;
  } catch (error) {
    console.error('[DB] Error in getResumeSessionByResumeId:', error);
    return null;
  }
}

/**
 * Upsert resume session with rule-based scores
 * Simple pattern: INSERT OR UPDATE, one table, one JSON field
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @param {Object} options - Session data
 * @param {string} options.resumeId - Resume ID
 * @param {string|null} options.role - Target role
 * @param {number|null} options.atsScore - Overall ATS score
 * @param {Object|null} options.ruleBasedScores - Full rule-based scores object
 * @returns {Promise<Object|null>} Resume session or null
 */
export async function upsertResumeSessionWithScores(env, userId, {
  resumeId,
  role = null,
  atsScore = null,
  ruleBasedScores = null
}) {
  const db = getDb(env);
  if (!db) {
    return null;
  }

  try {
    const rawTextLocation = `resume:${resumeId}`;
    const ruleBasedScoresJson = ruleBasedScores ? JSON.stringify(ruleBasedScores) : null;

    // Set ats_ready = 1 when ATS data is provided (never reset to 0)
    const atsReadyValue = (atsScore !== null || ruleBasedScoresJson !== null) ? 1 : null;

    return await _upsertResumeSession(db, { userId, rawTextLocation, atsScore, ruleBasedScoresJson, role, atsReadyValue, withUpdatedAt: true });
  } catch (error) {
    // Fallback for pre-migration environments where updated_at column doesn't exist yet
    const msg = error?.message || '';
    if (msg.includes('no such column')) {
      try {
        console.warn('[DB] upsertResumeSessionWithScores: retrying without updated_at (migration 016 not applied)');
        const rawTextLocation = `resume:${resumeId}`;
        const ruleBasedScoresJson = ruleBasedScores ? JSON.stringify(ruleBasedScores) : null;
        const atsReadyValue = (atsScore !== null || ruleBasedScoresJson !== null) ? 1 : null;
        return await _upsertResumeSession(db, { userId, rawTextLocation, atsScore, ruleBasedScoresJson, role, atsReadyValue, withUpdatedAt: false });
      } catch (fallbackErr) {
        console.error('[DB] Fallback upsertResumeSessionWithScores error:', fallbackErr);
        return null;
      }
    }
    console.error('[DB] Error in upsertResumeSessionWithScores:', error);
    return null;
  }
}

/** Internal helper for upsertResumeSessionWithScores to allow retry without updated_at. */
async function _upsertResumeSession(db, { userId, rawTextLocation, atsScore, ruleBasedScoresJson, role, atsReadyValue, withUpdatedAt }) {
  const updatedAtClause = withUpdatedAt ? "updated_at = datetime('now')," : '';
  const returningUpdatedAt = withUpdatedAt ? ', updated_at' : '';

  const updateResult = await db.prepare(
    `UPDATE resume_sessions
     SET ats_score = COALESCE(?, ats_score),
         rule_based_scores_json = COALESCE(?, rule_based_scores_json),
         role = COALESCE(?, role),
         ats_ready = COALESCE(?, ats_ready),
         ${updatedAtClause}
         id = id
     WHERE id = (
       SELECT id FROM resume_sessions
       WHERE user_id = ? AND raw_text_location = ?
       ORDER BY created_at DESC
       LIMIT 1
     )
     RETURNING id, user_id, title, role, created_at${returningUpdatedAt}, raw_text_location, ats_score, rule_based_scores_json, ats_ready`
  ).bind(atsScore, ruleBasedScoresJson, role, atsReadyValue, userId, rawTextLocation).first();

  if (updateResult) {
    return updateResult;
  }

  const insertAtsReady = atsReadyValue !== null ? 1 : 0;
  const insertUpdatedAtCol = withUpdatedAt ? ', updated_at' : '';
  const insertUpdatedAtVal = withUpdatedAt ? ", datetime('now')" : '';
  const insertResult = await db.prepare(
    `INSERT INTO resume_sessions (user_id, title, role, raw_text_location, ats_score, rule_based_scores_json, ats_ready${insertUpdatedAtCol})
     VALUES (?, ?, ?, ?, ?, ?, ?${insertUpdatedAtVal})
     RETURNING id, user_id, title, role, created_at${returningUpdatedAt}, raw_text_location, ats_score, rule_based_scores_json, ats_ready`
  ).bind(userId, role, role, rawTextLocation, atsScore, ruleBasedScoresJson, insertAtsReady).first();

  return insertResult || null;
}

/**
 * Check if D1 is available in the environment
 * @param {Object} env - Cloudflare environment
 * @returns {boolean}
 */
export function isD1Available(env) {
  return !!getDb(env);
}

// ============================================================
// FIRST RESUME SNAPSHOT HELPERS
// ============================================================

const FIRST_RESUME_SNAPSHOT_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS first_resume_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  resume_session_id INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(user_id),
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);`;

async function ensureFirstResumeSnapshotTable(env) {
  const db = getDb(env);
  if (!db) return;
  try {
    const tableCheck = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='first_resume_snapshots'`
    ).first();
    if (tableCheck) return;
    await db.prepare(FIRST_RESUME_SNAPSHOT_TABLE_SQL).run();
    // Ensure a unique index exists on user_id (safety for older schemas)
    await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_first_snapshot_user_id ON first_resume_snapshots(user_id)').run();
  } catch (e) {
    console.warn('[DB] ensureFirstResumeSnapshotTable failed:', e);
  }
}

/**
 * Get the first resume snapshot for a user
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @returns {Promise<Object|null>} Snapshot object with { id, resumeSessionId, snapshot, createdAt } or null
 */
export async function getFirstResumeSnapshot(env, userId) {
  const db = getDb(env);
  if (!db) return null;
  await ensureFirstResumeSnapshotTable(env);
  try {
    const row = await db.prepare(
      `SELECT id, resume_session_id, snapshot_json, created_at
       FROM first_resume_snapshots
       WHERE user_id = ?
       ORDER BY id ASC
       LIMIT 1`
    ).bind(userId).first();
    if (!row || !row.snapshot_json) return null;
    return {
      id: row.id,
      resumeSessionId: row.resume_session_id,
      snapshot: JSON.parse(row.snapshot_json),
      createdAt: row.created_at
    };
  } catch (e) {
    console.error('[DB] getFirstResumeSnapshot error:', e);
    return null;
  }
}

/**
 * Set the first resume snapshot for a user (only if one doesn't exist)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {number} resumeSessionId - Resume session ID
 * @param {Object} snapshotObj - Snapshot data object to store
 * @returns {Promise<boolean>} True if set (or already existed), false on error
 */
export async function setFirstResumeSnapshot(env, userId, resumeSessionId, snapshotObj) {
  const db = getDb(env);
  if (!db) return false;
  await ensureFirstResumeSnapshotTable(env);
  try {
    const snapshotJson = JSON.stringify(snapshotObj);
    // Use atomic INSERT ... ON CONFLICT to avoid race conditions.
    // If a row already exists for this user_id, do nothing.
    const result = await db.prepare(
      `INSERT INTO first_resume_snapshots (user_id, resume_session_id, snapshot_json)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO NOTHING
       RETURNING id`
    ).bind(userId, resumeSessionId, snapshotJson).first();

    // If INSERT returned a row, we created the snapshot.
    if (result && result.id) return true;
    // If no row returned, another concurrent request likely inserted it; treat as success.
    return true;
  } catch (e) {
    console.warn('[DB] setFirstResumeSnapshot failed (non-fatal):', e);
    return false;
  }
}

const INTERVIEW_QUESTION_SETS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS interview_question_sets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  seniority TEXT,
  types_json TEXT NOT NULL,
  questions_json TEXT NOT NULL,
  selected_ids_json TEXT NOT NULL,
  jd TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);`;

const MOCK_INTERVIEW_SESSIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS mock_interview_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  seniority TEXT NOT NULL,
  interview_style TEXT NOT NULL,
  question_set_id INTEGER,
  question_set_name TEXT,
  overall_score INTEGER NOT NULL,
  relevance_score INTEGER NOT NULL,
  structure_score INTEGER NOT NULL,
  clarity_score INTEGER NOT NULL,
  insight_score INTEGER NOT NULL,
  grammar_score INTEGER NOT NULL,
  situation_pct REAL NOT NULL,
  action_pct REAL NOT NULL,
  outcome_pct REAL NOT NULL,
  qa_pairs_json TEXT NOT NULL,
  feedback_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (question_set_id) REFERENCES interview_question_sets(id) ON DELETE SET NULL
);`;

const MOCK_INTERVIEW_USAGE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS mock_interview_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  sessions_used INTEGER NOT NULL DEFAULT 0,
  last_reset_at TEXT,
  UNIQUE(user_id, month),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);`;

async function ensureMockInterviewIndexes(db) {
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_user_id ON mock_interview_sessions(user_id)')
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_created_at ON mock_interview_sessions(created_at DESC)')
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_mock_interview_sessions_role ON mock_interview_sessions(role)')
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_mock_interview_usage_user_month ON mock_interview_usage(user_id, month)')
    .run();
}

export async function ensureMockInterviewSchema(env) {
  const db = getDb(env);
  if (!db) return;

  try {
    await db.prepare(INTERVIEW_QUESTION_SETS_TABLE_SQL).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_interview_question_sets_user_id ON interview_question_sets(user_id)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_interview_question_sets_created_at ON interview_question_sets(created_at DESC)').run();
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_interview_question_sets_role ON interview_question_sets(role)').run();
    await db.prepare(MOCK_INTERVIEW_SESSIONS_TABLE_SQL).run();
    await db.prepare(MOCK_INTERVIEW_USAGE_TABLE_SQL).run();
    await ensureMockInterviewIndexes(db);
  } catch (error) {
    console.error('[DB] Error ensuring mock interview schema:', error);
    throw error;
  }
}

// ============================================================
// INTERVIEW QUESTION SET HELPERS
// ============================================================

/**
 * Create an interview question set
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {Object} options - Set options
 * @param {number} options.userId - User ID from users table
 * @param {string} options.role - Target role (e.g., "Software Engineer")
 * @param {string|null} options.seniority - Level (e.g., "Senior", "Mid")
 * @param {Array} options.types - Array of question types (e.g., ["behavioral", "technical"])
 * @param {Array} options.questions - Array of question objects [{id, q, hint, example}, ...]
 * @param {Array} options.selectedIndices - Array of selected question indices [0, 1, 2]
 * @param {string|null} options.jd - Optional job description
 * @returns {Promise<Object>} Created set { id, user_id, role, seniority, types_json, questions_json, selected_ids_json, jd, created_at }
 */
export async function createInterviewQuestionSet(env, { userId, role, seniority = null, types, questions, selectedIndices, jd = null }) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    const typesJson = JSON.stringify(types || []);
    const questionsJson = JSON.stringify(questions || []);
    const selectedIdsJson = JSON.stringify(selectedIndices || []);

    const result = await db.prepare(
      `INSERT INTO interview_question_sets (user_id, role, seniority, types_json, questions_json, selected_ids_json, jd)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       RETURNING id, user_id, role, seniority, types_json, questions_json, selected_ids_json, jd, created_at`
    ).bind(userId, role, seniority, typesJson, questionsJson, selectedIdsJson, jd).first();

    console.log('[DB] Created interview question set:', { id: result.id, userId, role });
    return result;
  } catch (error) {
    console.error('[DB] Error in createInterviewQuestionSet:', error);
    throw error;
  }
}

/**
 * Get an interview question set by ID and user ID (security: enforces ownership in SQL)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} id - Set ID
 * @param {number} userId - User ID from users table (required for security)
 * @returns {Promise<Object|null>} Set with parsed JSON fields, or null if not found or doesn't belong to user
 */
export async function getInterviewQuestionSetById(env, id, userId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  if (!userId || typeof userId !== 'number') {
    console.warn('[DB] userId is required for getInterviewQuestionSetById');
    return null;
  }

  try {
    const row = await db.prepare(
      `SELECT id, user_id, role, seniority, types_json, questions_json, selected_ids_json, jd, created_at
       FROM interview_question_sets
       WHERE id = ? AND user_id = ?`
    ).bind(id, userId).first();

    if (!row) {
      return null;
    }

    // Parse JSON fields back to JS objects
    return {
      id: row.id,
      userId: row.user_id,
      role: row.role,
      seniority: row.seniority,
      types: JSON.parse(row.types_json || '[]'),
      questions: JSON.parse(row.questions_json || '[]'),
      selectedIndices: JSON.parse(row.selected_ids_json || '[]'),
      jd: row.jd,
      createdAt: row.created_at
    };
  } catch (error) {
    console.error('[DB] Error in getInterviewQuestionSetById:', error);
    throw error;
  }
}

/**
 * Get interview question sets for a user (for history/recent sets)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {Object} options - Query options
 * @param {number} options.limit - Maximum number of results (default 10)
 * @returns {Promise<Array>} List of sets with metadata (not full questions)
 */
export async function getInterviewQuestionSetsByUser(env, userId, { limit = 10 } = {}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return [];
  }

  try {
    const results = await db.prepare(
      `SELECT id, role, seniority, types_json, selected_ids_json, created_at
       FROM interview_question_sets
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    ).bind(userId, limit).all();

    // Transform to clean list items
    const items = results.results.map(row => ({
      id: row.id,
      role: row.role,
      seniority: row.seniority,
      types: JSON.parse(row.types_json || '[]'),
      selectedCount: JSON.parse(row.selected_ids_json || '[]').length,
      createdAt: row.created_at
    }));

    console.log('[DB] Retrieved interview question sets:', { userId, count: items.length });
    return items;
  } catch (error) {
    console.error('[DB] Error in getInterviewQuestionSetsByUser:', error);
    return [];
  }
}

/**
 * Delete an interview question set by ID (with ownership check)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} setId - Question set ID
 * @param {number} userId - User ID (required for security - ownership check)
 * @returns {Promise<boolean>} True if deleted, false if not found/unauthorized
 */
export async function deleteInterviewQuestionSet(env, setId, userId) {
  const db = getDb(env);
  if (!db) {
    throw new Error('[DB] D1 binding not available');
  }

  if (!userId || typeof userId !== 'number') {
    throw new Error('userId is required for deleteInterviewQuestionSet');
  }

  try {
    // Verify ownership before deleting
    const set = await db.prepare(
      'SELECT id FROM interview_question_sets WHERE id = ? AND user_id = ?'
    ).bind(setId, userId).first();

    if (!set) {
      return false;
    }

    // Delete the set (CASCADE will handle related mock_interview_sessions)
    const result = await db.prepare(
      'DELETE FROM interview_question_sets WHERE id = ? AND user_id = ?'
    ).bind(setId, userId).run();

    const rowsAffected =
      typeof result?.meta?.changes === 'number'
        ? result.meta.changes
        : typeof result?.changes === 'number'
          ? result.changes
          : 0;

    if (rowsAffected === 0) {
      return false;
    }

    console.log('[DB] Deleted interview question set:', { setId, userId });
    return true;
  } catch (error) {
    console.error('[DB] Error in deleteInterviewQuestionSet:', error);
    throw error;
  }
}

// ============================================================
// FEATURE DAILY USAGE HELPERS
// ============================================================

/**
 * Ensure feature_daily_usage table exists (auto-create if missing)
 * This prevents issues if migrations weren't run and matches the pattern
 * used by other features (LinkedIn, Cover Letter)
 * @param {Object} env - Cloudflare environment with DB binding
 * @returns {Promise<void>}
 */
async function ensureFeatureDailyUsageTable(env) {
  const db = getDb(env);
  if (!db) {
    return; // Can't create table without DB
  }

  try {
    // Check if table exists
    const tableCheck = await db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='feature_daily_usage'`
    ).first();

    if (tableCheck) {
      return; // Table exists, nothing to do
    }

    // Create table if it doesn't exist
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS feature_daily_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        feature TEXT NOT NULL,
        usage_date TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (user_id, feature, usage_date),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `).run();

    // Create indexes
    await db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_feature_daily_usage_user_id 
      ON feature_daily_usage(user_id)
    `).run();

    await db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_feature_daily_usage_feature 
      ON feature_daily_usage(feature)
    `).run();

    await db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_feature_daily_usage_date 
      ON feature_daily_usage(usage_date)
    `).run();

    await db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_feature_daily_usage_user_feature_date 
      ON feature_daily_usage(user_id, feature, usage_date)
    `).run();

    console.log('[DB] Auto-created feature_daily_usage table');
  } catch (error) {
    console.error('[DB] Error ensuring feature_daily_usage table:', error);
    // Don't throw - let the increment function handle the error
  }
}

/**
 * Get daily usage count for a feature
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {string} feature - Feature name (e.g., 'interview_questions')
 * @returns {Promise<number>} Current usage count for today
 */
export async function getFeatureDailyUsage(env, userId, feature) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return 0;
  }

  try {
    const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD' UTC
    const row = await db.prepare(
      `SELECT count FROM feature_daily_usage
       WHERE user_id = ? AND feature = ? AND usage_date = ?`
    ).bind(userId, feature, today).first();

    return row ? row.count : 0;
  } catch (error) {
    console.error('[DB] Error in getFeatureDailyUsage:', error);
    return 0;
  }
}

/**
 * Increment daily usage count for a feature
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID from users table
 * @param {string} feature - Feature name (e.g., 'interview_questions')
 * @param {number} incrementBy - Amount to increment (default 1)
 * @returns {Promise<number>} New total count after increment
 */
export async function incrementFeatureDailyUsage(env, userId, feature, incrementBy = 1) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return incrementBy;
  }

  // Auto-create table if it doesn't exist (safety net for missing migrations)
  await ensureFeatureDailyUsageTable(env);

  try {
    const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD' UTC
    
    // Use INSERT ... ON CONFLICT pattern (SQLite supports this)
    const result = await db.prepare(
      `INSERT INTO feature_daily_usage (user_id, feature, usage_date, count)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, feature, usage_date)
       DO UPDATE SET count = count + excluded.count,
                     updated_at = datetime('now')
       RETURNING count`
    ).bind(userId, feature, today, incrementBy).first();

    if (result && result.count !== undefined) {
      return result.count;
    }
    
    // Fallback: if RETURNING doesn't work, fetch separately
    const row = await db.prepare(
      `SELECT count FROM feature_daily_usage
       WHERE user_id = ? AND feature = ? AND usage_date = ?`
    ).bind(userId, feature, today).first();

    return row ? row.count : incrementBy;
  } catch (error) {
    console.error('[DB] Error in incrementFeatureDailyUsage:', error);
    // On error, return incrementBy as a safe fallback
    return incrementBy;
  }
}

/**
 * Reset feature daily usage for a specific feature and user
 * Used when upgrading from trial to paid plan to clear trial usage
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {string} feature - Feature name (e.g., 'interview_questions')
 * @returns {Promise<boolean>} True if reset was successful
 */
export async function resetFeatureDailyUsage(env, authId, feature) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available for resetFeatureDailyUsage');
    return false;
  }

  try {
    // Look up user — do NOT auto-create (webhook paths could resurrect deleted users)
    const d1User = await db.prepare(
      'SELECT id FROM users WHERE auth_id = ?'
    ).bind(authId).first();
    if (!d1User || !d1User.id) {
      console.warn('[DB] User not found for resetFeatureDailyUsage:', redactId(authId));
      return false;
    }

    // Delete all usage records for this user and feature
    const result = await db.prepare(
      `DELETE FROM feature_daily_usage
       WHERE user_id = ? AND feature = ?`
    ).bind(d1User.id, feature).run();

    console.log('[DB] Reset feature daily usage:', {
      authId: redactId(authId),
      userId: d1User.id,
      feature,
      deletedRows: result.meta?.changes || 0
    });

    return true;
  } catch (error) {
    console.error('[DB] Error in resetFeatureDailyUsage:', error);
    return false;
  }
}

/**
 * Reset usage events for a specific feature and user
 * Used when upgrading from trial to paid plan to clear trial usage
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @param {string} feature - Feature name (e.g., 'resume_feedback')
 * @returns {Promise<boolean>} True if reset was successful
 */
export async function resetUsageEvents(env, authId, feature) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available for resetUsageEvents');
    return false;
  }

  try {
    // Look up user — do NOT auto-create (webhook paths could resurrect deleted users)
    const d1User = await db.prepare(
      'SELECT id FROM users WHERE auth_id = ?'
    ).bind(authId).first();
    if (!d1User || !d1User.id) {
      console.warn('[DB] User not found for resetUsageEvents:', redactId(authId));
      return false;
    }

    // Delete all usage events for this user and feature
    const result = await db.prepare(
      `DELETE FROM usage_events
       WHERE user_id = ? AND feature = ?`
    ).bind(d1User.id, feature).run();

    console.log('[DB] Reset usage events:', {
      authId: redactId(authId),
      userId: d1User.id,
      feature,
      deletedRows: result.meta?.changes || 0
    });

    return true;
  } catch (error) {
    console.error('[DB] Error in resetUsageEvents:', error);
    return false;
  }
}

// ============================================================
// MOCK INTERVIEW SESSION HELPERS
// ============================================================

/**
 * Create a mock interview session
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {Object} options - Session options
 * @param {number} options.userId - User ID from users table
 * @param {string} options.role - Target role
 * @param {string} options.seniority - Level (e.g., "Senior", "Mid")
 * @param {string} options.interviewStyle - Style: "mixed", "behavioral", "technical", "leadership"
 * @param {number|null} options.questionSetId - FK to interview_question_sets.id (nullable)
 * @param {string|null} options.questionSetName - Display name for the set
 * @param {number} options.overallScore - Total score 0-100
 * @param {Object} options.rubricScores - { relevance, structure, clarity, insight, grammar }
 * @param {Object} options.saoBreakdown - { situationPct, actionPct, outcomePct }
 * @param {Array} options.qaPairs - Array of { q, a } pairs
 * @param {Object} options.feedback - Full AI feedback JSON
 * @returns {Promise<Object>} Created session
 */
export async function createMockInterviewSession(env, {
  userId,
  role,
  seniority,
  interviewStyle,
  questionSetId = null,
  questionSetName = null,
  overallScore,
  rubricScores,
  saoBreakdown,
  qaPairs,
  feedback
}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  try {
    await ensureMockInterviewSchema(env);

    const qaPairsJson = JSON.stringify(qaPairs || []);
    const feedbackJson = JSON.stringify(feedback || {});
    const setName = questionSetName || (questionSetId ? null : 'AI-generated');

    const result = await db.prepare(
      `INSERT INTO mock_interview_sessions (
        user_id, role, seniority, interview_style, question_set_id, question_set_name,
        overall_score, relevance_score, structure_score, clarity_score, insight_score, grammar_score,
        situation_pct, action_pct, outcome_pct, qa_pairs_json, feedback_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      RETURNING id, user_id, role, seniority, interview_style, question_set_id, question_set_name,
        overall_score, relevance_score, structure_score, clarity_score, insight_score, grammar_score,
        situation_pct, action_pct, outcome_pct, created_at`
    ).bind(
      userId,
      role,
      seniority,
      interviewStyle,
      questionSetId,
      setName,
      overallScore,
      rubricScores.relevance,
      rubricScores.structure,
      rubricScores.clarity,
      rubricScores.insight,
      rubricScores.grammar,
      saoBreakdown.situationPct,
      saoBreakdown.actionPct,
      saoBreakdown.outcomePct,
      qaPairsJson,
      feedbackJson
    ).first();

    console.log('[DB] Created mock interview session:', { id: result.id, userId, role, score: overallScore });
    return result;
  } catch (error) {
    console.error('[DB] Error in createMockInterviewSession:', error);
    throw error;
  }
}

/**
 * Get mock interview session by ID (enforces ownership)
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} sessionId - Session ID
 * @param {number} userId - User ID (required for security)
 * @returns {Promise<Object|null>} Full session with parsed JSON, or null
 */
export async function getMockInterviewSessionById(env, sessionId, userId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return null;
  }

  if (!userId || typeof userId !== 'number') {
    console.warn('[DB] userId is required for getMockInterviewSessionById');
    return null;
  }

  try {
    await ensureMockInterviewSchema(env);

    const row = await db.prepare(
      `SELECT id, user_id, role, seniority, interview_style, question_set_id, question_set_name,
        overall_score, relevance_score, structure_score, clarity_score, insight_score, grammar_score,
        situation_pct, action_pct, outcome_pct, qa_pairs_json, feedback_json, created_at
      FROM mock_interview_sessions
      WHERE id = ? AND user_id = ?`
    ).bind(sessionId, userId).first();

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      userId: row.user_id,
      role: row.role,
      seniority: row.seniority,
      interviewStyle: row.interview_style,
      questionSetId: row.question_set_id,
      questionSetName: row.question_set_name || 'AI-generated',
      overallScore: row.overall_score,
      rubricScores: {
        relevance: row.relevance_score,
        structure: row.structure_score,
        clarity: row.clarity_score,
        insight: row.insight_score,
        grammar: row.grammar_score
      },
      saoBreakdown: {
        situationPct: row.situation_pct,
        actionPct: row.action_pct,
        outcomePct: row.outcome_pct
      },
      qaPairs: JSON.parse(row.qa_pairs_json || '[]'),
      feedback: JSON.parse(row.feedback_json || '{}'),
      createdAt: row.created_at
    };
  } catch (error) {
    console.error('[DB] Error in getMockInterviewSessionById:', error);
    return null;
  }
}

/**
 * Get mock interview session history for a user
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @param {Object} options - Query options
 * @param {number} options.limit - Max results (default 10)
 * @returns {Promise<Array>} List of session summaries (not full feedback)
 */
export async function getMockInterviewHistory(env, userId, { limit = 10 } = {}) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return [];
  }

  try {
    await ensureMockInterviewSchema(env);

    const results = await db.prepare(
      `SELECT id, role, seniority, interview_style, question_set_name, overall_score, created_at
      FROM mock_interview_sessions
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT ?`
    ).bind(userId, limit).all();

    const items = results.results.map(row => ({
      id: row.id,
      role: row.role,
      seniority: row.seniority,
      interviewStyle: row.interview_style,
      questionSetName: row.question_set_name || 'AI-generated',
      overallScore: row.overall_score,
      createdAt: row.created_at
    }));

    console.log('[DB] Retrieved mock interview history:', { userId, count: items.length });
    return items;
  } catch (error) {
    console.error('[DB] Error in getMockInterviewHistory:', error);
    return [];
  }
}

/**
 * Get mock interview monthly usage for a user
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @param {string|null} month - Month string "YYYY-MM" (default: current month)
 * @returns {Promise<number>} Sessions used this month
 */
export async function getMockInterviewMonthlyUsage(env, userId, month = null) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return 0;
  }

  try {
    await ensureMockInterviewSchema(env);

    const targetMonth = month || new Date().toISOString().slice(0, 7); // "YYYY-MM"
    
    const row = await db.prepare(
      `SELECT sessions_used FROM mock_interview_usage
      WHERE user_id = ? AND month = ?`
    ).bind(userId, targetMonth).first();

    return row ? row.sessions_used : 0;
  } catch (error) {
    console.error('[DB] Error in getMockInterviewMonthlyUsage:', error);
    return 0;
  }
}

/**
 * Increment mock interview monthly usage
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {number} userId - User ID
 * @returns {Promise<number>} New total for the month
 */
export async function incrementMockInterviewMonthlyUsage(env, userId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return 1;
  }

  try {
    await ensureMockInterviewSchema(env);

    const targetMonth = new Date().toISOString().slice(0, 7); // "YYYY-MM"
    
    const result = await db.prepare(
      `INSERT INTO mock_interview_usage (user_id, month, sessions_used, last_reset_at)
      VALUES (?, ?, 1, datetime('now'))
      ON CONFLICT(user_id, month)
      DO UPDATE SET sessions_used = sessions_used + 1, last_reset_at = datetime('now')
      RETURNING sessions_used`
    ).bind(userId, targetMonth).first();

    return result ? result.sessions_used : 1;
  } catch (error) {
    console.error('[DB] Error in incrementMockInterviewMonthlyUsage:', error);
    return 1;
  }
}

// ============================================================
// USER PREFERENCES HELPERS
// ============================================================

/**
 * Check if user has seen the welcome modal
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<boolean>} True if user has seen the modal
 */
export async function hasSeenWelcomeModal(env, authId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false; // Default to not seen if DB unavailable
  }

  try {
    const user = await db.prepare(
      'SELECT has_seen_welcome_modal FROM users WHERE auth_id = ?'
    ).bind(authId).first();

    if (!user) {
      return false; // User doesn't exist yet
    }

    return user.has_seen_welcome_modal === 1;
  } catch (error) {
    // Handle case where column doesn't exist yet (migration not run)
    const errorMessage = error?.message || String(error);
    if (errorMessage.includes('no such column: has_seen_welcome_modal')) {
      console.warn('[DB] has_seen_welcome_modal column not found. Migration 012 needs to be run.');
      return false; // Graceful fallback
    }
    
    console.error('[DB] Error in hasSeenWelcomeModal:', error);
    return false; // Default to not seen on error
  }
}

/**
 * Mark that user has seen the welcome modal
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<boolean>} Success
 */
export async function markWelcomeModalAsSeen(env, authId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false;
  }

  try {
    // Ensure user exists first
    await getOrCreateUserByAuthId(env, authId);

    await db.prepare(
      'UPDATE users SET has_seen_welcome_modal = 1, updated_at = datetime(\'now\') WHERE auth_id = ?'
    ).bind(authId).run();

    console.log('[DB] Marked welcome modal as seen:', { authId });
    return true;
  } catch (error) {
    // Handle case where column doesn't exist yet (migration not run)
    const errorMessage = error?.message || String(error);
    if (errorMessage.includes('no such column: has_seen_welcome_modal')) {
      console.warn('[DB] has_seen_welcome_modal column not found. Migration 012 needs to be run.');
      return false;
    }
    
    console.error('[DB] Error in markWelcomeModalAsSeen:', error);
    return false;
  }
}

/**
 * Check if user has seen the free→paid upgrade popup
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<boolean>} True if user has seen the popup
 */
export async function hasSeenUpgradePopup(env, authId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false;
  }

  try {
    const user = await db.prepare(
      'SELECT has_seen_upgrade_popup FROM users WHERE auth_id = ?'
    ).bind(authId).first();

    if (!user) {
      return false;
    }

    return user.has_seen_upgrade_popup === 1;
  } catch (error) {
    const errorMessage = error?.message || String(error);
    if (errorMessage.includes('no such column: has_seen_upgrade_popup')) {
      console.warn('[DB] has_seen_upgrade_popup column not found. Migration 013 needs to be run.');
      return false;
    }

    console.error('[DB] Error in hasSeenUpgradePopup:', error);
    return false;
  }
}

/**
 * Mark that user has seen the free→paid upgrade popup
 * @param {Object} env - Cloudflare environment with DB binding
 * @param {string} authId - Firebase UID
 * @returns {Promise<boolean>} Success
 */
export async function markUpgradePopupAsSeen(env, authId) {
  const db = getDb(env);
  if (!db) {
    console.warn('[DB] D1 binding not available');
    return false;
  }

  try {
    await getOrCreateUserByAuthId(env, authId);

    await db.prepare(
      'UPDATE users SET has_seen_upgrade_popup = 1, updated_at = datetime(\'now\') WHERE auth_id = ?'
    ).bind(authId).run();

    console.log('[DB] Marked upgrade popup as seen:', { authId });
    return true;
  } catch (error) {
    const errorMessage = error?.message || String(error);
    if (errorMessage.includes('no such column: has_seen_upgrade_popup')) {
      console.warn('[DB] has_seen_upgrade_popup column not found. Migration 013 needs to be run.');
      return false;
    }

    console.error('[DB] Error in markUpgradePopupAsSeen:', error);
    return false;
  }
}

// ============================================================
// COOKIE CONSENT HELPERS
// ============================================================

/**
 * Upsert cookie consent (D1 source of truth)
 * Handles both authenticated (userId) and anonymous (clientId) cases
 * @param {Object} env - Cloudflare environment
 * @param {Object} params - {userId, authId, clientId, consent}
 * @param {number|null} params.userId - User ID from users table (nullable)
 * @param {string|null} params.authId - Firebase auth ID (nullable, for logging)
 * @param {string|null} params.clientId - Anonymous client identifier (nullable)
 * @param {Object} params.consent - Consent object {version, analytics, updatedAt}
 * @returns {Promise<boolean>} Success
 */
export async function upsertCookieConsent(env, options) {
  return saveCookieConsent(getDb(env), options);
}

/**
 * Get cookie consent from D1
 * @param {Object} env - Cloudflare environment  
 * @param {string|null} userId - User ID from users table
 * @param {string|null} clientId - Client ID (anonymous identifier)
 * @returns {Promise<Object|null>} Consent object or null
 */
export async function getCookieConsent(env, userId, clientId) {
  const db = getDb(env);
  if (!db) throw new Error('consent_read_unavailable');

  try {
    const rows = [];
    if (userId) rows.push(await db.prepare(
      'SELECT consent_json FROM cookie_consents WHERE user_id = ?'
    ).bind(userId).first());
    if (clientId) rows.push(await db.prepare(
      'SELECT consent_json FROM cookie_consents WHERE client_id = ?'
    ).bind(clientId).first());

    const decisions = rows.filter(Boolean).map(row => {
      try {
        const value = JSON.parse(row.consent_json);
        if (value?.version === 1 && typeof value.analytics === 'boolean') return value;
      } catch (_) { /* A corrupt decision cannot authorize collection. */ }
      return { version: 0, analytics: false };
    });
    // An account grant cannot override a withdrawal on this browser, and an
    // anonymous grant cannot override an account withdrawal. An explicit
    // signed-in grant updates both records atomically in saveCookieConsent.
    return decisions.find(value => value.analytics !== true) || decisions[0] || null;
  } catch (_) {
    console.error('[DB] Consent lookup failed');
    throw new Error('consent_read_unavailable');
  }
}
