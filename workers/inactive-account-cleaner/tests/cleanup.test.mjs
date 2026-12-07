import {inspectionSql,inspectReport,planReconciliation} from '../../../app/scripts/lib/account-operation-reconcile-core.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync,webcrypto } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { sqliteD1 } from '../../../app/functions/_lib/__tests__/sqlite-d1-helper.mjs';
import { admitAccountOperation,beginDeletionAdmission,assertDeletionQuiescent } from '../../../app/functions/_lib/account-deletion-admission.js';
import { prepareDeletionRecovery,advanceDeletionRecovery } from '../../../app/functions/_lib/account-deletion-recovery.js';
import { tombstoneEmailHash } from '../../../app/functions/_lib/tombstone-email.js';
import { runInactiveAccountCleanup as runSource,default as sourceWorker } from '../src/index.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const compiled=process.env.JOBHACKAI_INACTIVE_BUNDLE;
const implementation=compiled?await import(pathToFileURL(compiled).href):null;
const run=compiled?implementation.runInactiveAccountCleanup:runSource;
if(typeof run!=='function')throw Error('Compiled inactivity entry point is missing');
const worker=implementation?.default || sourceWorker;
const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
const credentials=JSON.stringify({project_id:'fixture-project',client_email:'fixture@fixture-project.iam.gserviceaccount.com',private_key:key});

function setup(t) {
  const db=sqliteD1();t.after(()=>db.close());
  const sql=name=>readFileSync(new URL('../../../app/db/'+name,import.meta.url),'utf8');
  db.exec(sql('schema.sql'));
  for(const name of ['002_add_feature_daily_usage','006_linkedin_runs','008_add_cookie_consents','009_role_templates',
    '024_collected_payments','025_checkout_attribution','026_payment_campaign_links','027_analytics_delivery','028_account_deletion_recovery']) db.exec(sql('migrations/'+name+'.sql'));
  const cover=readFileSync(new URL('../../../app/functions/api/cover-letter/generate.js',import.meta.url),'utf8');
  db.exec(cover.match(/`(CREATE TABLE IF NOT EXISTS cover_letter_history[\s\S]+?)`/)[1]);
  db.exec("INSERT INTO users(id,auth_id,email,last_login_at) VALUES(1,'owner','owner@example.test','2020-01-01 00:00:00')");
  const deleted=new Set(),calls=[],kvDeletes=[];
  const state={outcome:'accepted',paid:false,refresh:null,onSend:null,billingFails:false};
  const env={JOBHACKAI_DB:db,JOBHACKAI_KV:{get:async()=>null,delete:async key=>{kvDeletes.push(key);}},
    ENVIRONMENT:'qa',INACTIVITY_MODE:'execute',INACTIVITY_TEST_UID:'owner',DELETION_NOTICE_SENDING:'enabled',FRONTEND_URL:'https://qa.jobhackai.io',
    FIREBASE_PROJECT_ID:'fixture-project',FIREBASE_SERVICE_ACCOUNT_JSON:credentials,
    STRIPE_SECRET_KEY:'sk_test_fixture_only',RESEND_API_KEY:'fixture_only'};
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    url=String(url);const method=options.method||'GET';calls.push({url,method,body:options.body,headers:options.headers});
    if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture-token'});
    if(url.includes('identitytoolkit.googleapis.com')) {
      const body=JSON.parse(options.body),uid=Array.isArray(body.localId)?body.localId[0]:body.localId;
      if(url.endsWith('accounts:lookup'))return Response.json(deleted.has(uid)?{}:{users:[{localId:uid,lastLoginAt:'1577836800000',...(state.refresh?{lastRefreshAt:state.refresh}:{})}]});
      assert.ok(url.endsWith('accounts:delete'));
      assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE auth_id=? AND state<>'finished'").bind(uid).first('n'),0);
      assert.equal(await db.prepare('SELECT phase FROM account_deletion_jobs WHERE auth_id=?').bind(uid).first('phase'),'billing_verified');
      deleted.add(uid);return Response.json({});
    }
    if(url.startsWith('https://api.stripe.com/')) {
      assert.equal(method,'GET','inactivity must never mutate billing');
      if(state.billingFails)return Response.json({error:'fixture'},{status:503});
      const path=new URL(url).pathname;
      if(path==='/v1/customers' && state.paid)return Response.json({data:[{id:'cus_owner',metadata:{firebaseUid:'owner'}}],has_more:false});
      if(path==='/v1/subscriptions' && state.paid)return Response.json({data:[{id:'sub_owner',customer:'cus_owner',status:'active',metadata:{firebaseUid:'owner',environment:env.ENVIRONMENT==='production'?'prod':'qa'}}],has_more:false});
      return Response.json({data:[],has_more:false});
    }
    if(url==='https://api.resend.com/emails') {
      await state.onSend?.();
      if(state.outcome==='timeout')throw Error('fixture private timeout');
      if(state.outcome==='malformed')return Response.json({});
      if(typeof state.outcome==='number')return Response.json({error:'fixture private diagnostic'},{status:state.outcome});
      return Response.json({id:'mail_fixture'});
    }
    throw Error('Unexpected provider request: '+url);
  });
  return {db,env,state,calls,deleted,kvDeletes,
    run:options=>run(env,options),
    tick:async()=>{const waits=[];await worker.scheduled({},env,{waitUntil:promise=>waits.push(promise)});await Promise.all(waits);},
    notice:()=>db.prepare('SELECT * FROM account_deletion_notifications').first(),
    count:table=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'),
    sent:()=>calls.filter(call=>call.url==='https://api.resend.com/emails'),
    warning:()=>db.prepare("SELECT * FROM account_inactivity_warnings WHERE auth_id='owner'").first()};
}
function acceptedWarning(f) {
  f.db.exec(`UPDATE users SET deletion_warning_sent_at=datetime('now','-40 days');
    INSERT INTO account_inactivity_warnings(id,auth_id,email,state,provider_id,sent_at)
    SELECT 'notice',auth_id,email,'sent','old_receipt',deletion_warning_sent_at FROM users;`);
}

