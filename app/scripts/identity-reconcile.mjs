#!/usr/bin/env node
// Firebase Authentication and D1 users reconciliation by Firebase UID.
// LOCAL OPERATOR TOOL: never imported by an HTTP route or scheduled worker.
//
//   firebase auth:export firebase-users.json --format=json --project <firebase project>
//   node app/scripts/identity-reconcile.mjs --env=prod|qa|dev --firebase-export=firebase-users.json --report=dry-run.json
//   node app/scripts/identity-reconcile.mjs ... --review=dry-run.json --report=plan.json            (plan, no writes)
//   node app/scripts/identity-reconcile.mjs ... --review=dry-run.json --apply --report=applied.json
//
// The dry run and the plan send only SELECT and PRAGMA statements. An apply
// fills blank D1 emails with the Firebase email for reviewed accounts, and
// nothing else: it never creates or deletes a record and never writes
// activity, terms, credits or interviews. Firebase only accounts are reported,
// not created; their record is created at their next verified app request.
//
// The export holds password hashes: delete it after the run. Reports hold UIDs
// and emails, are created with mode 0600, and never overwrite a file.
// Requires wrangler to be authenticated locally (app/scripts/API_TOKEN_SETUP.md).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTarget } from './lib/deletion-execution-reconcile-core.mjs';
import { d1Query } from './deletion-execution-reconcile.mjs';
import {
  normalizeFirebaseUsers, buildReport, planEmailFill, receiptSql,
  USERS_COLUMNS_SQL, usersSql, PROTECTION_SQL, APP_REQUESTS_SQL, INTERVIEWS_SQL
} from './lib/identity-reconcile-core.mjs';

const ARGUMENTS = { env: 'env', 'firebase-export': 'firebaseExport', report: 'report', review: 'review' };

export function parseArgs(argv) {
  const result = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') {
      if (result.apply) throw Error('reconciliation_duplicate_argument');
      result.apply = true;
      continue;
    }
    const match = /^--(env|firebase-export|report|review)=(.+)$/.exec(arg);
    if (!match || Object.hasOwn(result, ARGUMENTS[match[1]])) throw Error('reconciliation_argument_invalid');
    result[ARGUMENTS[match[1]]] = match[2];
  }
  assertTarget(result.env);
  if (!result.firebaseExport || !result.report || (result.apply && !result.review)) throw Error('reconciliation_arguments_required');
  return result;
}

function readFirebaseExport(path) {
  const text = readFileSync(path, 'utf8');
  let data;
  try { data = JSON.parse(text); } catch { throw Error('reconciliation_firebase_export_invalid'); }
  return { firebase: normalizeFirebaseUsers(data), firebaseExportSha256: createHash('sha256').update(text).digest('hex') };
}

export async function run(args, { query = d1Query, now = Date.now } = {}) {
  // Reserve a private report path first: never overwrite earlier evidence.
  const reportPath = resolve(args.report);
  writeFileSync(reportPath, '', { mode: 0o600, flag: 'wx' });
  const write = value => writeFileSync(reportPath, JSON.stringify(value, null, 2) + '\n');
  try {
    const { firebase, firebaseExportSha256 } = readFirebaseExport(args.firebaseExport);
    const columns = new Set((await query(args.env, USERS_COLUMNS_SQL)).map(column => column.name));
    const d1 = {
      columns,
      users: await query(args.env, usersSql(columns)),
      protection: await query(args.env, PROTECTION_SQL),
      appRequests: await query(args.env, APP_REQUESTS_SQL),
      interviews: await query(args.env, INTERVIEWS_SQL)
    };
    const report = buildReport({ environment: args.env, firebase, firebaseExportSha256, d1, now: now() });
    if (!args.review) {
      write(report);
      return { mode: 'dry_run', summary: report.summary, report: reportPath };
    }
    const plan = planEmailFill(JSON.parse(readFileSync(args.review, 'utf8')), report, args.env);
    const counts = { apply: plan.apply.length, skipped: plan.skipped.length };
    if (!args.apply) {
      write({ mode: 'plan', ...plan });
      return { mode: 'plan', ...counts, report: reportPath };
    }
    // Save the exact statements before dispatch, including if a response is
    // lost. Never re-dispatch automatically after an error.
    write({ mode: 'apply_pending', ...plan });
    const filled = new Set();
    for (const sql of plan.statements) for (const row of await query(args.env, sql)) filled.add(row.auth_id);
    const stored = plan.apply.length ? new Map((await query(args.env, receiptSql(plan.apply.map(c => c.uid)))).map(row => [row.auth_id, row.email])) : new Map();
    const results = plan.apply.map(({ uid, email }) => ({
      uid,
      result: filled.has(uid) && stored.get(uid) === email ? 'filled' : stored.get(uid) === email ? 'already_filled' : 'not_filled'
    }));
    write({ mode: 'applied', environment: plan.environment, databaseId: plan.databaseId,
      firebaseExportSha256: plan.firebaseExportSha256, results, skipped: plan.skipped });
    return { mode: 'applied', filled: results.filter(r => r.result === 'filled').length, ...counts, report: reportPath };
  } catch (error) {
    // Keep any written report (an apply_pending one is evidence); drop an
    // empty reservation so the same path can be used again.
    if (statSync(reportPath).size === 0) rmSync(reportPath);
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await run(parseArgs(process.argv.slice(2)))));
  } catch (error) {
    console.error(/^reconciliation_/.test(error.message) ? error.message : 'reconciliation_failed');
    process.exitCode = 1;
  }
}
