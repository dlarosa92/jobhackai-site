import { getDb } from './db.js';
import { beginDeletionAdmission, assertDeletionOperationsFinished, assertDeletionQuiescent } from './account-deletion-admission.js';
import { prepareDeletionRecovery, advanceDeletionRecovery, finishDeletionRecovery, withdrawInactiveDeletion } from './account-deletion-recovery.js';
import { cancelBillingBeforeDeletion, assertInactiveBillingClear, stopRenewalsWhileDeletionPending } from './account-deletion-billing.js';
import { inactiveAccountEligibility } from './account-inactivity-policy.js';
import { assertStripeKeyMatchesEnvironment } from './stripe-environment.js';
import { createFirebaseDeletionClient } from '../../../shared/firebase-deletion-client.js';
import { closeOneVoiceCallForDeletion } from './voice-provider-calls.js';
import { isLiveAccountStillUnverified } from './token-address.js';

const messages = {
  waiting_for_operations: 'Your deletion request is saved and is waiting for earlier account activity to finish. Sign-in has not been removed and no subscription has been canceled yet.',
  operations_need_review: 'Your deletion request is saved, but earlier account activity could not be confirmed finished and needs review before deletion can continue. Sign-in has not been removed and no subscription has been canceled yet.',
  waiting_for_voice: 'Your deletion request is saved, but a voice connection has not yet been confirmed closed. Account erasure is waiting for that confirmation.',
  execution_in_progress: 'Your deletion request is saved. Another cleanup attempt needs to finish or be reviewed before it can continue.',
  billing_unconfirmed: 'Your deletion request is saved, but billing is not yet confirmed settled. Sign-in has not been removed. Some subscriptions may already be canceled, open checkouts may have expired and unpaid invoices may already have been forgiven.',
  identity_unconfirmed: 'Your deletion request is saved. Sign-in removal is not yet confirmed, and stored content has not been erased.',
  cleanup_pending: 'Sign-in access has been removed. Your deletion request is saved, but stored-content cleanup is not yet complete.',
  inactivity_billing_unconfirmed: 'Automatic inactivity cleanup is waiting for billing verification. It has not canceled subscriptions or expired checkouts.',
  inactivity_review_required: 'Automatic inactivity cleanup requires review before it can continue.',
  recovery_unavailable: 'Your deletion request is saved, but cleanup is not yet complete.'
};
const complete = job => ({ ok:true,status:'complete',reference:job.id,identityRemoved:true,message:'Your account and saved tool content have been deleted. Required billing and security records are retained.' });
const knownIdentityState = job => job?.phase==='identity_removed'?true:job?.phase==='billing_verified'?null:false;
const pending = (reference,code,identityRemoved=false) => ({ok:true,status:'pending',reference,identityRemoved,code,
  message:messages[code]+' Contact privacy@jobhackai.io with this reference if you need help.'});

// The saved intent already refuses every new account operation, so the set of
// unfinished operations can only shrink. An interactive request may therefore
// wait a bounded time for them instead of leaving the owner fenced until a
// second press. Nothing is cancelled, removed or erased while waiting.
// The wait is kept short: after a browser disconnect an invocation has at most
// 30 seconds left, and the deletion itself must fit in what remains.
const MAX_OPERATIONS_WAIT_MS=15000;
async function operationsFinished(env,uid,waitMs) {
  const deadline=Date.now()+waitMs;
  for(let pause=250;;pause=Math.min(pause*2,2000)) {
    try { await assertDeletionOperationsFinished(env,uid);return 'finished'; }
    catch(error) { if(error.message!=='deletion_operations_pending') throw error; }
    if(!waitMs) return 'waiting';
    // Only an operation that is still running can finish by itself. One whose
    // outcome is uncertain stays until it is reconciled, so do not wait for it.
    const running=await getDb(env).prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE auth_id=? AND state='active'")
      .bind(uid).first('n');
    if(running===0) return 'review';
    const left=deadline-Date.now();
    if(left<=0) return 'waiting';
    await new Promise(resolve=>setTimeout(resolve,Math.min(pause,left)));
  }
}

