import { getDb } from './db.js';
import { assertDeletionOperationsFinished, assertDeletionQuiescent } from './account-deletion-admission.js';
import { billingCacheKeysForUid } from './billing-utils.js';
import { tombstoneEmailHash, tombstoneEmailHashSql } from './tombstone-email.js';

// Storage/recovery primitive only. Do not wire to production until the handler,
// identity reconciliation, request admission and recovery runner are integrated.
const uidTables = ['linkedin_runs', 'role_usage_log', 'cover_letter_history'];
const userTables = [
  'feature_daily_usage', 'cookie_consents', 'usage_events',
  'interview_question_sets', 'mock_interview_sessions', 'mock_interview_usage',
  'first_resume_snapshots', 'voice_sessions', 'checkout_attributions'
];
const transitions = new Map([
  ['billing_verified', 'prepared'],
  ['identity_removed', 'billing_verified']
]);

function database(env) {
  const db = getDb(env);
  if (!db || typeof db.batch !== 'function') throw new Error('deletion_database_unavailable');
  return db;
}

function validateUid(uid) {
  if (typeof uid !== 'string' || !uid || uid.length > 128) throw new Error('deletion_identity_invalid');
}

function validKeys(keys) {
  if (!Array.isArray(keys) || keys.length > 10000 ||
      keys.some(key => typeof key !== 'string' || !key || key.length > 512)) {
    throw new Error('deletion_manifest_invalid');
  }
  return [...new Set(keys)];
}

async function resumeKeys(db, userId) {
  if (userId == null) return [];
  const rows = (await db.prepare(
    'SELECT id, raw_text_location FROM resume_sessions WHERE user_id = ?'
  ).bind(userId).all()).results;
  if (!Array.isArray(rows)) throw new Error('deletion_manifest_unavailable');
  return rows.flatMap(row => [row.raw_text_location, `resume:${row.id}`].filter(Boolean));
}

// Uploaded resume text is written to KV as resume:<uid>:<timestamp> before any
// D1 row exists; a resume_sessions row (with raw_text_location) is only created
// once the resume is scored. An upload that was never scored therefore has no
// SQL reference, and the D1 manifest alone would leave its text behind after
// the account is deleted. List the owner's keys directly.
//
// The trailing colon keeps the prefix from matching another uid. A listing
// failure propagates, leaving the job retryable with every reference intact,
// like any other KV failure. A binding without list() contributes nothing.
const RESUME_LIST_PAGE_LIMIT = 20;
async function uploadedResumeKeys(kv, uid) {
  if (typeof kv?.list !== 'function') return [];
  const prefix = `resume:${uid}:`;
  const keys = [];
  let cursor;
  for (let page = 0; page < RESUME_LIST_PAGE_LIMIT; page++) {
    const result = await kv.list(cursor ? { prefix, cursor } : { prefix });
    for (const entry of result?.keys || []) {
      if (typeof entry?.name === 'string' && entry.name.startsWith(prefix)) keys.push(entry.name);
    }
    if (result?.list_complete !== false || !result.cursor) return keys;
    cursor = result.cursor;
  }
  throw new Error('deletion_manifest_invalid');
}

// Whether this deletion's tombstone keeps the hash of its address, the one
// free trial guard (isTrialEligible in db.js refuses a trial to any later
// account with that hash). It always does, except for a request marked as
// coming from an unverified address (migration 039, owner decision O11) by an
// account that shows no trial, no payment and no Stripe customer or
// subscription: that address may belong to someone else, who must not lose
// their trial because another person signed up with it and deleted the
// account. Read before the final transaction removes the account row, on
// every attempt. Anything that cannot be read keeps the hash, and a hash once
// written is never replaced by NULL (see the tombstone upsert below).
const TRIAL_EVIDENCE_KV_KEYS = uid => [`cusByUid:${uid}`, `trialEndByUid:${uid}`, `trialUsedByUid:${uid}`];
function hadTrialOrPayment(user) {
  const present = value => value !== undefined && value !== null && value !== '';
  return present(user.trial_ends_at) || Number(user.has_ever_paid) === 1 ||
    present(user.stripe_customer_id) || present(user.stripe_subscription_id) ||
    present(user.subscription_status) || (present(user.plan) && user.plan !== 'free');
}
async function keepsTrialGuard(db, kv, job, marked) {
  if (!marked) return true;
  try {
    if (job.user_id != null) {
      const user = await db.prepare('SELECT * FROM users WHERE id = ? AND auth_id = ?').bind(job.user_id, job.auth_id).first();
      if (user && hadTrialOrPayment(user)) return true;
    }
    if (typeof kv?.get !== 'function') return true;
    for (const key of TRIAL_EVIDENCE_KV_KEYS(job.auth_id)) {
      if ((await kv.get(key)) != null) return true;
    }
    return false;
  } catch (_) {
    return true;
  }
}