test('audit inactivity work is bounded and makes no inactivity writes, and database candidates are not claimed as provider-verified eligibility',async t=>{
  const f=setup(t);delete f.env.INACTIVITY_MODE;delete f.env.INACTIVITY_TEST_UID;
  for(let id=2;id<=7;id++)f.db.exec(`INSERT INTO users(id,auth_id,email,last_login_at) VALUES(${id},'owner${id}','owner${id}@example.test','2020-01-01 00:00:00')`);
  const first=await f.run();assert.equal(first.mode,'audit');assert.equal(first.database_candidates,5);assert.equal(first.next_user_id,5);
  assert.equal(first.eligibility,'provider_checks_not_run');
  const second=await f.run({afterUserId:first.next_user_id});assert.equal(second.database_candidates,2);assert.equal(second.next_user_id,0);
  for(const table of ['account_maintenance_cursors','account_operation_claims','account_inactivity_warnings'])assert.equal(await f.count(table),0);
  assert.equal(f.calls.length,0);assert.equal(f.kvDeletes.length,0);
});
test('scheduled handler saves an accepted warning exactly once while holding exclusive maintenance',async t=>{
  const f=setup(t);let checked=false;
  f.state.onSend=async()=>{
    checked=true;const warning=await f.warning();assert.equal(warning.state,'sending');assert.ok(warning.operation_id);
    assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);
    await assert.rejects(admitAccountOperation(f.env,'owner'),/operation_busy/);
  };
  const waits=[];await worker.scheduled({},f.env,{waitUntil:promise=>waits.push(promise)});await Promise.all(waits);
  assert.equal(checked,true);const warning=await f.warning();assert.equal(warning.state,'sent');assert.equal(warning.provider_id,'mail_fixture');
  assert.equal(warning.sent_at,await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'));
  assert.equal(await f.db.prepare('SELECT state FROM account_operation_claims').first('state'),'finished');
  const message=JSON.parse(f.sent()[0].body);assert.match(message.html,/https:\/\/qa\.jobhackai\.io\/login/);
  assert.match(message.html,/no sooner than 30 days/);assert.match(f.sent()[0].headers['Idempotency-Key'],/^inactivity-warning\//);
  await f.run();assert.equal(f.sent().length,1);assert.equal(f.deleted.size,0);
});
test('an eligible warned account creates durable intent and uses the real deletion processor',async t=>{
  const f=setup(t);acceptedWarning(f);const result=await f.run();
  assert.equal(result.completed,1);assert.equal(f.deleted.has('owner'),true);assert.equal(await f.count('users'),0);
  assert.equal(await f.db.prepare('SELECT phase FROM account_deletion_jobs').first('phase'),'complete');
  assert.equal(await f.db.prepare('SELECT origin FROM account_deletion_admissions').first('origin'),'inactivity');
  assert.equal(await f.count('account_deletion_notifications'),1);assert.equal(await f.count('account_inactivity_warnings'),0);
  assert.equal(f.sent().length,0);assert.ok(f.kvDeletes.length>0);
});
test('scheduled completion notification sends once after erasure and clears its address',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();
  assert.equal(f.sent().length,0);
  const waits=[];await worker.scheduled({},f.env,{waitUntil:promise=>waits.push(promise)});await Promise.all(waits);
  const notice=await f.db.prepare('SELECT * FROM account_deletion_notifications').first();
  assert.equal(notice.state,'sent');assert.equal(notice.email,null);assert.equal(notice.provider_id,'mail_fixture');
  assert.equal(await f.count('users'),0);assert.equal(await f.count('account_operation_claims'),0);
  assert.equal(f.sent().length,1);assert.match(f.sent()[0].headers['Idempotency-Key'],/^account-deletion\//);
  assert.match(JSON.parse(f.sent()[0].body).subject,/deletion is complete/);
  await f.run();assert.equal(f.sent().length,1);
});
test('scheduled completion uncertainty requires review without reopening or repeating erasure',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();const deletions=f.kvDeletes.length;
  f.state.outcome='timeout';const waits=[];await worker.scheduled({},f.env,{waitUntil:promise=>waits.push(promise)});
  await assert.rejects(Promise.all(waits),/inactivity_batch_requires_review/);
  assert.equal(await f.db.prepare('SELECT phase FROM account_deletion_jobs').first('phase'),'complete');
  assert.equal(await f.db.prepare('SELECT state FROM account_deletion_notifications').first('state'),'needs_review');
  assert.equal(await f.count('users'),0);assert.equal(f.kvDeletes.length,deletions);
  await f.run();assert.equal(f.sent().length,1);assert.equal(f.kvDeletes.length,deletions);
});
test('scheduled completion held in audit mode counts the notice, sends nothing, redacts it on expiry and passes',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();
  delete f.env.INACTIVITY_MODE;delete f.env.DELETION_NOTICE_SENDING;
  await f.tick();const held=await f.run();
  assert.equal(held.mode,'audit');assert.equal(held.notifications.sending,'held');assert.equal(held.notifications.eligible,1);
  assert.equal(held.failed,0);assert.equal(held.uncertain,0);assert.equal(held.retention_failed,0);
  assert.equal((await f.notice()).state,'pending');assert.equal((await f.notice()).email,'owner@example.test');
  f.db.exec("UPDATE account_deletion_notifications SET expires_at=datetime('now','-1 second')");await f.tick();
  const notice=await f.notice();assert.equal(notice.email,null);assert.equal(notice.state,'expired');assert.equal(notice.attempts,0);
  assert.equal(f.sent().length,0);assert.equal(await f.db.prepare('SELECT phase FROM account_deletion_jobs').first('phase'),'complete');
});
test('scheduled completion enabled in audit mode sends once and clears its address',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();
  delete f.env.INACTIVITY_MODE;delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;delete f.env.STRIPE_SECRET_KEY;
  await f.tick();const notice=await f.notice();
  assert.equal(notice.state,'sent');assert.equal(notice.email,null);assert.equal(notice.provider_id,'mail_fixture');
  assert.equal(f.sent().length,1);assert.equal(f.sent()[0].headers['Idempotency-Key'],'account-deletion/'+notice.job_id);
  assert.match(JSON.parse(f.sent()[0].body).subject,/^\[QA\] .*deletion is complete/);
  const again=await f.run();assert.equal(again.failed,0);assert.equal(again.notifications.eligible,0);assert.equal(f.sent().length,1);
});
test('scheduled completion uncertainty in audit mode fails the tick without a resend',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();const deletions=f.kvDeletes.length;
  delete f.env.INACTIVITY_MODE;f.state.outcome='timeout';
  await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  assert.equal((await f.notice()).state,'needs_review');assert.equal(f.sent().length,1);
  const again=await f.run();assert.equal(again.uncertain,0);assert.equal(again.failed,0);
  assert.equal(f.sent().length,1);assert.equal(f.kvDeletes.length,deletions);
});
test('scheduled completion delivery failures count in audit mode only when sending is not held',async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();delete f.env.INACTIVITY_MODE;delete f.env.RESEND_API_KEY;
  const enabled=await f.run();assert.equal(enabled.notifications.failed,1);assert.equal(enabled.failed,1);
  await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  delete f.env.DELETION_NOTICE_SENDING;const held=await f.run();
  assert.equal(held.notifications.failed,0);assert.equal(held.failed,0);assert.equal(held.uncertain,0);await f.tick();
  f.env.DELETION_NOTICE_SENDING='true';const invalid=await f.run();
  assert.equal(invalid.notifications.sending,'invalid');assert.equal(invalid.failed,1);await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  assert.equal((await f.notice()).state,'pending');assert.equal((await f.notice()).attempts,0);assert.equal(f.sent().length,0);
});
for(const environment of ['dev','qa'])test(`scheduled completion enabled in ${environment} audit mode without INACTIVITY_TEST_UID sends nothing and fails the tick`,async t=>{
  const f=setup(t);acceptedWarning(f);await f.run();
  f.env.ENVIRONMENT=environment;f.env.FRONTEND_URL=`https://${environment}.jobhackai.io`;
  delete f.env.INACTIVITY_MODE;delete f.env.INACTIVITY_TEST_UID;delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;delete f.env.STRIPE_SECRET_KEY;
  const result=await f.run();assert.equal(result.mode,'audit');assert.equal(result.notifications.sending,'invalid');
  assert.equal(result.notifications.eligible,1);assert.equal(result.failed,1);assert.equal(result.uncertain,0);
  await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  const notice=await f.notice();assert.equal(notice.state,'pending');assert.equal(notice.attempts,0);assert.equal(notice.execution_token,null);
  assert.equal(f.sent().length,0);
});
test('scheduled completion held in execute mode completes erasure and never sends or fails',async t=>{
  const f=setup(t);delete f.env.DELETION_NOTICE_SENDING;acceptedWarning(f);
  assert.equal((await f.run()).completed,1);assert.equal(f.deleted.has('owner'),true);
  await f.tick();const again=await f.run();
  assert.equal(again.notifications.sending,'held');assert.equal(again.notifications.eligible,1);assert.equal(again.failed,0);assert.equal(again.uncertain,0);
  assert.equal((await f.notice()).state,'pending');assert.equal(f.sent().length,0);
});
test('scheduled completion held never holds the execute cursor while enabled delivery failures still do',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';
  delete f.env.INACTIVITY_TEST_UID;delete f.env.RESEND_API_KEY;f.state.refresh=new Date().toISOString();
  f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-gone','gone','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-gone','gone','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-gone','gone@example.test');`);
  const enabled=await f.run();assert.equal(enabled.skipped,1);assert.equal(enabled.failed,1);assert.equal(enabled.cursor_advanced,undefined);
  assert.equal(await f.count('account_maintenance_cursors'),0);
  delete f.env.DELETION_NOTICE_SENDING;const held=await f.run();
  assert.equal(held.skipped,1);assert.equal(held.failed,0);assert.equal(held.cursor_advanced,true);
  assert.equal(f.sent().length,0);assert.equal((await f.notice()).state,'pending');
});
test('scheduled retention backlog fails the tick in every mode and holds only the execute cursor',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';
  delete f.env.INACTIVITY_TEST_UID;delete f.env.INACTIVITY_MODE;delete f.env.DELETION_NOTICE_SENDING;f.state.refresh=new Date().toISOString();
  const rows=[];for(let i=0;i<302;i++)rows.push(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job${i}','gone${i}','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job${i}','gone${i}','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('job${i}','gone${i}@example.test','2000-01-01');`);
  f.db.exec(rows.join('\n'));
  const audit=await f.run();assert.equal(audit.notifications.addresses_redacted,100);assert.equal(audit.notifications.expired_addresses_remaining,202);
  assert.equal(audit.retention_failed,1);assert.equal(audit.failed,0);assert.equal(audit.uncertain,0);
  await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  f.env.INACTIVITY_MODE='execute';const backlog=await f.run();
  assert.equal(backlog.notifications.expired_addresses_remaining,2);assert.equal(backlog.retention_failed,1);assert.equal(backlog.failed,1);
  assert.equal(backlog.cursor_advanced,undefined);assert.equal(await f.count('account_maintenance_cursors'),0);
  const cleared=await f.run();assert.equal(cleared.notifications.addresses_redacted,2);assert.equal(cleared.retention_failed,0);
  assert.equal(cleared.failed,0);assert.equal(cleared.cursor_advanced,true);
  assert.equal(await f.db.prepare('SELECT COUNT(*) AS n FROM account_deletion_notifications WHERE email IS NOT NULL').first('n'),0);assert.equal(f.sent().length,0);
});
test('scheduled retention covers every account while QA sending reaches only INACTIVITY_TEST_UID',async t=>{
  const f=setup(t);acceptedWarning(f);assert.equal((await f.run()).completed,1);assert.equal(f.sent().length,0);
  const rows=[];for(let i=0;i<101;i++)rows.push(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job${i}','gone${i}','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job${i}','gone${i}','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('job${i}','gone${i}@example.test','2000-01-01');`);
  f.db.exec(rows.join('\n')+`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-other','other','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-other','other','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-other','other@example.test');`);
  const other=()=>f.db.prepare("SELECT * FROM account_deletion_notifications WHERE job_id='job-other'").first();
  const before=await other();delete f.env.INACTIVITY_MODE;
  const first=await f.run();assert.equal(first.mode,'audit');assert.equal(first.notifications.sending,'enabled');
  assert.equal(first.notifications.addresses_redacted,100);assert.equal(first.notifications.expired_addresses_remaining,1);
  assert.equal(first.retention_failed,1);assert.equal(first.failed,0);assert.equal(first.uncertain,0);
  assert.equal(first.notifications.eligible,1);assert.equal(first.notifications.accepted,1);
  assert.equal(f.sent().length,1);assert.deepEqual(JSON.parse(f.sent()[0].body).to,['owner@example.test']);
  await f.tick();
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_deletion_notifications WHERE email IS NOT NULL AND job_id<>'job-other'").first('n'),0);
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_deletion_notifications WHERE state='expired'").first('n'),101);
  assert.deepEqual(await other(),before);assert.equal(f.sent().length,1);
});
const tombstoneEmail=(f,uid)=>f.db.prepare('SELECT email FROM deleted_auth_ids WHERE auth_id=?').bind(uid).first('email');
function cleanerLogs(t) {
  const lines=[];t.mock.method(console,'log',(...args)=>{if(String(args[0]).startsWith('[inactive-cleaner]'))lines.push(JSON.stringify(args));});
  return lines;
}
test('scheduled retention converts raw tombstone emails in every mode and logs counts only',async t=>{
  const f=setup(t),logs=cleanerLogs(t),kept=await tombstoneEmailHash('kept@example.test');
  delete f.env.INACTIVITY_MODE;delete f.env.INACTIVITY_TEST_UID;f.state.refresh=new Date().toISOString();
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES('gone1',' Gone1@Example.TEST '),('gone2','${kept}')`);
  const audit=await f.run();assert.equal(audit.mode,'audit');
  assert.deepEqual(audit.tombstones,{converted:1,skipped:0,failed:0,remaining:0});assert.equal(audit.retention_failed,0);
  assert.equal(await tombstoneEmail(f,'gone1'),await tombstoneEmailHash('gone1@example.test'));assert.equal(await tombstoneEmail(f,'gone2'),kept);
  f.db.exec("INSERT INTO deleted_auth_ids(auth_id,email) VALUES('gone3','gone3@example.test')");
  f.env.INACTIVITY_MODE='execute';f.env.INACTIVITY_TEST_UID='owner';
  const scoped=await f.run();assert.deepEqual(scoped.tombstones,{converted:1,skipped:0,failed:0,remaining:0});
  assert.equal(await tombstoneEmail(f,'gone3'),await tombstoneEmailHash('gone3@example.test'));
  f.db.exec("INSERT INTO deleted_auth_ids(auth_id,email) VALUES('gone4','gone4@example.test')");
  f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';delete f.env.INACTIVITY_TEST_UID;
  await f.tick();assert.equal(await tombstoneEmail(f,'gone4'),await tombstoneEmailHash('gone4@example.test'));
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM deleted_auth_ids WHERE email LIKE '%@%'").first('n'),0);
  assert.ok(logs.length>=3);for(const line of logs)assert.doesNotMatch(line,/@|example\.test|sha256:|gone|owner/i);
});
test('scheduled retention tombstone conversion ignores INACTIVITY_TEST_UID and counts every unconverted row',async t=>{
  const f=setup(t),logs=cleanerLogs(t);delete f.env.INACTIVITY_MODE;
  const rows=[];for(let i=0;i<45;i++)rows.push(`('gone${i}','gone${i}@example.test')`);
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES${rows.join(',')}`);
  const first=await f.run();assert.equal(first.mode,'audit');
  assert.deepEqual(first.tombstones,{converted:20,skipped:0,failed:0,remaining:25});assert.equal(first.retention_failed,0);
  const second=await f.run();assert.deepEqual(second.tombstones,{converted:20,skipped:0,failed:0,remaining:5});
  const third=await f.run();assert.deepEqual(third.tombstones,{converted:5,skipped:0,failed:0,remaining:0});
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM deleted_auth_ids WHERE email LIKE '%@%'").first('n'),0);
  assert.equal(await f.count('users'),1);assert.equal(f.calls.length,0);
  for(const line of logs)assert.doesNotMatch(line,/@|example\.test|sha256:|gone|owner/i);
});
test('scheduled retention tombstone conversion failure never stops notice handling or deletion work',async t=>{
  const f=setup(t),logs=cleanerLogs(t);acceptedWarning(f);
  f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';delete f.env.INACTIVITY_TEST_UID;
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES('a-stuck','stuck@example.test');
    CREATE TRIGGER deny_stuck BEFORE UPDATE ON deleted_auth_ids WHEN OLD.auth_id='a-stuck' BEGIN SELECT RAISE(ABORT,'fixture conversion failure'); END;`);
  const first=await f.run();
  assert.deepEqual(first.tombstones,{converted:0,skipped:0,failed:1,remaining:1});assert.equal(first.retention_failed,1);
  assert.equal(first.completed,1);assert.equal(first.failed,0);assert.equal(first.cursor_advanced,true);assert.equal(f.deleted.has('owner'),true);
  assert.equal(await tombstoneEmail(f,'owner'),await tombstoneEmailHash('owner@example.test'));
  await assert.rejects(f.tick(),/inactivity_batch_requires_review/);
  const notice=await f.notice();assert.equal(notice.state,'sent');assert.equal(notice.email,null);assert.equal(f.sent().length,1);
  const db=f.db;f.env.JOBHACKAI_DB={prepare(sql){if(sql.includes('FROM deleted_auth_ids WHERE email IS NOT NULL'))throw Error('fixture conversion outage');return db.prepare(sql);},
    batch:statements=>db.batch(statements),exec:script=>db.exec(script)};
  const outage=await f.run();assert.deepEqual(outage.tombstones,{converted:0,skipped:0,failed:1,remaining:null});
  assert.equal(outage.retention_failed,1);assert.equal(outage.failed,0);assert.equal(outage.notifications.sending,'enabled');assert.equal(outage.cursor_advanced,true);
  assert.equal(await tombstoneEmail(f,'a-stuck'),'stuck@example.test');
  for(const line of logs)assert.doesNotMatch(line,/@|example\.test|sha256:|stuck|owner|fixture conversion/i);
});
test('a missing address cannot be silently marked warned or deleted',async t=>{
  const f=setup(t);f.db.exec('UPDATE users SET email=NULL');await f.run();
  assert.equal(f.sent().length,0);assert.equal(await f.count('account_inactivity_warnings'),0);
  assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);assert.equal(f.deleted.size,0);
});
test('recent provider activity and actual paid subscriptions suppress notices without repairing D1 plans',async t=>{
  const f=setup(t);f.state.refresh=new Date().toISOString();await f.run();assert.equal(f.sent().length,0);
  f.state.refresh=null;f.state.paid=true;assert.equal((await f.run()).billing_unverified,1);
  assert.equal(f.sent().length,0);assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'free');assert.equal(f.deleted.size,0);
});
for(const outcome of ['timeout','malformed',408,409,429,503])test(`uncertain warning outcome ${outcome} is retained and never automatically resent`,async t=>{
  const f=setup(t);f.state.outcome=outcome;const result=await f.run();assert.equal(result.uncertain,1);
  assert.equal((await f.warning()).state,'needs_review');assert.equal(await f.db.prepare('SELECT state FROM account_operation_claims').first('state'),'uncertain');
  f.db.exec("UPDATE account_inactivity_warnings SET created_at='2000-01-01';UPDATE account_operation_claims SET updated_at='2000-01-01'");
  await f.run();assert.equal(f.sent().length,1);assert.equal(f.deleted.size,0);
  assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);
});
test('definitive rejection allows at most three attempts with the same key and payload',async t=>{
  const f=setup(t);f.state.outcome=422;for(let i=0;i<4;i++)await f.run();
  assert.equal(f.sent().length,3);assert.equal(new Set(f.sent().map(call=>call.headers['Idempotency-Key'])).size,1);
  assert.equal(new Set(f.sent().map(call=>call.body)).size,1);assert.equal((await f.warning()).state,'needs_review');
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE state<>'finished'").first('n'),0);
  assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);
});
test('accepted email with failed receipt persistence retains uncertainty without starting the notice clock',async t=>{
  const f=setup(t),batch=f.db.batch.bind(f.db);
  f.db.batch=async statements=>{if(statements[0].sql.includes('UPDATE account_inactivity_warnings'))throw Error('fixture storage failure');return batch(statements);};
  assert.equal((await f.run()).failed,1);assert.equal((await f.warning()).state,'sending');
  assert.equal(await f.db.prepare('SELECT state FROM account_operation_claims').first('state'),'uncertain');
  assert.equal(await f.db.prepare('SELECT deletion_warning_sent_at FROM users').first('deletion_warning_sent_at'),null);
  await f.run();assert.equal(f.sent().length,1);
});
test('a deletion requested during an earlier email waits for its receipt and then resumes safely',async t=>{
  const f=setup(t);f.state.onSend=async()=>{
    await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
    await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  };
  await f.run();assert.equal(f.sent().length,1);assert.equal(f.deleted.size,0);
  assert.equal((await f.run()).completed,1);assert.equal(f.deleted.has('owner'),true);assert.equal(f.sent().length,1);
});
test('saved storage-only recovery does not require provider credentials or repeat identity removal',async t=>{
  const f=setup(t);await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
  const job=await prepareDeletionRecovery(f.env,{uid:'owner'});await advanceDeletionRecovery(f.env,job.id,'billing_verified');await advanceDeletionRecovery(f.env,job.id,'identity_removed');
  delete f.env.STRIPE_SECRET_KEY;delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;delete f.env.RESEND_API_KEY;
  assert.equal((await f.run()).completed,1);assert.equal(f.calls.length,0);assert.equal(await f.count('users'),0);
});
test('active or uncertain operations and crashed execution tokens are never taken over',async t=>{
  const f=setup(t);await admitAccountOperation(f.env,'owner');await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
  await f.run();assert.equal(f.calls.length,0);
  f.db.exec("UPDATE account_operation_claims SET state='finished'");const job=await prepareDeletionRecovery(f.env,{uid:'owner'});
  f.db.exec("UPDATE account_deletion_jobs SET execution_token='crashed',execution_started_at='2000-01-01'");
  await f.run();assert.equal(f.calls.length,0);assert.equal((await f.db.prepare('SELECT phase FROM account_deletion_jobs WHERE id=?').bind(job.id).first()).phase,'prepared');
});
test('nonproduction execution requires a single UID and never touches another account',async t=>{
  const f=setup(t);delete f.env.INACTIVITY_TEST_UID;await assert.rejects(f.run(),/configuration_invalid/);assert.equal(f.calls.length,0);
  f.env.INACTIVITY_TEST_UID='owner';f.db.exec("INSERT INTO users(auth_id,email,last_login_at) VALUES('other','other@example.test','2020-01-01')");
  await beginDeletionAdmission(f.env,{uid:'other',origin:'user_request'});await f.run();
  assert.equal(f.sent().length,1);assert.equal(f.deleted.has('other'),false);assert.equal(await f.count('users'),2);
});
test('unscoped batches advance and wrap a revisioned cursor without resending accepted notices',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';delete f.env.INACTIVITY_TEST_UID;
  for(let id=2;id<=7;id++)f.db.exec(`INSERT INTO users(id,auth_id,email,last_login_at) VALUES(${id},'owner${id}','owner${id}@example.test','2020-01-01 00:00:00')`);
  const first=await f.run();assert.equal(first.warnings_accepted,5);assert.equal(first.next_user_id,5);
  const second=await f.run();assert.equal(second.warnings_accepted,2);assert.equal(second.next_user_id,0);
  await f.run();assert.equal(f.sent().length,7);assert.equal(await f.db.prepare('SELECT revision FROM account_maintenance_cursors').first('revision'),3);
});
test('a stale overlapping batch cannot overwrite a newer cursor revision',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';f.env.STRIPE_SECRET_KEY='sk_live_fixture_only';delete f.env.INACTIVITY_TEST_UID;
  f.db.exec("INSERT INTO account_maintenance_cursors(name,last_user_id,revision) VALUES('inactivity',0,1)");
  f.state.onSend=async()=>f.db.exec("UPDATE account_maintenance_cursors SET last_user_id=100,revision=2");
  assert.equal((await f.run()).cursor_advanced,false);assert.equal(await f.db.prepare('SELECT last_user_id FROM account_maintenance_cursors').first('last_user_id'),100);
});
test('paused dev schedules and public HTTP requests cannot perform cleanup',async t=>{
  let waits=0;await worker.scheduled({}, {ENVIRONMENT:'dev',DEV_CUTOVER_PAUSED:'true',get JOBHACKAI_DB(){throw Error('must not read');}}, {waitUntil(){waits++;}});
  assert.equal(waits,0);assert.equal((await worker.fetch(new Request('https://example.test/'))).status,404);
});
test('a scheduled ambiguous send is reported as a failed run requiring review',async t=>{
  const f=setup(t);f.state.outcome='timeout';const waits=[];
  await worker.scheduled({},f.env,{waitUntil:promise=>waits.push(promise)});
  await assert.rejects(Promise.all(waits),/inactivity_batch_requires_review/);
  assert.equal((await f.warning()).state,'needs_review');assert.equal(f.sent().length,1);
});
test('overlapping schedules cannot send a second warning while the first provider call is outstanding',async t=>{
  const f=setup(t);let start,finish;const started=new Promise(resolve=>{start=resolve;}),released=new Promise(resolve=>{finish=resolve;});
  f.state.onSend=async()=>{start();await released;};
  const first=f.run();await started;await f.run();assert.equal(f.sent().length,1);
  finish();assert.equal((await first).warnings_accepted,1);assert.equal(f.sent().length,1);
});
test('activity after an old warning starts a new notice cycle instead of allowing immediate deletion',async t=>{
  const f=setup(t);acceptedWarning(f);
  f.db.exec("UPDATE users SET last_login_at='2021-01-01 00:00:00',deletion_warning_sent_at='2020-06-01 00:00:00';UPDATE account_inactivity_warnings SET sent_at='2020-06-01 00:00:00'");
  const result=await f.run();assert.equal(result.warnings_accepted,1);assert.equal(f.deleted.size,0);
  assert.notEqual((await f.warning()).id,'notice');assert.equal(await f.count('users'),1);
});
test('invalid configuration cannot silently widen a scoped run or select an unknown environment',async t=>{
  const f=setup(t);
  for(const environment of ['sandbox','__proto__','']) {
    f.env.ENVIRONMENT=environment;await assert.rejects(f.run(),/configuration_invalid/);
  }
  f.env.ENVIRONMENT='production';
  for(const scope of [0,false,{},' ']) {
    f.env.INACTIVITY_TEST_UID=scope;await assert.rejects(f.run(),/configuration_invalid/);
  }
  f.env.INACTIVITY_TEST_UID='owner';f.env.INACTIVITY_MODE='delete';await assert.rejects(f.run(),/configuration_invalid/);
  assert.equal(f.calls.length,0);assert.equal(await f.count('account_operation_claims'),0);
});

test('reconciled uncertain warning remains held for review while the account is released',async t=>{
  const f=setup(t);f.state.outcome='timeout';await f.run();
  const claim=await f.db.prepare("SELECT * FROM account_operation_claims WHERE state='uncertain'").first();
  const row=await f.db.prepare(inspectionSql(claim.id)).first(),now=Date.now(),report=inspectReport('qa',row,now);
  report.disposition='suppress_delivery';
  report.evidence={operatorRef:'fixture-operator',invocation:{status:'completed',executionToken:claim.id,observedAt:new Date(now).toISOString(),reference:'fixture/returned-invocation'},
    providers:{status:'settled_unknown',pendingRequests:false,observedAt:new Date(now).toISOString(),reference:'fixture/intercepted-provider'}};
  await f.db.prepare(planReconciliation(report,row,'qa',now).sql).run();

  const result=await f.run();assert.equal(result.skipped,1);assert.equal(f.sent().length,1);assert.equal(f.deleted.size,0);
  assert.equal((await f.warning()).state,'needs_review');
  await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});await assertDeletionQuiescent(f.env,'owner');
});
