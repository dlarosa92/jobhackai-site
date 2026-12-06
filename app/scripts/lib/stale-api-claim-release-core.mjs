// Bulk release of API operation claims stranded before the client-disconnect
// fix. Pure: builds the read-only preview, the guarded apply statement, the
// receipt check and the production approval check.
// ../stale-api-claim-release.mjs does the reading and writing.
//
// Eligible, and only eligible: kind 'account', purpose 'api', state 'active',
// created at least MIN_AGE_HOURS earlier, on an account with no voice provider
// call that is not 'closed' and no unfinished billing claim, with no receipt
// yet. Migration 036's trigger re-checks all of it when each receipt is written.
import { literal, ref } from './deletion-execution-reconcile-core.mjs';

export const RULE_VERSION = 'stale-api-v1';
export const MIN_AGE_HOURS = 24;
export const MAX_BATCH = 500;

const STRANDED = `c.kind='account' AND c.purpose='api' AND c.state='active'`;
const OLD_ENOUGH = `julianday(c.created_at) <= julianday('now','-${MIN_AGE_HOURS} hours')`;
const OPEN_VOICE_CALL = `EXISTS (SELECT 1 FROM voice_provider_calls v WHERE v.auth_id=c.auth_id AND v.state<>'closed')`;
const UNFINISHED_BILLING = `EXISTS (SELECT 1 FROM account_operation_claims b WHERE b.auth_id=c.auth_id AND b.kind='billing' AND b.state<>'finished')`;
const RECEIPTED = `EXISTS (SELECT 1 FROM account_operation_stale_releases r WHERE r.operation_id=c.id)`;
export const ELIGIBLE = `${STRANDED} AND ${OLD_ENOUGH} AND NOT ${OPEN_VOICE_CALL} AND NOT ${UNFINISHED_BILLING} AND NOT ${RECEIPTED}`;

// Read only. What an apply would release now, and what stays held and why.
// Counts only: no UID, email or content.
export const PREVIEW_SQL = `SELECT
  (SELECT COUNT(*) FROM account_operation_claims c WHERE ${ELIGIBLE}) AS releasable_claims,
  (SELECT COUNT(DISTINCT c.auth_id) FROM account_operation_claims c WHERE ${ELIGIBLE}) AS releasable_accounts,
  (SELECT COUNT(*) FROM account_operation_claims c WHERE ${STRANDED} AND NOT ${OLD_ENOUGH}) AS held_too_recent,
  (SELECT COUNT(*) FROM account_operation_claims c WHERE ${STRANDED} AND ${OLD_ENOUGH} AND ${OPEN_VOICE_CALL}) AS held_open_voice_call,
  (SELECT COUNT(*) FROM account_operation_claims c WHERE ${STRANDED} AND ${OLD_ENOUGH} AND NOT ${OPEN_VOICE_CALL} AND ${UNFINISHED_BILLING}) AS held_unfinished_billing,
  (SELECT COUNT(*) FROM account_operation_claims c WHERE c.state<>'finished' AND NOT (${STRANDED})) AS out_of_scope_unfinished`;

/**
 * One statement: write a receipt for each eligible claim, oldest first, at most
 * `limit`. The trigger settles exactly that claim and aborts the whole
 * statement if any condition no longer holds, so nothing is partly applied.
 */
export function applySql({ batchRef, operatorRef, limit = MAX_BATCH }) {
  if (!ref(batchRef) || !ref(operatorRef)) throw Error('stale_release_reference_invalid');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH) throw Error('stale_release_limit_invalid');
  return `INSERT INTO account_operation_stale_releases (id, operation_id, auth_id, kind, purpose, state_before,
    claim_created_at, updated_before, rule_version, min_age_hours, batch_ref, operator_ref)
  SELECT lower(hex(randomblob(16))), c.id, c.auth_id, c.kind, c.purpose, c.state, c.created_at, c.updated_at,
    '${RULE_VERSION}', ${MIN_AGE_HOURS}, ${literal(batchRef)}, ${literal(operatorRef)}
  FROM account_operation_claims c WHERE ${ELIGIBLE}
  ORDER BY c.created_at, c.id LIMIT ${limit}`;
}

// Read only. What a batch released, counted from its receipts.
export function receiptSql(batchRef) {
  if (!ref(batchRef)) throw Error('stale_release_reference_invalid');
  return `SELECT COUNT(*) AS released, COUNT(DISTINCT auth_id) AS accounts,
    MIN(claim_created_at) AS oldest_claim, MAX(claim_created_at) AS newest_claim
  FROM account_operation_stale_releases WHERE batch_ref=${literal(batchRef)}`;
}

// One production approval covers the first apply and one rerun.
export const APPROVAL_BATCHES = 2;

/**
 * Read only, before a production apply writes anything: the receipts already
 * in its batch, and the batches already released under its approval. A
 * production receipt's operator_ref holds exactly one '/approval:', followed by
 * the approval, so comparing its end finds that approval and no other. Batches
 * are counted from their receipts: a run that released nothing leaves none.
 */
export function approvalUseSql({ batchRef, approval }) {
  if (!ref(batchRef) || !ref(approval)) throw Error('stale_release_reference_invalid');
  const marker = literal(`/approval:${approval}`);
  return `SELECT
  (SELECT COUNT(*) FROM account_operation_stale_releases WHERE batch_ref=${literal(batchRef)}) AS batch_receipts,
  (SELECT COUNT(DISTINCT batch_ref) FROM account_operation_stale_releases
    WHERE substr(operator_ref, -length(${marker}))=${marker}) AS approval_batches`;
}
