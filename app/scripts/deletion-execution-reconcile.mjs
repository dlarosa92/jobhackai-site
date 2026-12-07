#!/usr/bin/env node
// Local operator tool; never imported by an HTTP route or scheduled worker.
import { readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTarget } from './lib/deletion-execution-reconcile-core.mjs';
import { d1Execute } from './lib/wrangler-exec.mjs';
import * as jobs from './lib/deletion-execution-reconcile-core.mjs';
import * as operations from './lib/account-operation-reconcile-core.mjs';
import {calls as voiceCalls,legacy as voiceLegacy} from './lib/voice-closure-reconcile-core.mjs';
function target(args) {
  const choices=[['job',jobs,'jobId','job_id'],['operation',operations,'operationId','operation_id'],
    ['voice-call',voiceCalls,'voiceCallId','target_id'],['voice-legacy',voiceLegacy,'voiceLegacyId','target_id']].filter(([arg])=>Boolean(args[arg]));
  if(choices.length!==1)throw Error('reconciliation_one_target_required');
  const [arg,core,key,column]=choices[0];return {core,id:args[arg],key,column};
}
// Production application stays held for every target except the operations
// listed here, and the list is empty. Its one entry so far, the retention
// claim the owner approved on 2026-12-07, was released that day and removed;
// see "Approved production release of one retention claim" in
// docs/account-operation-reconciliation.md. An entry is an operation ID with
// its kind, purpose, disposition and approval reference. Add nothing without a
// new approval. The command line always uses this list; parseArgs and run take
// another one only so that tests can exercise the admission path.
export const PRODUCTION_RELEASES=Object.freeze({});
// The approved entry for a production apply, or production_reconciliation_held.
// Only an operation target can be admitted, never a job or voice target.
function productionRelease(args,releases) {
  const targets=['job','operation','voice-call','voice-legacy'].filter(arg=>Boolean(args[arg]));
  if(targets.length!==1 || targets[0]!=='operation' || !Object.hasOwn(releases,args.operation))throw Error('production_reconciliation_held');
  return releases[args.operation];
}
// Checked again right before dispatch, against the reviewed file, the plan
// built from it and the row read from the database in this run.
function assertProductionRelease(args,review,current,plan,releases) {
  const entry=productionRelease(args,releases);
  if(plan.operationId!==args.operation || current?.id!==args.operation ||
      review?.disposition!==entry.disposition || plan.disposition!==entry.disposition ||
      current.kind!==entry.kind || current.purpose!==entry.purpose ||
      review.evidence?.operatorRef!==entry.approval)throw Error('production_reconciliation_held');
}

export function parseArgs(argv,{releases=PRODUCTION_RELEASES}={}) {
  const result={apply:false};
  for(const arg of argv) {
    if(arg==='--apply') {if(result.apply)throw Error('reconciliation_duplicate_argument');result.apply=true;continue;}
    const match=/^--(env|job|operation|voice-call|voice-legacy|report|review|receipt)=(.+)$/.exec(arg);
    if(!match || Object.hasOwn(result,match[1]))throw Error('reconciliation_argument_invalid');
    result[match[1]]=match[2];
  }
  assertTarget(result.env);
  if(!result.report || (result.apply && !result.review))throw Error('reconciliation_arguments_required');
  if(result.receipt && (result.apply || result.review))throw Error('reconciliation_argument_invalid');
  if(result.apply && result.env==='prod')productionRelease(result,releases);
  const selected=target(result);selected.core.inspectionSql(selected.id);
  return result;
}
// Pinned, quiet wrangler (lib/wrangler-exec.mjs). execute is an injectable
// execFileSync compatible executor; every failure keeps this fixed message.
export function d1Query(environment,sql,{execute}={}) {
  const databaseId=assertTarget(environment);
  try {return d1Execute(databaseId,sql,{execute,timeout:60000,maxBuffer:2*1024*1024});}
  catch {throw Error('reconciliation_database_request_failed');}
}
// Each argument is read once and must be a plain string (apply: true or
// absent), so the target that is checked is the target that is sent.
function plainArgs(args) {
  const result={apply:args.apply===true};
  for(const name of ['env','job','operation','voice-call','voice-legacy','report','review','receipt']) {
    const value=args[name];
    if(value===undefined || value===null || value===false || value==='')continue;
    if(typeof value!=='string')throw Error('reconciliation_argument_invalid');
    result[name]=value;
  }
  return result;
}
export async function run(input,{query=d1Query,now=Date.now,releases=PRODUCTION_RELEASES}={}) {
  const args=plainArgs(input);
  // Reserve a private output path before any possible remote write. Never
  // overwrite the review evidence or an earlier report.
  const selected=target(args),{core,id,key,column}=selected;
  const identifier={[key]:id};
  const fdPath=resolve(args.report);
  writeFileSync(fdPath,'',{mode:0o600,flag:'wx'});
  try {
    if(args.receipt) {
      const receipts=await query(args.env,core.receiptSql(args.receipt,id));
      writeFileSync(fdPath,JSON.stringify({mode:'receipt',environment:args.env,receipts},null,2)+'\n');
      return {mode:'receipt',found:receipts.length===1,report:fdPath};
    }
    const rows=await query(args.env,core.inspectionSql(id));
    if(rows.length!==1)throw Error('reconciliation_job_missing');
    const current=rows[0];
    if(!args.review) {
      writeFileSync(fdPath,JSON.stringify(core.inspectReport(args.env,current,now()),null,2)+'\n');
      return {mode:'inspection',...identifier,report:fdPath};
    }
    const review=JSON.parse(readFileSync(args.review,'utf8'));
    if(review?.snapshot?.id!==id)throw Error('reconciliation_target_mismatch');
    const plan=core.planReconciliation(review,current,args.env,now());
    if(!args.apply) {
      writeFileSync(fdPath,JSON.stringify({mode:'plan',...plan},null,2)+'\n');
      return {mode:'plan',...identifier,report:fdPath};
    }
    if(args.env==='prod')assertProductionRelease(args,review,current,plan,releases);
    // Save the exact candidate command before dispatch, including if its
    // response is lost. Never re-dispatch automatically after an error.
    writeFileSync(fdPath,JSON.stringify({mode:'apply_pending',...plan},null,2)+'\n');
    await query(args.env,plan.sql);
    const receipts=await query(args.env,core.receiptSql(plan.id,id));
    if(receipts.length!==1 || receipts[0][column]!==id || receipts[0].evidence_sha256!==plan.evidenceHash)throw Error('reconciliation_receipt_unconfirmed');
    writeFileSync(fdPath,JSON.stringify({mode:'applied',id:plan.id,...identifier,phase:plan.phase,disposition:plan.disposition,evidenceHash:plan.evidenceHash},null,2)+'\n');
    return {mode:'applied',id:plan.id,...identifier,report:fdPath};
  } catch(error) {
    // An apply_pending report is preserved for read-only receipt lookup.
    throw error;
  }
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {console.log(JSON.stringify(await run(parseArgs(process.argv.slice(2)))));}
  catch(error) {console.error(/^reconciliation_|^production_reconciliation_held$/.test(error.message)?error.message:'reconciliation_failed');process.exitCode=1;}
}