// A saved request refuses all other account work, in-app cancellation
// included, until it completes. If it is held, the owner who asked for the
// deletion must not keep being billed. This stops renewals only: it does not
// cancel, erase, release a held operation or open the fence, and it is safe to
// repeat. It runs only for the owner's own request and only before billing
// has been verified.
//
// A stop is a fact about one moment. A held operation may still be running
// however old it is, and can change billing afterwards (turn renewal back on,
// or complete a checkout into a new subscription). So the stop is not trusted
// to last by itself: every later billing event for the held account reasserts
// it (reassertRenewalStopForWebhook), and each status check does too.
//
// For the same reason the stop is never put off. It is applied on the very
// request that saves the held deletion, whatever else is still at work: the
// owner may close the page and no billing event may come before the next
// charge, so nothing later can be relied on to apply it. Running next to
// other work causes no billing harm: the stop only sets one flag (after
// releasing a scheduled plan change when Stripe requires that), a
// cancellation still cancels, and a write that turns renewal back on produces
// a billing event, which reasserts the stop. In a rare collision the other
// operation's own write can fail; it is then held as uncertain, as designed.
//
// Returns 'stopped', 'stopped_checkout_closed' (stopped, and an open checkout
// of the owner was closed), 'stopped_checkout_open' (stopped, but an open
// checkout could not be closed yet), 'none' (nothing renews),
// 'checkout_closed' and 'checkout_open' (nothing renews; the same about a
// checkout), 'unconfirmed' (a later try may settle it),
// 'collection_unconfirmed' (renewal is settled, but turning off automatic
// collection of an open invoice could not be confirmed; a later try may
// settle it), 'unverifiable' (ownership or data cannot be proven; no retry can
// settle it) or 'not_applicable' (no held request of the owner before billing
// is verified). 'unconfirmed', 'collection_unconfirmed' and 'unverifiable'
// carry the suffix '_checkout_open' when a checkout could not be closed
// either, so the owner is still warned about it. A checkout that could not be
// closed is tried again on the next status check and billing event.
export async function stopRenewalsForPendingDeletion(env, {uid,email=null}) {
  return (await pendingRenewalStop(env,{uid,email})).status;
}

// The status, and whether a later try may still settle part of it. These are
// kept apart: an outcome reported as unverifiable for one object can still hold
// a retryable failure for another (an open invoice whose automatic collection
// could not be confirmed off, or an open checkout that could not be closed),
// and that one must still be tried again.
async function pendingRenewalStop(env, {uid,email=null}) {
  if (typeof uid!=='string' || !uid || uid.length>128) throw new Error('deletion_identity_invalid');
  const db=getDb(env);
  if (!db) throw new Error('deletion_configuration_unavailable');
  const state=await db.prepare(`SELECT a.origin,a.state,j.phase,COALESCE(j.email,a.email) AS job_email
    FROM account_deletion_admissions a LEFT JOIN account_deletion_jobs j ON j.auth_id=a.auth_id
    WHERE a.auth_id=?1`).bind(uid).first();
  const notApplicable={status:'not_applicable',retry:false};
  if (!state || state.origin!=='user_request' || state.state!=='requested') return notApplicable;
  if (state.phase && state.phase!=='prepared') return notApplicable;
  try {
    const user=await db.prepare('SELECT id,auth_id,email,stripe_customer_id FROM users WHERE auth_id=?').bind(uid).first();
    const outcome=await stopRenewalsWhileDeletionPending(env,{uid,user,email:state.job_email || email});
    // A checkout that could not be closed yet is tried again with the event.
    const retry=outcome.unconfirmed>0 || outcome.collectionUnconfirmed>0 || outcome.openCheckouts>0;
    const result=status=>({status,retry});
    // The warning about a checkout still open is kept whatever else could not
    // be confirmed.
    const open=outcome.openCheckouts?'_checkout_open':'';
    if (outcome.unconfirmed) return result('unconfirmed'+open);
    if (outcome.unprovable) return result('unverifiable'+open);
    if (outcome.collectionUnconfirmed) return result('collection_unconfirmed'+open);
    const stopped=outcome.stopped+outcome.already>0;
    if (outcome.openCheckouts) return result(stopped?'stopped_checkout_open':'checkout_open');
    if (outcome.closedCheckouts) return result(stopped?'stopped_checkout_closed':'checkout_closed');
    return result(stopped?'stopped':'none');
  } catch (_) {
    return {status:'unconfirmed',retry:true};
  }
}

