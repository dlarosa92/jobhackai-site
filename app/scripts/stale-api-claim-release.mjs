#!/usr/bin/env node
// Bulk release of API operation claims stranded before the client-disconnect
// fix (PR #1309). LOCAL OPERATOR TOOL: never imported by an HTTP route or
// scheduled worker. Requires migration 036 on the target database and wrangler
// authenticated locally (app/scripts/API_TOKEN_SETUP.md).
//
//   node app/scripts/stale-api-claim-release.mjs --env=qa
//       preview: read only counts of what would be released and what stays held
//   node app/scripts/stale-api-claim-release.mjs --env=qa --apply --batch=qa-20261206-1 --operator=<name>
//       writes one receipt per released claim; migration 036's trigger re-checks
//       each claim and settles exactly that claim, or aborts the statement
//   node app/scripts/stale-api-claim-release.mjs --env=prod --apply --batch=prod-YYYYMMDD-1 --operator=<name> \
//     --production-approval=<reference>
//       the same apply in production, which also needs the reference of the
//       owner's recorded approval: issue-<number> or ledger-<number>, optionally
//       followed by one segment such as /comment-<number>. Every receipt of the
//       run records it in operator_ref as <name>/approval:<reference>
//
// Every run, a preview included, needs the owner's go ahead (rule 5 of
// AGENTS.md and CLAUDE.md). Previews and dev and QA applies take no
// --production-approval argument, and dev and QA refuse one
// (production_release_approval_unexpected). Every other target needs it.
//
// Refusals. Before any read: an apply whose batch or operator is not a
// reference (stale_release_reference_invalid); a production apply without an
// approval reference in that form (production_release_approval_required,
// production_release_approval_invalid), with a runbook placeholder left in
// (production_release_placeholder), or with an operator that is not one plain
// name (stale_release_reference_invalid). After one read of the receipts and
// before any write: a production batch that already has receipts
// (stale_release_batch_used), or an approval that already covers two batches,
// the apply and its rerun (production_release_approval_used).
//
// Reads and writes. A read that fails (D1 has failed a read right after a
// write and then answered it normally) is retried once after
// READ_RETRY_DELAY_MS; a second failure aborts the run as before. A write is
// never retried: a failed apply statement aborts the run at once.
//
// Production procedure: preview, owner approval, apply with the approval
// reference, receipts check, rerun after 24 hours. Output is counts only: no
// UID, email or content. Rule, scope and procedure:
// docs/account-operation-reconciliation.md, "Bulk release of stranded API claims".
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTarget, ref } from './lib/deletion-execution-reconcile-core.mjs';
import { d1Query } from './deletion-execution-reconcile.mjs';
import { PREVIEW_SQL, MAX_BATCH, APPROVAL_BATCHES, applySql, approvalUseSql, receiptSql } from './lib/stale-api-claim-release-core.mjs';

// Only these targets apply without an approval reference. Every other one,
// production or any target added later, needs one.
const WITHOUT_APPROVAL = new Set(['dev', 'qa']);
const needsApproval = env => !WITHOUT_APPROVAL.has(env);
// An approval names a numbered issue or ledger entry, optionally followed by one
// segment such as comment-<number>. It holds no ':', and a production operator
// is one plain name with no '/' or ':', so a receipt's operator_ref holds
// exactly one '/approval:' and ends with the approval.
const APPROVAL = /^(?:issue|ledger)-[1-9][0-9]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const OPERATOR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The runbook's placeholders: a production command that still holds one was
// pasted without being filled in.
const PLACEHOLDER = /YYYYMMDD|NNNN|^NAME$|^REFERENCE$/;

// The pause before the one retry of a failed read.
export const READ_RETRY_DELAY_MS = 10000;
const pause = ms => new Promise(done => setTimeout(done, ms));