/** Save the recoverable manifest before billing or identity side effects.
 * Callers must hold the account's deletion admission lock. Concurrent creation
 * is idempotent, but this function does not itself block application writes. */
export async function prepareDeletionRecovery(env, { uid, email = null }) {
  validateUid(uid);
  const admissionId = await assertDeletionOperationsFinished(env, uid);
  const db = database(env);
  const existing = await db.prepare('SELECT * FROM account_deletion_jobs WHERE auth_id = ?').bind(uid).first();
  if (existing) return existing;
  const user = await db.prepare('SELECT id, email FROM users WHERE auth_id = ?').bind(uid).first();
  const keys = validKeys([
    ...await resumeKeys(db, user?.id),
    `cusByUid:${uid}`, ...billingCacheKeysForUid(uid),
    `user:${uid}:lastResume`, `atsUsage:${uid}:lifetime`, `usage:${uid}`
  ]);
  await db.prepare(`
    INSERT INTO account_deletion_jobs(id, auth_id, user_id, email, kv_keys_json)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(auth_id) DO NOTHING
  `).bind(admissionId, uid, user?.id ?? null, user?.email || email, JSON.stringify(keys)).run();
  const job = await db.prepare('SELECT * FROM account_deletion_jobs WHERE auth_id = ?').bind(uid).first();
  if (!job) throw new Error('deletion_manifest_not_saved');
  return job;
}

/** Persist only confirmed progress. An interrupted identity call stays in
 * billing_verified; the runner must reconcile Firebase, not assume success. */
export async function advanceDeletionRecovery(env, id, phase) {
  const previous = transitions.get(phase);
  if (!previous) throw new Error('deletion_transition_invalid');
  const db = database(env);
  const existing = await db.prepare('SELECT auth_id FROM account_deletion_jobs WHERE id = ?').bind(id).first();
  if (!existing) throw new Error('deletion_job_missing');
  await assertDeletionQuiescent(env, existing.auth_id);
  await db.prepare(`UPDATE account_deletion_jobs SET phase = ?, last_error_code = NULL,
    updated_at = datetime('now') WHERE id = ? AND phase = ?`).bind(phase, id, previous).run();
  const job = await db.prepare('SELECT * FROM account_deletion_jobs WHERE id = ?').bind(id).first();
  if (!job || job.phase !== phase) throw new Error('deletion_transition_conflict');
  return job;
}

/** Withdraw only before confirmed identity removal, while the caller holds the
 * exclusive execution token and has freshly confirmed the identity exists.
 * The transaction refuses a concurrent upgrade to an explicit user request. */
export async function withdrawInactiveDeletion(env, id, executionToken, reason='inactivity_no_longer_eligible') {
  if (typeof executionToken!=='string' || !executionToken) throw new Error('deletion_execution_required');
  if (!['inactivity_no_longer_eligible','inactivity_billing_unconfirmed'].includes(reason)) throw new Error('deletion_withdrawal_reason_invalid');
  const db=database(env);
  const results=await db.batch([
    db.prepare(`INSERT INTO account_deletion_withdrawals(id,auth_id,reason)
      VALUES (?,(SELECT j.auth_id FROM account_deletion_jobs j
      JOIN account_deletion_admissions a ON a.id=j.id AND a.auth_id=j.auth_id
      WHERE j.id=? AND j.execution_token=? AND j.phase IN ('prepared','billing_verified')
        AND a.origin='inactivity' AND a.state='requested'
        AND NOT EXISTS(SELECT 1 FROM account_operation_claims o WHERE o.auth_id=j.auth_id AND o.state<>'finished')),
        ?)`)
      .bind(id,id,executionToken,reason),
    db.prepare(`DELETE FROM account_deletion_jobs WHERE id=? AND execution_token=?
      AND EXISTS(SELECT 1 FROM account_deletion_withdrawals WHERE id=?)`).bind(id,executionToken,id),
    db.prepare(`DELETE FROM account_deletion_admissions WHERE id=? AND origin='inactivity'
      AND EXISTS(SELECT 1 FROM account_deletion_withdrawals WHERE id=?)`).bind(id,id)
  ]);
  if (results.some(result=>result.meta?.changes!==1)) throw new Error('deletion_withdrawal_conflict');
  return {ok:true,status:'withdrawn',reference:id,identityRemoved:false,
    message:'Automatic inactivity cleanup was stopped. Your account and sign-in remain available.'};
}