// For a signed billing event whose owner has a saved deletion. The event
// itself stays a no-op for the account, but it is the signal that something
// changed in billing after the stop, so the stop is applied again. When that
// cannot be done or confirmed now, the caller answers so that the event is
// delivered again later.
//
// A deletion run that is at work at that moment does not put the stop off
// either: if that run is killed, nothing else would apply it. For an ordinary
// deletion the event finds nothing left to stop.
export async function reassertRenewalStopForWebhook(env, uid) {
  const {status:renewals,retry}=await pendingRenewalStop(env,{uid}).catch(()=>({status:'unconfirmed',retry:true}));
  // What no retry can settle is not asked for again by itself: it is logged
  // for an operator (no identifiers) and the owner is told on each status
  // check. A retryable failure next to it is still asked for again.
  if (renewals.startsWith('unverifiable')) console.error('[ACCOUNT-DELETION] renewal stop for a held deletion cannot be verified; operator review needed');
  return {retry,renewals};
}

// For an owner's request whose verified token says the address is not
// verified (token-address.js), before anything is saved. The token's claims
// can be up to an hour old, so the live Firebase account decides, read with
// the same Admin client and credentials as identity removal: 'unverified'
// when it still is the unverified account the token was issued for (see
// isLiveAccountStillUnverified), 'sign_in_again' when it is not (verified
// now, another address, the token's sign in method removed, or tokens
// revoked since sign in). With no account any more: 'saved_request' when a
// deletion request of this uid is already saved (one that removed sign in
// and then lost its answer, or stopped before its cleanup finished), so the
// request goes on as before and the saved request keeps its own mark;
// otherwise 'sign_in_again'. A takeover keeps the account, so it never
// reaches that branch. A lookup or read that fails or times out throws, so
// the caller answers 503 and saves nothing. A verified token never comes
// here: that path is unchanged and makes no lookup.
const ADDRESS_LOOKUP_TIMEOUT_MS=5000;
export async function checkUnverifiedRequester(env, {uid,payload}) {
  if (typeof uid!=='string' || !uid || uid.length>128) throw new Error('deletion_identity_invalid');
  const identity=await createFirebaseDeletionClient(env.FIREBASE_SERVICE_ACCOUNT_JSON,env.FIREBASE_PROJECT_ID,{timeoutMs:ADDRESS_LOOKUP_TIMEOUT_MS});
  const account=await identity.addressState(uid);
  if (account===null) {
    const db=getDb(env);
    if (!db) throw new Error('deletion_configuration_unavailable');
    const saved=await db.prepare(`SELECT 1 FROM account_deletion_admissions WHERE auth_id=?1
      UNION ALL SELECT 1 FROM account_deletion_jobs WHERE auth_id=?1 LIMIT 1`).bind(uid).first();
    return saved?'saved_request':'sign_in_again';
  }
  return isLiveAccountStillUnverified(payload,account)?'unverified':'sign_in_again';
}

