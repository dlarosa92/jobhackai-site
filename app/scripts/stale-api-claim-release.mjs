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
//       owner's recorded approval (a ledger entry or an issue); every receipt
//       of the run records it in operator_ref as <name>/approval:<reference>
//
// A production preview needs no approval. A production apply without a valid
// approval reference is refused before any read
// (production_release_approval_required, production_release_approval_invalid),
// and dev and QA refuse the argument (production_release_approval_unexpected).
// Production procedure: preview, owner approval, apply with the approval
// reference, receipts check, rerun after 24 hours. Output is counts only: no
// UID, email or content. Rule, scope and procedure:
// docs/account-operation-reconciliation.md, "Bulk release of stranded API claims".
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTarget, ref } from './lib/deletion-execution-reconcile-core.mjs';
import { d1Query } from './deletion-execution-reconcile.mjs';
import { PREVIEW_SQL, MAX_BATCH, applySql, receiptSql } from './lib/stale-api-claim-release-core.mjs';

// The operator reference an apply writes to each receipt. In production it also
// records the owner's approval, so every production receipt names the approval
// it was released under. Dev and QA write the operator reference unchanged.
function receiptOperatorRef({ env, operator, productionApproval }) {
  if (env !== 'prod') {
    if (productionApproval) throw Error('production_release_approval_unexpected');
    return operator;
  }
  if (!productionApproval) throw Error('production_release_approval_required');
  if (!ref(productionApproval)) throw Error('production_release_approval_invalid');
  const recorded = `${operator}/approval:${productionApproval}`;
  if (!ref(operator) || !ref(recorded)) throw Error('stale_release_reference_invalid');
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
  // A production apply needs a valid approval reference; dev and QA refuse one.
  if (result.apply) receiptOperatorRef(result);
  return result;
}

export async function run(args, { query = d1Query } = {}) {
  // Checked again before the first read, for a caller that skips parseArgs.
  const operatorRef = args.apply ? receiptOperatorRef(args) : null;
  const preview = async () => (await query(args.env, PREVIEW_SQL))[0];
  const before = await preview();
  if (!args.apply) return { environment: args.env, mode: 'preview', before };
  // Each statement releases at most MAX_BATCH claims and is atomic on its own.
  // Stop when nothing eligible remains, or after the batches the preview needs.
  const rounds = Math.ceil(before.releasable_claims / MAX_BATCH) + 1;
  for (let round = 0; round < rounds && (await preview()).releasable_claims > 0; round++) {
    await query(args.env, applySql({ batchRef: args.batch, operatorRef }));
  }
  const approval = args.env === 'prod' ? { approval: args.productionApproval } : {};
  return { environment: args.env, mode: 'apply', batch: args.batch, ...approval, before,
    receipts: (await query(args.env, receiptSql(args.batch)))[0], after: await preview() };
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
