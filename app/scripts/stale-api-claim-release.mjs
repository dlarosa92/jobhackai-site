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
//
// A production apply is refused (production_release_held) until the QA
// application has been reviewed. Output is counts only: no UID, email or
// content. Rule and scope: docs/account-operation-reconciliation.md,
// "Bulk release of stranded API claims".
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTarget } from './lib/deletion-execution-reconcile-core.mjs';
import { d1Query } from './deletion-execution-reconcile.mjs';
import { PREVIEW_SQL, MAX_BATCH, applySql, receiptSql } from './lib/stale-api-claim-release-core.mjs';

export function parseArgs(argv) {
  const result = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') {
      if (result.apply) throw Error('stale_release_duplicate_argument');
      result.apply = true;
      continue;
    }
    const match = /^--(env|batch|operator)=(.+)$/.exec(arg);
    if (!match || Object.hasOwn(result, match[1])) throw Error('stale_release_argument_invalid');
    result[match[1]] = match[2];
  }
  assertTarget(result.env);
  if (result.apply && (!result.batch || !result.operator)) throw Error('stale_release_arguments_required');
  if (!result.apply && (result.batch || result.operator)) throw Error('stale_release_apply_required');
  // Production stays held until the QA application is reviewed; lifting this
  // hold is a reviewed code change, like the other reconciliation tools.
  if (result.apply && result.env === 'prod') throw Error('production_release_held');
  return result;
}

export async function run(args, { query = d1Query } = {}) {
  if (args.apply && args.env === 'prod') throw Error('production_release_held');
  const preview = async () => (await query(args.env, PREVIEW_SQL))[0];
  const before = await preview();
  if (!args.apply) return { environment: args.env, mode: 'preview', before };
  // Each statement releases at most MAX_BATCH claims and is atomic on its own.
  // Stop when nothing eligible remains, or after the batches the preview needs.
  const rounds = Math.ceil(before.releasable_claims / MAX_BATCH) + 1;
  for (let round = 0; round < rounds && (await preview()).releasable_claims > 0; round++) {
    await query(args.env, applySql({ batchRef: args.batch, operatorRef: args.operator }));
  }
  return { environment: args.env, mode: 'apply', batch: args.batch, before,
    receipts: (await query(args.env, receiptSql(args.batch)))[0], after: await preview() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await run(parseArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    const known = /^stale_release_|^production_release_held$|^reconciliation_/.test(error?.message || '');
    console.error(known ? error.message : 'stale_release_failed');
    process.exitCode = 1;
  }
}
