import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sqliteD1} from './sqlite-d1-helper.mjs';
import {admitAccountOperation,settleAccountOperation,beginDeletionAdmission,assertDeletionQuiescent} from '../account-deletion-admission.js';
import {inspectionSql,inspectReport,planReconciliation,receiptSql} from '../../../scripts/lib/account-operation-reconcile-core.mjs';
import * as jobs from '../../../scripts/lib/deletion-execution-reconcile-core.mjs';
import {calls as voiceCalls,legacy as voiceLegacy} from '../../../scripts/lib/voice-closure-reconcile-core.mjs';
import {run,parseArgs,PRODUCTION_RELEASES} from '../../../scripts/deletion-execution-reconcile.mjs';
const NOW=Date.parse('2026-09-20T12:00:00Z');
function setup(t) {
  const db=sqliteD1();t.after(()=>db.close());
  db.exec(readFileSync(new URL('../../../db/schema.sql',import.meta.url),'utf8'));
  for(const name of ['024_collected_payments','025_checkout_attribution','026_payment_campaign_links','027_analytics_delivery','028_account_deletion_recovery'])db.exec(readFileSync(new URL('../../../db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  db.exec(`INSERT INTO users(id,auth_id,email) VALUES(1,'owner','private@example.test');
    INSERT INTO stripe_collected_payments(charge_id,payment_intent_id,customer_id,environment,livemode,currency,amount_captured,charge_created_at,first_event_id,last_event_id)
      VALUES('ch_test','pi_test','cus_test','qa',0,'usd',3900,100,'evt_test','evt_test');
    INSERT INTO checkout_attributions(checkout_session_id,user_id,client_id,stripe_customer_id,environment,captured_at,expires_at)
      VALUES('cs_test',1,'browser','cus_test','qa',100,9999999999999);
    INSERT INTO analytics_delivery(event_key,charge_id,checkout_session_id,event_name,event_at,state,created_at,updated_at)
      VALUES('purchase:ch_test','ch_test','cs_test','purchase',100,'uncertain',100,100);`);
  t.mock.method(globalThis,'fetch',()=>assert.fail('Reconciliation must never contact a provider'));
  const env={DB:db};
  const add=async(purpose,kind='account',options={})=>{
    const claim=await admitAccountOperation(env,'owner',kind,{purpose,...options});
    await db.prepare("UPDATE account_operation_claims SET state='uncertain',created_at='2026-09-20 10:00:00',updated_at='2026-09-20 11:00:00' WHERE id=?").bind(claim.id).run();
    return claim;
  };
  return {db,env,add,read:id=>db.prepare(inspectionSql(id)).first(),
    audits:()=>db.prepare('SELECT * FROM account_operation_reconciliations').all().then(r=>r.results),
    apply:async(claim,disposition='verified',status='settled')=>{
      const current=await db.prepare(inspectionSql(claim.id)).first();const report=reviewed(current,disposition,status);
      const plan=planReconciliation(report,current,'qa',NOW);await db.prepare(plan.sql).run();return plan;
    }};
}
function reviewed(row,disposition='verified',status='settled') {
  const report=inspectReport('qa',row,NOW);report.disposition=disposition;
  report.evidence={operatorRef:'fixture-operator',
    invocation:{status:'terminated',executionToken:row.id,observedAt:'2026-09-20T11:50:00Z',reference:'fixture/invocation'},
    providers:{status,pendingRequests:false,observedAt:'2026-09-20T11:55:00Z',reference:'fixture/effects'}};
  return report;
}
test('verified API and webhook work can release deletion after recorded review without changing money',async t=>{
  const f=setup(t),api=await f.add('api','billing'),webhook=await f.add('webhook','billing',{webhookEventId:'evt_test'});
  await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  await f.apply(api);await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  await f.apply(webhook);await assertDeletionQuiescent(f.env,'owner');
  assert.equal((await f.audits()).length,2);assert.equal(await f.db.prepare('SELECT amount_captured FROM stripe_collected_payments').first('amount_captured'),3900);
  assert.equal(await f.db.prepare('SELECT COUNT(*) n FROM account_deletion_jobs').first('n'),0);
});
test('a stopped retention pass may release maintenance for the normal idempotent retry, without claiming cleanup complete',async t=>{
  const f=setup(t),claim=await f.add('retention','maintenance');
  await assert.rejects(admitAccountOperation(f.env,'owner'),/operation_busy/);
  await f.apply(claim,'retry_storage','storage_only');
  const ordinary=await admitAccountOperation(f.env,'owner');await settleAccountOperation(f.env,ordinary,'finished');
  assert.equal((await f.audits())[0].disposition,'retry_storage');assert.equal(await f.db.prepare('SELECT COUNT(*) n FROM users').first('n'),1);
});
test('financial operations cannot use delivery suppression or storage-only evidence to hide unresolved effects',async t=>{
  const f=setup(t),claim=await f.add('api','billing'),row=await f.read(claim.id);
  for(const [disposition,status] of [['suppress_delivery','settled_unknown'],['retry_storage','storage_only'],['verified','settled_unknown'],['verified','storage_only']])
    assert.throws(()=>planReconciliation(reviewed(row,disposition,status),row,'qa',NOW),/disposition_invalid|evidence_required/);
  assert.equal((await f.read(claim.id)).state,'uncertain');assert.equal((await f.audits()).length,0);
});
test('suppressed Analytics retains uncertainty and permanently prevents a reset outbox from recollecting the event',async t=>{
  const f=setup(t),claim=await f.add('analytics','account',{analyticsEventKey:'purchase:ch_test'});
  await f.apply(claim,'suppress_delivery','settled_unknown');
  const delivery=await f.db.prepare('SELECT * FROM analytics_delivery').first();assert.equal(delivery.state,'uncertain');assert.equal(delivery.verified_at,null);
  f.db.exec("UPDATE analytics_delivery SET state='pending';DELETE FROM account_operation_claims");
  for(const uid of ['owner','foreign-owner'])await assert.rejects(admitAccountOperation(f.env,uid,'account',{analyticsEventKey:'purchase:ch_test'}),/delivery_suppressed/);
  const other=await admitAccountOperation(f.env,'owner','account',{analyticsEventKey:'refund:re_other'});assert.equal(other.purpose,'analytics');
  assert.equal(await f.db.prepare('SELECT amount_captured FROM stripe_collected_payments').first('amount_captured'),3900);
});
test('accepted Analytics remains accepted-unverified and a reconciliation cannot authorize replay or fabricate GA verification',async t=>{
  const f=setup(t),claim=await f.add('analytics','account',{analyticsEventKey:'purchase:ch_test'});
  let row=await f.read(claim.id);assert.throws(()=>planReconciliation(reviewed(row),row,'qa',NOW),/delivery_not_verified/);
  f.db.exec("UPDATE analytics_delivery SET state='accepted_unverified'");await f.apply(claim);
  assert.equal(await f.db.prepare('SELECT verified_at FROM analytics_delivery').first('verified_at'),null);
  f.db.exec("UPDATE analytics_delivery SET state='pending'");
  await assert.rejects(admitAccountOperation(f.env,'owner','account',{analyticsEventKey:'purchase:ch_test'}),/delivery_suppressed/);
});
test('suppressed follow-up remains suppressed after a manual marker reset, while ordinary account work resumes',async t=>{
  const f=setup(t),claim=await f.add('followup');await f.apply(claim,'suppress_delivery','settled_unknown');
  assert.ok(await f.db.prepare('SELECT voice_followup_email_sent_at FROM users').first('voice_followup_email_sent_at'));
  f.db.exec('UPDATE users SET voice_followup_email_sent_at=NULL');
  await assert.rejects(admitAccountOperation(f.env,'owner','account',{purpose:'followup'}),/operation_suppressed/);
  assert.ok(await admitAccountOperation(f.env,'owner'));
});
test('inactivity suppression does not start a notice period or block an explicit deletion request',async t=>{
  const f=setup(t),claim=await f.add('inactivity','maintenance');
  await f.db.prepare("INSERT INTO account_inactivity_warnings(id,auth_id,email,state,operation_id) VALUES('warning','owner','private@example.test','sending',?)").bind(claim.id).run();
  await f.apply(claim,'suppress_delivery','settled_unknown');
  assert.equal(await f.db.prepare('SELECT state FROM account_inactivity_warnings').first('state'),'needs_review');
  assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);
  await assert.rejects(admitAccountOperation(f.env,'owner','maintenance',{purpose:'inactivity'}),/operation_suppressed/);
  await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});await assertDeletionQuiescent(f.env,'owner');
});
for(const sql of ["UPDATE account_operation_claims SET state='finished'","UPDATE account_operation_claims SET purpose='api'",
  "UPDATE account_operation_claims SET updated_at='2026-09-20 11:59:00'","UPDATE users SET voice_followup_email_sent_at='2026-09-20 11:58:00'",
  "UPDATE users SET auth_id='changed-owner'"])test(`atomic snapshot rejects concurrent change: ${sql}`,async t=>{
  const f=setup(t),claim=await f.add('followup'),row=await f.read(claim.id),plan=planReconciliation(reviewed(row,'suppress_delivery','settled_unknown'),row,'qa',NOW);
  f.db.exec(sql);const before=await f.read(claim.id);await assert.rejects(f.db.prepare(plan.sql).run());
  assert.deepEqual(await f.read(claim.id),before);assert.equal((await f.audits()).length,0);
});
test('suppression and hold settlement roll back together if updating the marker fails',async t=>{
  const f=setup(t),claim=await f.add('followup');
  f.db.exec("CREATE TRIGGER reject_marker BEFORE UPDATE OF voice_followup_email_sent_at ON users BEGIN SELECT RAISE(ABORT,'fixture_failure'); END;");
  await assert.rejects(f.apply(claim,'suppress_delivery','settled_unknown'));
  assert.equal((await f.read(claim.id)).state,'uncertain');assert.equal((await f.audits()).length,0);
});
test('replay and overlapping plans cannot settle an operation twice',async t=>{
  const f=setup(t),claim=await f.add('api'),row=await f.read(claim.id),report=reviewed(row);
  const a=planReconciliation(report,row,'qa',NOW),b=planReconciliation(report,row,'qa',NOW);
  await f.db.prepare(a.sql).run();await assert.rejects(f.db.prepare(b.sql).run());await assert.rejects(f.db.prepare(a.sql).run());
  assert.equal((await f.audits()).length,1);
});
test('missing or live execution evidence, wrong target and missing delivery receipts refuse release',async t=>{
  const f=setup(t),claim=await f.add('inactivity','maintenance'),row=await f.read(claim.id);
  assert.throws(()=>planReconciliation(reviewed(row),row,'qa',NOW),/delivery_not_verified/);
  const report=reviewed(row,'suppress_delivery','settled_unknown');report.evidence.invocation.status='running';
  assert.throws(()=>planReconciliation(report,row,'qa',NOW),/evidence_required/);
  report.evidence=null;assert.throws(()=>planReconciliation(report,row,'qa',NOW),/evidence_required/);
  assert.throws(()=>planReconciliation(reviewed(row),row,'dev',NOW),/target_mismatch/);
});
test('CLI operation mode is exclusive, private and supports apply receipt lookup against real SQLite',async t=>{
  const f=setup(t),claim=await f.add('followup'),row=await f.read(claim.id),dir=mkdtempSync(join(tmpdir(),'operation-review-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const review=join(dir,'review.json');writeFileSync(review,JSON.stringify(reviewed(row,'suppress_delivery','settled_unknown')));
  const args=parseArgs(['--env=qa','--operation='+claim.id,'--review='+review,'--report='+join(dir,'apply.json'),'--apply']);
  assert.throws(()=>parseArgs(['--env=qa','--job=job','--operation=operation','--report=/tmp/test']));
  const query=async(env,sql)=>(await f.db.prepare(sql).all()).results;
  const result=await run(args,{query,now:()=>NOW});assert.equal(result.operationId,claim.id);assert.equal(result.mode,'applied');
  const receipt=await run({env:'qa',operation:claim.id,receipt:result.id,report:join(dir,'receipt.json')},{query});assert.equal(receipt.found,true);
  const report=inspectReport('qa',row,NOW);assert.equal(JSON.stringify(report).includes('private@example.test'),false);
});
test('purpose and operation kind cannot be mislabeled to evade reconciliation policy',async t=>{
  const f=setup(t);
  for(const [kind,options] of [['billing',{purpose:'followup'}],['maintenance',{purpose:'retention',analyticsEventKey:'purchase:ch_test'}],
    ['account',{purpose:'analytics'}],['billing',{purpose:'api',webhookEventId:'evt_test'}],['account',{purpose:'__proto__'}]])
    await assert.rejects(admitAccountOperation(f.env,'owner',kind,options));
  assert.equal(await f.db.prepare('SELECT COUNT(*) n FROM account_operation_claims').first('n'),0);
});

// Production application: only an operation on the allowlist, and nothing
// else. The list itself is empty; RELEASES is the entry it held on 2026-12-07,
// injected here so the admission path stays tested.
const APPROVED='2ef87063-5a64-42e2-82a1-6655a06b988f',APPROVAL='owner-approval-2026-12-07-retention-claim';
const RELEASES={[APPROVED]:{kind:'maintenance',purpose:'retention',disposition:'retry_storage',approval:APPROVAL}};
const PROD_NOW=Date.parse('2026-12-07T12:00:00Z'),KEY='a'.repeat(64);
const isHeld=error=>error.message==='production_reconciliation_held';
function approvedRow(patch={}) {
  return {id:APPROVED,auth_id:'approved-owner',kind:'maintenance',purpose:'retention',state:'active',
    created_at:'2026-11-01 02:13:31',updated_at:'2026-11-01 02:13:31',webhook_event_id:null,analytics_event_key:null,
    user_id:7,followup_marker:null,warning_id:null,warning_state:null,warning_operation:null,warning_receipt:null,
    warning_sent_at:null,warning_user_time:null,analytics_state:null,analytics_updated_at:null,...patch};
}
function evidence(executionToken,{operatorRef=APPROVAL,status='storage_only',providerObservedAt='2026-12-07T11:55:00Z',providers={}}={}) {
  return {operatorRef,
    invocation:{status:'terminated',executionToken,observedAt:'2026-12-07T11:50:00Z',reference:'developers.cloudflare.com/workers/platform/limits'},
    providers:{status,pendingRequests:false,observedAt:providerObservedAt,reference:'fixture/retention-storage',...providers}};
}
function productionReview(row,{disposition='retry_storage',environment='prod',...options}={}) {
  const report=inspectReport(environment,row,PROD_NOW);report.disposition=disposition;
  report.evidence=evidence(row.id,{status:disposition==='retry_storage'?'storage_only':disposition==='suppress_delivery'?'settled_unknown':'settled',...options});
  return report;
}
function privateDir(t) {
  const dir=mkdtempSync(join(tmpdir(),'production-release-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;
}
// Runs one production apply against rows served by a fake executor and
// returns the refusal, every statement it was sent and the report's content.
async function heldApply(t,args,row,review,listed={releases:RELEASES}) {
  const dir=privateDir(t),reviewPath=join(dir,'review.json'),report=join(dir,'apply.json'),sent=[];
  writeFileSync(reviewPath,JSON.stringify(review));
  let error;
  try {await run({...args,env:'prod',apply:true,review:reviewPath,report},{...listed,now:()=>PROD_NOW,query:async(env,sql)=>{sent.push(sql);return [row];}});}
  catch(caught) {error=caught;}
  return {error,sent,report:readFileSync(report,'utf8')};
}
test('the production allowlist is empty: every production apply is held, the released operation included',async t=>{
  assert.deepEqual(PRODUCTION_RELEASES,{});assert.ok(Object.isFrozen(PRODUCTION_RELEASES));
  const tail=['--review=/tmp/review.json','--report=/tmp/report.json','--apply'];
  for(const target of ['--operation='+APPROVED,'--operation=3f1d2c4b-1111-4111-8111-111111111111','--job='+APPROVED,'--voice-call='+APPROVED,'--voice-legacy='+APPROVED])
    assert.throws(()=>parseArgs(['--env=prod',target,...tail]),isHeld,target);
  // run() holds it too, before any write, even with a review that was valid for the approved release.
  const row=approvedRow(),held=await heldApply(t,{operation:APPROVED},row,productionReview(row),{});
  assert.ok(held.error && isHeld(held.error));assert.equal(held.report,'');assert.deepEqual(held.sent,[inspectionSql(APPROVED)]);
  // Inspection, preview and receipt lookup stay available.
  for(const mode of [[],['--review=/tmp/review.json'],['--receipt=receipt-1']])
    assert.equal(parseArgs(['--env=prod','--operation='+APPROVED,'--report=/tmp/report.json',...mode]).apply,false);
});
test('production apply passes argument parsing only for an operation on the allowlist, never for a job or voice target',()=>{
  const tail=['--review=/tmp/review.json','--report=/tmp/report.json','--apply'],listed={releases:RELEASES};
  assert.equal(parseArgs(['--env=prod','--operation='+APPROVED,...tail],listed).operation,APPROVED);
  for(const target of ['--operation=3f1d2c4b-1111-4111-8111-111111111111','--operation=2EF87063-5A64-42E2-82A1-6655A06B988F',
    '--operation=constructor','--operation=hasOwnProperty','--job='+APPROVED,'--voice-call='+APPROVED,'--voice-legacy='+APPROVED,
    '--job=job','--voice-call=attempt','--voice-legacy=session'])
    assert.throws(()=>parseArgs(['--env=prod',target,...tail],listed),isHeld,target);
  assert.throws(()=>parseArgs(['--env=prod','--operation='+APPROVED,'--job=job',...tail],listed),isHeld);
  // Inspection, preview and receipt lookup stay available for every production target.
  for(const target of ['--job=job','--operation=other','--voice-call=attempt','--operation='+APPROVED])
    for(const mode of [[],['--review=/tmp/review.json'],['--receipt=receipt-1']])
      assert.equal(parseArgs(['--env=prod',target,'--report=/tmp/report.json',...mode]).apply,false);
});
test('production apply of an operation outside the allowlist is held in run() before any write',async t=>{
  for(const id of ['3f1d2c4b-1111-4111-8111-111111111111','constructor']) {
    const row=approvedRow({id}),held=await heldApply(t,{operation:id},row,productionReview(row));
    assert.ok(held.error && isHeld(held.error),id);assert.equal(held.report,'');
    assert.deepEqual(held.sent,[inspectionSql(id)]);
  }
});
test('production apply of a job or voice target is held in run() even with a valid plan and the approved ID',async t=>{
  const job={id:APPROVED,auth_id:'approved-owner',phase:'billing_verified',execution_token:'execution-1',execution_started_at:'2026-12-07 10:00:00',
    attempts:1,updated_at:'2026-12-07 10:30:00',origin:'user_request',admission_state:'requested',pending_operations:0};
  const jobReview=jobs.inspectReport('prod',job,PROD_NOW);jobReview.evidence=evidence('execution-1',{status:'settled'});
  const call={id:APPROVED,auth_id:'approved-owner',session_id:'11111111-1111-4111-8111-111111111111',state:'uncertain',provider_call_id:'rtc_known',
    provider_key_sha256:KEY,execution_token:'execution',created_at:'2026-12-07 11:00:00',updated_at:'2026-12-07 11:10:00',last_error_code:null,
    provider_closed_at:null,control_owner:'approved-owner',current_attempt_id:APPROVED,deadline_at:'2026-12-07 11:20:00',reserved_at:'2026-12-07 11:00:00',
    legacy_unverified:0,closed_at:null,control_created:'2026-12-07 11:00:00',control_updated:'2026-12-07 11:10:00'};
  const callReview=voiceCalls.inspectReport('prod',call,PROD_NOW);callReview.resolution='closed';
  callReview.evidence=evidence('execution',{status:'closed',providers:{environment:'prod',projectRef:'fixture/project',
    scope:'one_create_attempt',attemptId:APPROVED,providerKeySha256:KEY,providerCallId:'rtc_known'}});
  const session={id:APPROVED,auth_id:'approved-owner',session_id:APPROVED,created_at:'2026-12-07 11:00:00',control_owner:'approved-owner',
    current_attempt_id:null,deadline_at:'2026-12-07 11:20:00',reserved_at:'2026-12-07 11:00:00',legacy_unverified:1,closed_at:'2026-12-07 11:10:00',
    control_created:'2026-12-07 11:00:00',control_updated:'2026-12-07 11:10:00',pending_calls:0};
  const sessionReview=voiceLegacy.inspectReport('prod',session,PROD_NOW);sessionReview.resolution='legacy_drained';
  sessionReview.evidence=evidence(APPROVED,{status:'legacy_drained',providers:{environment:'prod',projectRef:'fixture/project',
    scope:'environment_legacy_calls',issuersDisabled:true,credentialsDrained:true,allInvocationsTerminal:true}});
  for(const [arg,core,row,review] of [['job',jobs,job,jobReview],['voice-call',voiceCalls,call,callReview],['voice-legacy',voiceLegacy,session,sessionReview]]) {
    // The plan itself is valid, so the refusal comes from the production hold.
    assert.match(core.planReconciliation(review,row,'prod',PROD_NOW).sql,/^INSERT INTO /);
    const held=await heldApply(t,{[arg]:APPROVED},row,review);
    assert.ok(held.error && isHeld(held.error),arg);assert.equal(held.report,'');assert.deepEqual(held.sent,[core.inspectionSql(APPROVED)]);
  }
});
test('a listed operation is held in run() when its disposition, kind, purpose or approval reference differs',async t=>{
  const args=parseArgs(['--env=prod','--operation='+APPROVED,'--review=/tmp/review.json','--report=/tmp/report.json','--apply'],{releases:RELEASES});
  const cases=[
    ['verified disposition',approvedRow(),{disposition:'verified'}],
    ['generic maintenance purpose',approvedRow({purpose:'maintenance'}),{disposition:'verified'}],
    ['inactivity purpose',approvedRow({purpose:'inactivity'}),{disposition:'suppress_delivery'}],
    ['account kind and API purpose',approvedRow({kind:'account',purpose:'api'}),{disposition:'verified'}],
    ['operator reference',approvedRow(),{operatorRef:'fixture-operator'}],
    ['extended approval reference',approvedRow(),{operatorRef:APPROVAL+'/extra'}],
    ['earlier approval reference',approvedRow(),{operatorRef:'owner-approval-2026-12-06-retention-claim'}]];
  for(const [name,row,options] of cases) {
    const review=productionReview(row,options);planReconciliation(review,row,'prod',PROD_NOW);
    const held=await heldApply(t,{operation:args.operation},row,review);
    assert.ok(held.error && isHeld(held.error),name);assert.equal(held.report,'',name);assert.deepEqual(held.sent,[inspectionSql(APPROVED)],name);
  }
  // retry_storage on a claim that is not a retention maintenance claim, stale
  // evidence and a changed row are refused by the unchanged plan checks.
  for(const [name,row,review,code] of [
    ['account kind',approvedRow({kind:'account'}),productionReview(approvedRow({kind:'account'})),/operation_not_releasable/],
    ['maintenance purpose',approvedRow({purpose:'maintenance'}),productionReview(approvedRow({purpose:'maintenance'})),/disposition_invalid/],
    ['evidence older than 30 minutes',approvedRow(),productionReview(approvedRow(),{providerObservedAt:'2026-12-07T11:29:00Z'}),/evidence_required/],
    ['changed row',approvedRow({updated_at:'2026-12-07 11:59:00'}),productionReview(approvedRow()),/snapshot_changed/]]) {
    const held=await heldApply(t,{operation:args.operation},row,review);
    assert.match(held.error?.message,code,name);assert.equal(held.report,'',name);assert.deepEqual(held.sent,[inspectionSql(APPROVED)],name);
  }
});
test('a listed retention claim applies on production through an injected executor: the planned SQL once, then its receipt',async t=>{
  const dir=privateDir(t),row=approvedRow(),review=productionReview(row),reviewPath=join(dir,'review.json'),reportPath=join(dir,'apply.json');
  writeFileSync(reviewPath,JSON.stringify(review));
  const args=parseArgs(['--env=prod','--operation='+APPROVED,'--review='+reviewPath,'--report='+reportPath,'--apply'],{releases:RELEASES});
  const sent=[];let pending;
  const query=async(env,sql)=>{
    assert.equal(env,'prod');sent.push(sql);
    if(sql===inspectionSql(APPROVED))return [row];
    if(sql.startsWith('INSERT')) {
      // The apply_pending report is written before dispatch and holds the plan.
      pending=JSON.parse(readFileSync(reportPath,'utf8'));assert.equal(pending.mode,'apply_pending');return [];
    }
    assert.equal(sql,receiptSql(pending.id,APPROVED));
    return [{id:pending.id,operation_id:APPROVED,disposition:'retry_storage',evidence_sha256:pending.evidenceHash,created_at:'2026-12-07 12:00:00'}];
  };
  const result=await run(args,{query,now:()=>PROD_NOW,releases:RELEASES});
  assert.deepEqual(result,{mode:'applied',id:pending.id,operationId:APPROVED,report:reportPath});
  assert.deepEqual(sent,[inspectionSql(APPROVED),pending.sql,receiptSql(pending.id,APPROVED)]);
  // The same plan the operations core builds from this review, apart from its new receipt ID.
  const expected=planReconciliation(review,row,'prod',PROD_NOW);
  assert.equal(pending.evidenceHash,expected.evidenceHash);assert.equal(pending.disposition,'retry_storage');
  assert.equal(pending.sql.replace(pending.id,'RECEIPT'),expected.sql.replace(expected.id,'RECEIPT'));
  assert.ok(pending.sql.includes(`'${APPROVAL}'`));
  const applied=JSON.parse(readFileSync(reportPath,'utf8'));
  assert.deepEqual(applied,{mode:'applied',id:pending.id,operationId:APPROVED,disposition:'retry_storage',evidenceHash:expected.evidenceHash});
  assert.equal(statSync(reportPath).mode & 0o777,0o600);
  // An unconfirmed receipt still fails, and the apply_pending report remains for lookup.
  const lost=join(dir,'lost.json');
  await assert.rejects(run({...args,report:lost},{releases:RELEASES,now:()=>PROD_NOW,query:async(env,sql)=>sql.startsWith('SELECT c.id')?[row]:[]}),/receipt_unconfirmed/);
  assert.equal(JSON.parse(readFileSync(lost,'utf8')).mode,'apply_pending');
});
test('on real SQLite a listed production release settles only that retention claim and leaves every other claim untouched',async t=>{
  const f=setup(t),dir=privateDir(t);
  f.db.exec(`INSERT INTO users(id,auth_id,email) VALUES(2,'other-owner','other@example.test');
    INSERT INTO account_operation_claims(id,auth_id,kind,purpose,state,created_at,updated_at) VALUES
    ('${APPROVED}','owner','maintenance','retention','active','2026-11-01 02:13:31','2026-11-01 02:13:31'),
    ('other-retention','other-owner','maintenance','retention','active','2026-11-01 02:13:31','2026-11-01 02:13:31'),
    ('other-uncertain','third-owner','maintenance','retention','uncertain','2026-11-02 03:00:00','2026-11-02 03:05:00'),
    ('other-api','fourth-owner','account','api','active','2026-11-03 04:00:00','2026-11-03 04:00:00'),
    ('other-finished','fourth-owner','account','api','finished','2026-11-03 04:00:00','2026-11-03 04:01:00');`);
  const others=()=>f.db.prepare(`SELECT * FROM account_operation_claims WHERE id<>'${APPROVED}' ORDER BY id`).all().then(r=>r.results);
  const before=await others(),users=await f.db.prepare('SELECT * FROM users ORDER BY id').all();
  await assert.rejects(admitAccountOperation(f.env,'owner'),/account_operation_busy/);
  const sent=[],query=async(env,sql)=>{assert.equal(env,'prod');sent.push(sql);return (await f.db.prepare(sql).all()).results;};
  const path=name=>join(dir,name);
  // Inspect, review, preview, apply, then look up the receipt.
  await run(parseArgs(['--env=prod','--operation='+APPROVED,'--report='+path('inspection.json')]),{query,now:()=>PROD_NOW});
  const review=JSON.parse(readFileSync(path('inspection.json'),'utf8'));
  assert.equal(review.environment,'prod');assert.equal(review.snapshot.user_id,1);assert.equal(review.snapshot.state,'active');
  review.disposition='retry_storage';review.evidence=evidence(APPROVED);writeFileSync(path('review.json'),JSON.stringify(review));
  await run(parseArgs(['--env=prod','--operation='+APPROVED,'--review='+path('review.json'),'--report='+path('plan.json')]),{query,now:()=>PROD_NOW});
  const plan=JSON.parse(readFileSync(path('plan.json'),'utf8'));assert.equal(plan.mode,'plan');
  assert.equal((await f.read(APPROVED)).state,'active');assert.equal((await f.audits()).length,0);
  const listed={releases:RELEASES};
  const result=await run(parseArgs(['--env=prod','--operation='+APPROVED,'--review='+path('review.json'),'--report='+path('apply.json'),'--apply'],listed),{query,now:()=>PROD_NOW,...listed});
  assert.equal(result.mode,'applied');assert.equal(sent.filter(sql=>sql.startsWith('INSERT')).length,1);
  const receipt=await run(parseArgs(['--env=prod','--operation='+APPROVED,'--receipt='+result.id,'--report='+path('receipt.json')]),{query});
  assert.equal(receipt.found,true);
  assert.equal((await f.read(APPROVED)).state,'finished');assert.deepEqual(await others(),before);
  assert.deepEqual(await f.db.prepare('SELECT * FROM users ORDER BY id').all(),users);
  assert.equal(await f.db.prepare('SELECT COUNT(*) n FROM account_maintenance_cursors').first('n'),0);
  const audits=await f.audits();assert.equal(audits.length,1);
  assert.deepEqual({operation:audits[0].operation_id,auth:audits[0].auth_id,kind:audits[0].kind,purpose:audits[0].purpose,
    disposition:audits[0].disposition,before:audits[0].state_before,operator:audits[0].operator_ref,hash:audits[0].evidence_sha256},
    {operation:APPROVED,auth:'owner',kind:'maintenance',purpose:'retention',disposition:'retry_storage',before:'active',operator:APPROVAL,
      hash:JSON.parse(readFileSync(path('apply.json'),'utf8')).evidenceHash});
  // The account's signed in calls are admitted again, and a replay cannot apply twice.
  const ordinary=await admitAccountOperation(f.env,'owner');await settleAccountOperation(f.env,ordinary,'finished');
  await assert.rejects(run(parseArgs(['--env=prod','--operation='+APPROVED,'--review='+path('review.json'),'--report='+path('replay.json'),'--apply'],listed),{query,now:()=>PROD_NOW,...listed}),/snapshot_changed/);
  assert.equal((await f.audits()).length,1);
});
test('nonproduction application is unchanged: any releasable operation and any operator reference',async t=>{
  for(const [environment,id,operatorRef] of [['qa','other-retention','fixture-operator'],['dev',APPROVED,'fixture-operator'],['qa',APPROVED,APPROVAL]]) {
    const f=setup(t),dir=privateDir(t);
    f.db.exec(`INSERT INTO account_operation_claims(id,auth_id,kind,purpose,state,created_at,updated_at)
      VALUES('${id}','owner','maintenance','retention','active','2026-11-01 02:13:31','2026-11-01 02:13:31')`);
    const row=await f.read(id),review=inspectReport(environment,row,PROD_NOW);
    review.disposition='retry_storage';review.evidence=evidence(id,{operatorRef});writeFileSync(join(dir,'review.json'),JSON.stringify(review));
    const args=parseArgs(['--env='+environment,'--operation='+id,'--review='+join(dir,'review.json'),'--report='+join(dir,'apply.json'),'--apply']);
    const result=await run(args,{now:()=>PROD_NOW,query:async(env,sql)=>{assert.equal(env,environment);return (await f.db.prepare(sql).all()).results;}});
    assert.equal(result.mode,'applied');assert.equal((await f.read(id)).state,'finished');assert.equal((await f.audits())[0].operator_ref,operatorRef);
  }
  for(const target of ['--job=job','--voice-call=attempt','--voice-legacy=session','--operation=other'])
    for(const environment of ['dev','qa'])
      assert.equal(parseArgs(['--env='+environment,target,'--review=/tmp/review.json','--report=/tmp/report.json','--apply']).apply,true);
});
test('run() reads each argument once and accepts only plain strings, so the checked target is the sent target',async t=>{
  // An argument object that answers differently on each read: another claim
  // for target selection, the approved ID for the allowlist.
  const other=approvedRow({id:'3f1d2c4b-2222-4222-8222-222222222222'}),dir=privateDir(t),reviewPath=join(dir,'review.json'),sent=[];
  writeFileSync(reviewPath,JSON.stringify(productionReview(other)));
  let reads=0;
  const swapping={env:'prod',apply:true,review:reviewPath,report:join(dir,'swap.json'),get operation(){reads+=1;return reads===1?other.id:APPROVED;}};
  await assert.rejects(run(swapping,{now:()=>PROD_NOW,query:async(env,sql)=>{sent.push(sql);return [other];}}),isHeld);
  assert.equal(reads,1,'read once');
  assert.deepEqual(sent,[inspectionSql(other.id)]);
  assert.equal(readFileSync(join(dir,'swap.json'),'utf8'),'');
  // Values that are not plain strings are refused before any query or file.
  const row=approvedRow();
  for(const [name,patch] of [['env object',{env:new String('prod'),operation:APPROVED}],['array id',{env:'prod',operation:[APPROVED]}],
    ['object id',{env:'prod',operation:{toString:()=>APPROVED}}],['numeric receipt',{env:'qa',operation:APPROVED,receipt:7}]]) {
    const report=join(dir,name.replace(' ','-')+'.json'),queries=[];
    await assert.rejects(run({apply:true,review:reviewPath,report,...patch},{now:()=>PROD_NOW,query:async(env,sql)=>{queries.push(sql);return [row];}}),/^Error: reconciliation_argument_invalid$/,name);
    assert.equal(queries.length,0,name);
    assert.throws(()=>statSync(report),/ENOENT/,name);
  }
});