/** Finish an identity-confirmed job. KV failures retain every SQL reference and
 * the original manifest; D1 erasure and completion are one atomic transaction.
 * Financial captures/refunds/ledger history are intentionally retained. */
export async function finishDeletionRecovery(env, id) {
  const db = database(env);
  const job = await db.prepare('SELECT * FROM account_deletion_jobs WHERE id = ?').bind(id).first();
  if (!job) throw new Error('deletion_job_missing');
  if (job.phase === 'complete') return { complete: true, alreadyComplete: true };
  if (job.phase !== 'identity_removed') throw new Error('deletion_identity_unconfirmed');
  validateUid(job.auth_id);
  await assertDeletionQuiescent(env, job.auth_id);
  if (typeof env.JOBHACKAI_KV?.delete !== 'function') throw new Error('deletion_cache_unavailable');

  let stage = 'manifest';
  try {
    const current = await db.prepare('SELECT id FROM users WHERE auth_id = ?').bind(job.auth_id).first();
    const original = job.user_id == null ? null : await db.prepare('SELECT auth_id FROM users WHERE id = ?').bind(job.user_id).first();
    if ((current && current.id !== job.user_id) || (original && original.auth_id !== job.auth_id)) {
      throw new Error('deletion_identity_conflict');
    }
    const keys = validKeys([
      ...validKeys(JSON.parse(job.kv_keys_json)),
      ...await resumeKeys(db, job.user_id),
      ...await uploadedResumeKeys(env.JOBHACKAI_KV, job.auth_id)
    ]);
    // Keep newly discovered references durable before deleting any of them.
    await db.prepare(`UPDATE account_deletion_jobs SET kv_keys_json = ?, attempts = attempts + 1,
      updated_at = datetime('now') WHERE id = ? AND phase = 'identity_removed'`)
      .bind(JSON.stringify(keys), id).run();

    stage = 'tombstone';
    // Migration 039 marks a request that came from an unverified address
    // (owner decision O11). This read tells whether the column exists and
    // whether the tombstone keeps the address hash; the notice statement
    // below checks the mark again inside the final transaction, so a mark
    // set after this read still suppresses the notice. A database without
    // the column has no marked request (none can be saved there). Any other
    // failure stops here, before anything is deleted.
    let markable = true, marked = false;
    try {
      const mark = await db.prepare('SELECT email_unverified FROM account_deletion_admissions WHERE id = ?').bind(id).first();
      marked = mark?.email_unverified === 1;
    } catch (error) {
      if (!/no such column/i.test(String(error?.message))) throw error;
      markable = false;
    }
    // D1 is authoritative. Never continue if this write fails, including a
    // missing email column: the job stays retryable and nothing is deleted.
    // The tombstone keeps only a one way hash of the normalized address, or
    // no address at all (above). An existing hash is kept. An older raw
    // address is replaced by the new hash; with no address to hash it stays
    // for the cleaner's conversion.
    const emailHash = await keepsTrialGuard(db, env.JOBHACKAI_KV, job, marked) ? await tombstoneEmailHash(job.email) : null;
    await db.prepare(`INSERT INTO deleted_auth_ids(auth_id, email, deleted_at)
      VALUES (?, ?, datetime('now')) ON CONFLICT(auth_id) DO UPDATE SET
      email = CASE WHEN ${tombstoneEmailHashSql('deleted_auth_ids.email')} THEN deleted_auth_ids.email
        ELSE COALESCE(excluded.email, deleted_auth_ids.email) END`)
      .bind(job.auth_id, emailHash).run();

    stage = 'cache';
    for (const key of keys) await env.JOBHACKAI_KV.delete(key);

    stage = 'database';
    const statements = [];
    // A changed owner or phase makes this NOT NULL violation roll back the
    // entire batch. A preflight read alone cannot protect against a race.
    statements.push(db.prepare(`UPDATE account_deletion_jobs SET phase = CASE
      WHEN phase = 'identity_removed'
        AND NOT EXISTS(SELECT 1 FROM users WHERE auth_id = ? AND id IS NOT ?)
        AND NOT EXISTS(SELECT 1 FROM users WHERE id = ? AND auth_id <> ?)
        AND NOT EXISTS(SELECT 1 FROM voice_provider_calls WHERE auth_id=? AND state<>'closed')
        AND NOT EXISTS(SELECT 1 FROM voice_interview_controls WHERE auth_id=? AND legacy_unverified=1)
      THEN phase ELSE NULL END WHERE id = ?`)
      .bind(job.auth_id, job.user_id, job.user_id, job.auth_id, job.auth_id, job.auth_id, id));
    for (const table of uidTables) statements.push(db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(job.auth_id));
    statements.push(db.prepare('DELETE FROM account_inactivity_warnings WHERE auth_id = ?').bind(job.auth_id));
    statements.push(db.prepare("DELETE FROM voice_provider_calls WHERE auth_id = ? AND state='closed'").bind(job.auth_id));
    statements.push(db.prepare('DELETE FROM voice_interview_controls WHERE auth_id = ?').bind(job.auth_id));
    if (job.user_id != null) {
      statements.push(db.prepare('DELETE FROM feedback_sessions WHERE resume_session_id IN (SELECT id FROM resume_sessions WHERE user_id = ?)').bind(job.user_id));
      for (const table of userTables) statements.push(db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(job.user_id));
      statements.push(db.prepare('DELETE FROM resume_sessions WHERE user_id = ?').bind(job.user_id));
      statements.push(db.prepare('DELETE FROM users WHERE id = ? AND auth_id = ?').bind(job.user_id, job.auth_id));
    }
    // Save delivery information atomically before clearing the manifest. A
    // notification outage must never undo erasure or lose its retry record.
    // No deletion email to an address that was unverified when the deletion
    // was requested (owner decision O11): the mark is checked in this
    // statement, so it decides as of this transaction.
    const unmarked = markable ? ' AND NOT EXISTS(SELECT 1 FROM account_deletion_admissions WHERE id=? AND email_unverified=1)' : '';
    statements.push(db.prepare(`INSERT INTO account_deletion_notifications(job_id,email)
      SELECT id,email FROM account_deletion_jobs WHERE id=? AND phase='identity_removed'
        AND email IS NOT NULL AND email<>''${unmarked} ON CONFLICT(job_id) DO NOTHING`).bind(...(markable ? [id, id] : [id])));
    // The retained operational receipt contains no email or resume paths.
    statements.push(db.prepare(`UPDATE account_deletion_jobs SET phase = 'complete',
      email = NULL, kv_keys_json = '[]', last_error_code = NULL,
      completed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND phase = 'identity_removed'`).bind(id));
    statements.push(db.prepare("DELETE FROM account_operation_claims WHERE auth_id = ? AND state = 'finished'").bind(job.auth_id));
    statements.push(db.prepare("UPDATE account_deletion_admissions SET state = 'complete', email = NULL, updated_at = datetime('now') WHERE auth_id = ?").bind(job.auth_id));
    await db.batch(statements);
    return { complete: true, alreadyComplete: false };
  } catch (error) {
    // Keep only a coarse stage, not provider errors or personal data.
    await db.prepare(`UPDATE account_deletion_jobs SET last_error_code = ?,
      updated_at = datetime('now') WHERE id = ? AND phase <> 'complete'`)
      .bind(`cleanup_${stage}_failed`, id).run().catch(() => {});
    throw error;
  }
}