// The operator reference an apply writes to each receipt. In production it also
// records the owner's approval, so every production receipt names the approval
// it was released under. Dev and QA write the operator reference unchanged.
function receiptOperatorRef({ env, batch, operator, productionApproval }) {
  if (!ref(batch) || !ref(operator)) throw Error('stale_release_reference_invalid');
  if (!needsApproval(env)) {
    if (productionApproval) throw Error('production_release_approval_unexpected');
    return operator;
  }
  if (!productionApproval) throw Error('production_release_approval_required');
  if ([batch, operator, productionApproval].some(value => PLACEHOLDER.test(value))) throw Error('production_release_placeholder');
  if (!APPROVAL.test(productionApproval)) throw Error('production_release_approval_invalid');
  const recorded = `${operator}/approval:${productionApproval}`;
  if (!OPERATOR.test(operator) || !ref(recorded)) throw Error('stale_release_reference_invalid');
  return recorded;
}

export function parseArgs(argv) {
  const result = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') {
      if (result.apply) throw Error('stale_release_duplicate_argument');
      result.apply = true;
      continue;
    }
    const match = /^--(env|batch|operator|production-approval)=(.+)$/.exec(arg);
    const key = match?.[1] === 'production-approval' ? 'productionApproval' : match?.[1];
    if (!key || Object.hasOwn(result, key)) throw Error('stale_release_argument_invalid');
    result[key] = match[2];
  }
  assertTarget(result.env);
  if (result.apply && (!result.batch || !result.operator)) throw Error('stale_release_arguments_required');
  if (!result.apply && (result.batch || result.operator || result.productionApproval)) throw Error('stale_release_apply_required');
  // Every apply checks its batch and operator. A production apply also needs a
  // valid approval reference, and dev and QA refuse one.
  if (result.apply) receiptOperatorRef(result);
  return result;
}

export async function run(args, { query = d1Query, wait = pause } = {}) {
  // Checked again before the first read, for a caller that skips parseArgs.
  assertTarget(args.env);
  const operatorRef = args.apply ? receiptOperatorRef(args) : null;
  const approved = args.apply && needsApproval(args.env);
  // Every read only statement goes through read, which retries a failure
  // once. The apply statement below calls query directly, exactly once.
  // A retried read is counted, and the output names the count when it is not
  // zero, so a run that needed a retry stays auditable.
  let readRetries = 0;
  const read = async sql => {
    try {
      return await query(args.env, sql);
    } catch {
      readRetries++;
      await wait(READ_RETRY_DELAY_MS);
      return query(args.env, sql);
    }
  };
  const withRetries = output => (readRetries ? { ...output, read_retries: readRetries } : output);
  if (approved) {
    // Read only. Nothing is written under a batch that already has receipts, or
    // under an approval that already covers the apply and its rerun.
    const [used] = await read(approvalUseSql({ batchRef: args.batch, approval: args.productionApproval }));
    if (used?.batch_receipts !== 0) throw Error('stale_release_batch_used');
    if (!(used.approval_batches < APPROVAL_BATCHES)) throw Error('production_release_approval_used');
  }
  const preview = async () => (await read(PREVIEW_SQL))[0];
  const before = await preview();
  if (!args.apply) return withRetries({ environment: args.env, mode: 'preview', before });
  // Each statement releases at most MAX_BATCH claims and is atomic on its own.
  // Stop when nothing eligible remains, or after the batches the preview needs.
  const rounds = Math.ceil(before.releasable_claims / MAX_BATCH) + 1;
  for (let round = 0; round < rounds && (await preview()).releasable_claims > 0; round++) {
    await query(args.env, applySql({ batchRef: args.batch, operatorRef }));
  }
  const approval = approved ? { approval: args.productionApproval } : {};
  const receipts = (await read(receiptSql(args.batch)))[0];
  const after = await preview();
  return withRetries({ environment: args.env, mode: 'apply', batch: args.batch, ...approval, before, receipts, after });
}

// What the command line prints on failure: a known refusal by name, otherwise
// a generic code that never repeats a database or provider message.
export function failureCode(error) {
  const known = /^stale_release_|^production_release_|^reconciliation_/.test(error?.message || '');
  return known ? error.message : 'stale_release_failed';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await run(parseArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(failureCode(error));
    process.exitCode = 1;
  }
}