// Invoked only with a verified request UID, or by a future authenticated runner
// using a stored intent. Never accept an arbitrary UID from an HTTP request body.
// `afterAdmission` (owner requests only) runs once the request is saved and
// before any wait or deletion work, so that what must not depend on this
// invocation surviving (the renewal stop) is done first.
// `emailVerified` (owner requests only) is false only for a request whose
// token says the address is not verified and whose live account
// checkUnverifiedRequester confirmed still unverified. Such a request marks
// its saved request (migration 039) before anything else runs, and
// completion then queues no deletion email (owner decision O11). The mark is
// never cleared.
export async function processAccountDeletion(env, {uid,email=null,requestedByUser=false,waitForOperationsMs=0,afterAdmission=null,emailVerified=true}) {
  if (typeof uid!=='string' || !uid || uid.length>128) throw new Error('deletion_identity_invalid');
  if (typeof requestedByUser!=='boolean') throw new Error('deletion_request_invalid');
  if (typeof emailVerified!=='boolean' || (!emailVerified && !requestedByUser)) throw new Error('deletion_request_invalid');
  if (afterAdmission!==null && (typeof afterAdmission!=='function' || !requestedByUser)) throw new Error('deletion_request_invalid');
  if (!Number.isInteger(waitForOperationsMs) || waitForOperationsMs<0 || waitForOperationsMs>MAX_OPERATIONS_WAIT_MS) throw new Error('deletion_request_invalid');
  const db=getDb(env);
  if (!db || typeof db.batch!=='function') throw new Error('deletion_configuration_unavailable');
  let job=await db.prepare('SELECT * FROM account_deletion_jobs WHERE auth_id=?').bind(uid).first();
  let admission=await db.prepare('SELECT * FROM account_deletion_admissions WHERE auth_id=?').bind(uid).first();
  if (!requestedByUser && !admission) throw new Error('deletion_admission_required');
  if (job?.phase==='complete') return complete(job);
  if (typeof env.JOBHACKAI_KV?.delete!=='function') throw new Error('deletion_configuration_unavailable');
  let identity;
  if (job?.phase!=='identity_removed') {
    if (!assertStripeKeyMatchesEnvironment(env).ok || typeof env.JOBHACKAI_KV?.get!=='function') throw new Error('deletion_configuration_unavailable');
    // Parse and import credentials before accepting a new intent. The client
    // pins its project to the same project used for Firebase token verification.
    identity=await createFirebaseDeletionClient(env.FIREBASE_SERVICE_ACCOUNT_JSON,env.FIREBASE_PROJECT_ID);
  }
  if (requestedByUser) admission=await beginDeletionAdmission(env,{uid,email,origin:'user_request',emailUnverified:!emailVerified});
  if (requestedByUser && !emailVerified) {
    // A new request is saved with the mark in the same statement above; this
    // marks one that was saved earlier. A failure stops here, before the
    // renewal stop, any wait or any deletion work (the endpoint answers 503).
    await db.prepare("UPDATE account_deletion_admissions SET email_unverified=1 WHERE auth_id=? AND origin='user_request'").bind(uid).run();
  }
  if (!['user_request','inactivity'].includes(admission?.origin)) throw new Error('deletion_origin_invalid');
  const inactivity=admission.origin==='inactivity';
  if (afterAdmission) await afterAdmission();
  const operations=await operationsFinished(env,uid,waitForOperationsMs);
  if(operations!=='finished') return pending(admission.id,operations==='review'?'operations_need_review':'waiting_for_operations',knownIdentityState(job));
  job=await prepareDeletionRecovery(env,{uid,email});
  if(job.phase==='complete') return complete(job);
  const execution=crypto.randomUUID();
  const acquired=await db.prepare(`UPDATE account_deletion_jobs SET execution_token=?,execution_started_at=datetime('now'),
    attempts=attempts+1,updated_at=datetime('now') WHERE id=? AND execution_token IS NULL AND phase<>'complete'
    RETURNING *`).bind(execution,job.id).first();
  if(!acquired) {
    const current=await db.prepare('SELECT * FROM account_deletion_jobs WHERE id=?').bind(job.id).first();
    return current?.phase==='complete'?complete(current):pending(job.id,'execution_in_progress',knownIdentityState(current));
  }
  job=acquired;
  // Correlate a crashed execution with its authoritative Worker invocation.
  // These are opaque operation references, not a UID, address or credential.
  console.log('[account-deletion] execution_started',{job:job.id,execution:execution,phase:job.phase});
  let stage='recovery_unavailable',identityRemoved=knownIdentityState(job),billingChecked=false;
  async function closeVoice() {
    stage='waiting_for_voice';
    // The job and call each retain their own exclusive execution. One call
    // per retry bounds provider work. Uncertain results never age into safety.
    if (!(await closeOneVoiceCallForDeletion(env,uid)).closed) throw Error('deletion_voice_pending');
    await assertDeletionQuiescent(env,uid);
  }
  async function checkInactivity() {
    stage='inactivity_review_required';
    const activity=await identity.activity(uid);
    if (!activity) { identityRemoved=null;throw new Error('inactivity_identity_unconfirmed'); }
    identityRemoved=false;
    const user=await db.prepare('SELECT * FROM users WHERE auth_id=?').bind(uid).first();
    if (!user || user.id!==job.user_id) throw new Error('deletion_owner_changed');
    const warning=await db.prepare('SELECT * FROM account_inactivity_warnings WHERE auth_id=?').bind(uid).first();
    if (!inactiveAccountEligibility(user,warning,activity).eligible) {
      return withdrawInactiveDeletion(env,job.id,execution);
    }
    return null;
  }
  async function billing() {
    stage=inactivity?'inactivity_billing_unconfirmed':'billing_unconfirmed';
    await assertDeletionQuiescent(env,uid);
    const user=await db.prepare('SELECT id,auth_id,email,stripe_customer_id FROM users WHERE auth_id=?').bind(uid).first();
    if((user && user.id!==job.user_id) || (!user && job.user_id!==null)) throw new Error('deletion_owner_changed');
    try {
      await (inactivity?assertInactiveBillingClear:cancelBillingBeforeDeletion)(env,{uid,user,email:job.email});
    } catch(error) {
      // Automated cleanup never modified billing. With a fresh confirmation
      // that sign-in still exists, restore access instead of locking a paying
      // or unverifiable account behind an automatic cleanup intent.
      if(inactivity) {
        const stillExists=await identity.exists(uid);
        identityRemoved=stillExists?false:null;
        if(stillExists) return withdrawInactiveDeletion(env,job.id,execution,'inactivity_billing_unconfirmed');
      }
      throw error;
    }
    billingChecked=true;
    return null;
  }
  try {
    if(job.phase==='prepared') {
      if(inactivity) { const withdrawn=await checkInactivity();if(withdrawn)return withdrawn; }
      await closeVoice();
      { const withdrawn=await billing();if(withdrawn)return withdrawn; }
      job=await advanceDeletionRecovery(env,job.id,'billing_verified');
    }
    if(job.phase==='billing_verified') {
      stage='identity_unconfirmed';identityRemoved=null;
      const exists=await identity.exists(uid);
      if(exists) {
        identityRemoved=false;
        if(inactivity) { const withdrawn=await checkInactivity();if(withdrawn)return withdrawn; }
        await closeVoice();
        // On retry, recheck billing if identity removal has not happened.
        // If a previous delete already succeeded, skip provider cancellation.
        if(!billingChecked) { const withdrawn=await billing();if(withdrawn)return withdrawn; }
        // Recheck provider activity after a potentially slow Stripe scan too.
        if(inactivity) { const withdrawn=await checkInactivity();if(withdrawn)return withdrawn; }
        stage='identity_unconfirmed';identityRemoved=null;
        try { await identity.remove(uid); } catch (_) { /* lookup reconciles ambiguous deletion */ }
        if(await identity.exists(uid)) {
          identityRemoved=false;
          throw new Error('deletion_identity_still_present');
        }
      }
      identityRemoved=true;
      await closeVoice();
      job=await advanceDeletionRecovery(env,job.id,'identity_removed');
    }
    if(job.phase==='identity_removed') {
      identityRemoved=true;
      await closeVoice();
      stage='cleanup_pending';
      await finishDeletionRecovery(env,job.id);
      return complete(job);
    }
    throw new Error('deletion_phase_invalid');
  } catch (_) {
    await db.prepare(`UPDATE account_deletion_jobs SET last_error_code=?,updated_at=datetime('now')
      WHERE id=? AND execution_token=? AND phase<>'complete'`).bind(stage,job.id,execution).run().catch(()=>{});
    return pending(job.id,identityRemoved===true?'cleanup_pending':stage,identityRemoved);
  } finally {
    // No lease expiry or takeover. If execution is killed or this write fails,
    // the token remains for explicit reconciliation, not unsafe parallel work.
    await db.prepare(`UPDATE account_deletion_jobs SET execution_token=NULL,execution_started_at=NULL,
      updated_at=datetime('now') WHERE id=? AND execution_token=?`).bind(job.id,execution).run();
  }
}
