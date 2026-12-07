import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { deliverDeletionNotifications } from '../account-deletion-notifications.js';
import { finishDeletionRecovery } from '../account-deletion-recovery.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;

function setup(t) {
  const db=sqliteD1();t.after(()=>db.close());
  db.exec(readFileSync(new URL('../../../db/migrations/028_account_deletion_recovery.sql',import.meta.url),'utf8'));
  db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-owner','owner','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-owner','owner','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-owner','owner@example.test');`);
  const env={JOBHACKAI_DB:db,ENVIRONMENT:'qa',INACTIVITY_MODE:'execute',INACTIVITY_TEST_UID:'owner',
    DELETION_NOTICE_SENDING:'enabled',FRONTEND_URL:'https://qa.jobhackai.io',RESEND_API_KEY:'fixture-only'};
  const state={outcome:'accepted',onSend:null},calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://api.resend.com/emails');assert.equal(init.method,'POST');
    calls.push({headers:init.headers,body:init.body});await state.onSend?.();
    if(state.outcome==='timeout')throw Error('private fixture timeout');
    if(state.outcome==='malformed')return Response.json({});
    if(typeof state.outcome==='number')return Response.json({error:'private fixture error'},{status:state.outcome});
    return Response.json({id:'mail_completed_fixture'});
  });
  return {db,env,state,calls,run:()=>deliverDeletionNotifications(env),
    row:()=>db.prepare("SELECT * FROM account_deletion_notifications WHERE job_id='job-owner'").first(),
    phase:()=>db.prepare("SELECT phase FROM account_deletion_jobs WHERE id='job-owner'").first('phase')};
}

test('completion notice requires completed erasure and clears its address only after provider acceptance',async t=>{
  const f=setup(t);f.state.onSend=async()=>{
    const row=await f.row();assert.equal(row.state,'sending');assert.ok(row.execution_token);assert.equal(row.attempts,1);
    assert.equal(await f.phase(),'complete');
  };
  const result=await f.run();assert.equal(result.accepted,1);const row=await f.row();
  assert.equal(row.state,'sent');assert.equal(row.email,null);assert.equal(row.provider_id,'mail_completed_fixture');assert.equal(row.execution_token,null);
  const body=JSON.parse(f.calls[0].body);assert.deepEqual(body.to,['owner@example.test']);assert.match(body.subject,/^\[QA\]/);
  assert.match(body.html,/Required billing and security records are retained/);assert.match(body.html,/job-owner/);
  assert.equal(f.calls[0].headers['Idempotency-Key'],'account-deletion/job-owner');
  await f.run();assert.equal(f.calls.length,1);assert.equal(await f.phase(),'complete');
});
test('an incomplete parent job or admission cannot dispatch a completion email',async t=>{
  const f=setup(t);f.db.exec("UPDATE account_deletion_jobs SET phase='identity_removed'");
  assert.equal((await f.run()).eligible,0);assert.equal(f.calls.length,0);
  f.db.exec("UPDATE account_deletion_jobs SET phase='complete';UPDATE account_deletion_admissions SET state='requested'");
  assert.equal((await f.run()).eligible,0);assert.equal(f.calls.length,0);assert.equal((await f.row()).state,'pending');
});
for(const mode of ['audit','execute'])test(`${mode} mode with sending held counts eligible notices but never claims, sends or fails`,async t=>{
  const f=setup(t);if(mode==='audit')delete f.env.INACTIVITY_MODE;delete f.env.RESEND_API_KEY;const before=await f.row();
  for(const value of [undefined,'','held']) {
    if(value===undefined)delete f.env.DELETION_NOTICE_SENDING;else f.env.DELETION_NOTICE_SENDING=value;
    const result=await f.run();assert.equal(result.mode,mode);assert.equal(result.sending,'held');assert.equal(result.eligible,1);
    for(const key of ['accepted','rejected','uncertain','failed','skipped'])assert.equal(result[key],0,key);
  }
  assert.deepEqual(await f.row(),before);assert.equal(f.calls.length,0);
});
test('audit mode redacts an expired address and purges an old receipt while sending is held',async t=>{
  const f=setup(t);delete f.env.INACTIVITY_MODE;delete f.env.DELETION_NOTICE_SENDING;delete f.env.RESEND_API_KEY;
  f.db.exec("UPDATE account_deletion_notifications SET expires_at=datetime('now','-1 second')");
  const redacted=await f.run();assert.equal(redacted.mode,'audit');assert.equal(redacted.addresses_redacted,1);
  assert.equal(redacted.expired_addresses_remaining,0);assert.equal(redacted.eligible,0);assert.equal(redacted.failed,0);
  const row=await f.row();assert.equal(row.email,null);assert.equal(row.state,'expired');assert.equal(row.next_attempt_at,null);
  assert.equal(row.attempts,0);assert.equal(row.execution_token,null);assert.equal(row.last_error_code,'notification_retention_expired');
  f.db.exec("UPDATE account_deletion_notifications SET created_at=datetime('now','-91 days')");
  const purged=await f.run();assert.equal(purged.receipts_purged,1);assert.equal(purged.failed,0);assert.equal(await f.row(),null);
  assert.equal(await f.phase(),'complete');assert.equal(await f.db.prepare('SELECT COUNT(*) AS n FROM account_deletion_admissions').first('n'),1);
  f.env.DELETION_NOTICE_SENDING='enabled';f.env.RESEND_API_KEY='fixture-only';await f.run();assert.equal(f.calls.length,0);
});
for(const mode of ['audit','execute'])test(`${mode} retention covers every notice while QA sending reaches only INACTIVITY_TEST_UID`,async t=>{
  const f=setup(t);if(mode==='audit')delete f.env.INACTIVITY_MODE;
  f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-gone','gone','complete','[]'),
      ('job-old','old','complete','[]'),('job-other','other','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-gone','gone','user_request','complete'),
      ('job-old','old','user_request','complete'),('job-other','other','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('job-gone','gone@example.test','2000-01-01');
    INSERT INTO account_deletion_notifications(job_id,email,state,created_at) VALUES('job-old',NULL,'sent',datetime('now','-91 days'));
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-other','other@example.test');`);
  const notice=id=>f.db.prepare('SELECT * FROM account_deletion_notifications WHERE job_id=?').bind(id).first();
  const other=await notice('job-other');
  const result=await f.run();assert.equal(result.mode,mode);assert.equal(result.sending,'enabled');
  assert.equal(result.addresses_redacted,1);assert.equal(result.receipts_purged,1);assert.equal(result.expired_addresses_remaining,0);
  const gone=await notice('job-gone');assert.equal(gone.email,null);assert.equal(gone.state,'expired');assert.equal(gone.attempts,0);
  assert.equal(gone.last_error_code,'notification_retention_expired');assert.equal(await notice('job-old'),null);
  assert.equal(result.eligible,1);assert.equal(result.accepted,1);assert.equal(result.failed,0);assert.equal(result.skipped,0);
  assert.equal(f.calls.length,1);assert.deepEqual(JSON.parse(f.calls[0].body).to,['owner@example.test']);
  assert.equal((await f.row()).state,'sent');assert.deepEqual(await notice('job-other'),other);
  await f.run();assert.equal(f.calls.length,1);assert.deepEqual(await notice('job-other'),other);
});
test('the expired address count covers every notice whatever INACTIVITY_TEST_UID says',async t=>{
  const f=setup(t);delete f.env.INACTIVITY_MODE;delete f.env.DELETION_NOTICE_SENDING;
  const rows=[];for(let i=0;i<101;i++)rows.push(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job${i}','gone${i}','complete','[]');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('job${i}','gone${i}@example.test','2000-01-01');`);
  f.db.exec(rows.join('\n'));
  const first=await f.run();assert.equal(first.addresses_redacted,100);assert.equal(first.expired_addresses_remaining,1);
  const second=await f.run();assert.equal(second.addresses_redacted,1);assert.equal(second.expired_addresses_remaining,0);
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_deletion_notifications WHERE email IS NOT NULL AND job_id<>'job-owner'").first('n'),0);
  assert.equal((await f.row()).email,'owner@example.test');assert.equal(f.calls.length,0);
});
test('audit mode with sending enabled sends exactly as execute mode does',async t=>{
  const f=setup(t);f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-other','other','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-other','other','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-other','owner@example.test');`);
  delete f.env.INACTIVITY_MODE;const audit=await f.run();
  f.env.INACTIVITY_MODE='execute';f.env.INACTIVITY_TEST_UID='other';const execute=await f.run();
  assert.equal(audit.mode,'audit');assert.equal(execute.mode,'execute');assert.equal(audit.sending,'enabled');assert.equal(audit.accepted,1);
  assert.deepEqual({...audit,mode:null},{...execute,mode:null});assert.equal(f.calls.length,2);
  const [first,second]=f.calls;
  assert.equal(first.headers['Idempotency-Key'],'account-deletion/job-owner');assert.equal(second.headers['Idempotency-Key'],'account-deletion/job-other');
  assert.equal(first.headers.Authorization,'Bearer fixture-only');
  assert.deepEqual({...first.headers,'Idempotency-Key':null},{...second.headers,'Idempotency-Key':null});
  assert.equal(first.body.replaceAll('job-owner','job-other'),second.body);
  for(const id of ['job-owner','job-other']) {
    const row=await f.db.prepare('SELECT * FROM account_deletion_notifications WHERE job_id=?').bind(id).first();
    assert.equal(row.state,'sent');assert.equal(row.email,null);assert.equal(row.provider_id,'mail_completed_fixture');assert.equal(row.attempts,1);
  }
  delete f.env.INACTIVITY_MODE;await f.run();delete f.env.INACTIVITY_TEST_UID;await f.run();assert.equal(f.calls.length,2);
});
test('an invalid sending setting holds every notice, keeps retention running and reports one failure',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';delete f.env.INACTIVITY_TEST_UID;
  f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('other-job','other','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('other-job','other','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('other-job','other@example.test','2000-01-01');`);
  const before=await f.row();let redacted=0;
  for(const value of ['true','Enabled',' enabled','enabled ','1','yes','disabled',true,1])for(const mode of ['execute','audit']) {
    f.env.DELETION_NOTICE_SENDING=value;if(mode==='audit')delete f.env.INACTIVITY_MODE;else f.env.INACTIVITY_MODE=mode;
    const result=await f.run();redacted+=result.addresses_redacted;
    assert.equal(result.sending,'invalid',String(value));assert.equal(result.failed,1);assert.equal(result.eligible,1);
    for(const key of ['accepted','rejected','uncertain','skipped'])assert.equal(result[key],0,key);
  }
  assert.equal(redacted,1);assert.equal(await f.db.prepare("SELECT email FROM account_deletion_notifications WHERE job_id='other-job'").first('email'),null);
  assert.deepEqual(await f.row(),before);assert.equal(f.calls.length,0);
});
for(const environment of ['dev','qa'])test(`${environment} sending without INACTIVITY_TEST_UID holds every notice and reports one failure in any mode`,async t=>{
  const f=setup(t);f.env.ENVIRONMENT=environment;f.env.FRONTEND_URL=`https://${environment}.jobhackai.io`;
  delete f.env.INACTIVITY_MODE;delete f.env.INACTIVITY_TEST_UID;
  f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job-other','other','complete','[]'),('job-gone','gone','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job-other','other','user_request','complete'),('job-gone','gone','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job-other','other@example.test');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('job-gone','gone@example.test','2000-01-01');`);
  const notice=id=>f.db.prepare('SELECT * FROM account_deletion_notifications WHERE job_id=?').bind(id).first();
  const owner=await f.row(),other=await notice('job-other');
  const unscoped=await f.run();
  assert.equal(unscoped.mode,'audit');assert.equal(unscoped.sending,'invalid');assert.equal(unscoped.failed,1);assert.equal(unscoped.eligible,2);
  for(const key of ['accepted','rejected','uncertain','skipped'])assert.equal(unscoped[key],0,key);
  assert.equal(unscoped.addresses_redacted,1);assert.equal((await notice('job-gone')).email,null);
  assert.deepEqual(await f.row(),owner);assert.deepEqual(await notice('job-other'),other);assert.equal(f.calls.length,0);
  f.env.INACTIVITY_MODE='execute';await assert.rejects(f.run(),/inactivity_configuration_invalid/);assert.equal(f.calls.length,0);
  delete f.env.INACTIVITY_MODE;f.env.INACTIVITY_TEST_UID='owner';
  const scoped=await f.run();assert.equal(scoped.sending,'enabled');assert.equal(scoped.accepted,1);assert.equal(scoped.failed,0);
  assert.equal(f.calls.length,1);assert.deepEqual(JSON.parse(f.calls[0].body).to,['owner@example.test']);
  assert.deepEqual(await notice('job-other'),other);
});
test('production sending without INACTIVITY_TEST_UID is not limited to one account',async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';
  delete f.env.INACTIVITY_MODE;delete f.env.INACTIVITY_TEST_UID;
  const result=await f.run();assert.equal(result.sending,'enabled');assert.equal(result.accepted,1);assert.equal(result.failed,0);
  assert.equal(f.calls.length,1);assert.equal((await f.row()).state,'sent');
});
for(const outcome of ['timeout','malformed',408,409,429,503])test(`ambiguous completion outcome ${outcome} is never automatically resent`,async t=>{
  const f=setup(t);f.state.outcome=outcome;assert.equal((await f.run()).uncertain,1);
  assert.equal((await f.row()).state,'needs_review');assert.ok((await f.row()).execution_token);
  f.db.exec("UPDATE account_deletion_notifications SET execution_started_at='2000-01-01',next_attempt_at='2000-01-01'");
  await f.run();assert.equal(f.calls.length,1);assert.equal(await f.phase(),'complete');
});
test('definitive rejection backs off, caps attempts and preserves the exact payload and key',async t=>{
  const f=setup(t);f.state.outcome=422;assert.equal((await f.run()).rejected,1);
  assert.equal((await f.row()).state,'pending');assert.equal((await f.row()).execution_token,null);
  await f.run();assert.equal(f.calls.length,1);
  for(let attempt=2;attempt<=3;attempt++) {
    f.db.exec("UPDATE account_deletion_notifications SET next_attempt_at=datetime('now','-1 second')");
    const result=await f.run();assert.equal(result.rejected,1);assert.equal(result.failed,attempt===3?1:0);
  }
  assert.equal((await f.row()).state,'needs_review');assert.equal((await f.row()).attempts,3);
  await f.run();assert.equal(f.calls.length,3);assert.equal(new Set(f.calls.map(call=>call.body)).size,1);
  assert.equal(new Set(f.calls.map(call=>call.headers['Idempotency-Key'])).size,1);assert.equal(await f.phase(),'complete');
});
test('overlapping senders cannot dispatch a second completion notice',async t=>{
  const f=setup(t);let start,finish;const started=new Promise(resolve=>{start=resolve;}),released=new Promise(resolve=>{finish=resolve;});
  f.state.onSend=async()=>{start();await released;};
  const first=f.run();await started;assert.equal((await f.run()).eligible,0);assert.equal(f.calls.length,1);
  finish();assert.equal((await first).accepted,1);assert.equal(f.calls.length,1);
});
test('acceptance followed by persistence failure keeps the send fenced and never reopens erasure',async t=>{
  const f=setup(t);f.db.exec("CREATE TRIGGER deny_receipt BEFORE UPDATE ON account_deletion_notifications WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END;");
  assert.equal((await f.run()).failed,1);assert.equal((await f.row()).state,'sending');assert.ok((await f.row()).execution_token);
  f.db.exec('DROP TRIGGER deny_receipt');await f.run();assert.equal(f.calls.length,1);assert.equal(await f.phase(),'complete');
});
test('an abandoned sending record cannot acquire a replacement token',async t=>{
  const f=setup(t);f.db.exec("UPDATE account_deletion_notifications SET state='sending',execution_token='old-worker',execution_started_at='2000-01-01'");
  await f.run();assert.equal(f.calls.length,0);assert.equal((await f.row()).execution_token,'old-worker');
});
test('expiry redacts the address independently of credentials and never permits a later retry',async t=>{
  const f=setup(t);delete f.env.RESEND_API_KEY;f.db.exec("UPDATE account_deletion_notifications SET expires_at=datetime('now','-1 second')");
  assert.equal((await f.run()).addresses_redacted,1);assert.equal((await f.row()).email,null);assert.equal((await f.row()).state,'expired');
  f.env.RESEND_API_KEY='fixture-only';await f.run();assert.equal(f.calls.length,0);assert.equal(await f.phase(),'complete');
});
test('expiry during an in-flight send never restores an address or creates another dispatch',async t=>{
  const f=setup(t);f.state.onSend=async()=>{
    f.db.exec("UPDATE account_deletion_notifications SET expires_at='2000-01-01'");
    assert.equal((await f.run()).addresses_redacted,1);assert.equal((await f.row()).email,null);assert.equal((await f.row()).state,'expired');
  };
  assert.equal((await f.run()).accepted,1);assert.equal((await f.row()).email,null);assert.equal((await f.row()).state,'sent');
  await f.run();assert.equal(f.calls.length,1);
});
for(const outcome of ['accepted','timeout',422])test(`a held audit run that redacts during an in-flight ${outcome} send never restores the address or grants a retry`,async t=>{
  const f=setup(t),held={...f.env};delete held.INACTIVITY_MODE;delete held.DELETION_NOTICE_SENDING;f.state.outcome=outcome;
  f.state.onSend=async()=>{
    f.db.exec("UPDATE account_deletion_notifications SET expires_at='2000-01-01'");
    const result=await deliverDeletionNotifications(held);assert.equal(result.addresses_redacted,1);assert.equal(result.eligible,0);
    const row=await f.row();assert.equal(row.email,null);assert.equal(row.state,'expired');assert.ok(row.execution_token);
  };
  await f.run();f.state.onSend=null;const row=await f.row();
  assert.equal(row.email,null);assert.equal(row.state,outcome==='accepted'?'sent':'expired');assert.equal(row.next_attempt_at,null);
  f.db.exec("UPDATE account_deletion_notifications SET next_attempt_at=datetime('now','-1 second') WHERE state<>'sent'");
  await f.run();await deliverDeletionNotifications(held);assert.equal(f.calls.length,1);assert.equal((await f.row()).email,null);
});
test('expiry during an ambiguous send keeps a redacted terminal record',async t=>{
  const f=setup(t);f.state.outcome='timeout';f.state.onSend=async()=>{
    f.db.exec("UPDATE account_deletion_notifications SET expires_at='2000-01-01'");await f.run();
  };
  assert.equal((await f.run()).uncertain,1);assert.equal((await f.row()).state,'expired');assert.equal((await f.row()).email,null);
  await f.run();assert.equal(f.calls.length,1);
});
test('old notification receipts can be purged without removing the completion or consent receipts',async t=>{
  const f=setup(t);await f.run();f.db.exec("UPDATE account_deletion_notifications SET created_at=datetime('now','-91 days')");
  assert.equal((await f.run()).receipts_purged,1);assert.equal(await f.row(),null);
  assert.equal(await f.phase(),'complete');assert.equal(await f.db.prepare('SELECT COUNT(*) AS n FROM account_deletion_admissions').first('n'),1);
  assert.equal((await finishDeletionRecovery(f.env,'job-owner')).alreadyComplete,true);
  await f.run();assert.equal(f.calls.length,1);assert.equal(await f.row(),null);
});
test('scope applies to dispatch but not to redaction after the account row is gone',async t=>{
  const f=setup(t);f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('other-job','other','complete','[]'),('later-job','later','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('other-job','other','user_request','complete'),('later-job','later','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email,expires_at) VALUES('other-job','other@example.test','2000-01-01');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('later-job','later@example.test');`);
  const result=await f.run();assert.equal(result.accepted,1);assert.equal(result.addresses_redacted,1);assert.equal(f.calls.length,1);
  assert.deepEqual(JSON.parse(f.calls[0].body).to,['owner@example.test']);
  assert.equal(await f.db.prepare("SELECT email FROM account_deletion_notifications WHERE job_id='other-job'").first('email'),null);
  assert.equal(await f.db.prepare("SELECT state FROM account_deletion_notifications WHERE job_id='later-job'").first('state'),'pending');
});
for(const mode of ['execute','audit'])test(`${mode} redaction and receipt purging are bounded and expose remaining expired addresses`,async t=>{
  const f=setup(t);f.env.ENVIRONMENT='production';f.env.FRONTEND_URL='https://app.jobhackai.io';delete f.env.INACTIVITY_TEST_UID;delete f.env.RESEND_API_KEY;
  if(mode==='audit'){delete f.env.INACTIVITY_MODE;delete f.env.DELETION_NOTICE_SENDING;}
  for(let i=0;i<100;i++)f.db.exec(`INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES('job${i}','uid${i}','complete','[]');
    INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES('job${i}','uid${i}','user_request','complete');
    INSERT INTO account_deletion_notifications(job_id,email) VALUES('job${i}','fixture${i}@example.test');`);
  f.db.exec("UPDATE account_deletion_notifications SET expires_at='2000-01-01'");
  const first=await f.run();assert.equal(first.addresses_redacted,100);assert.equal(first.expired_addresses_remaining,1);
  assert.equal((await f.run()).addresses_redacted,1);
  f.db.exec("UPDATE account_deletion_notifications SET created_at='2000-01-01'");
  assert.equal((await f.run()).receipts_purged,100);assert.equal((await f.run()).receipts_purged,1);
  assert.equal(await f.db.prepare('SELECT COUNT(*) AS n FROM account_deletion_jobs').first('n'),101);assert.equal(f.calls.length,0);
});
for(const mode of ['execute','audit'])test(`${mode} missing delivery configuration preserves pending work and invalid metadata never reaches the provider`,async t=>{
  const f=setup(t);if(mode==='audit')delete f.env.INACTIVITY_MODE;delete f.env.RESEND_API_KEY;assert.equal((await f.run()).failed,1);assert.equal((await f.row()).attempts,0);
  f.env.RESEND_API_KEY='fixture-only';f.env.FRONTEND_URL='https://foreign.test';assert.equal((await f.run()).failed,1);assert.equal(f.calls.length,0);
  f.env.FRONTEND_URL='https://qa.jobhackai.io';f.db.exec("UPDATE account_deletion_notifications SET template_version='unknown'");
  assert.equal((await f.run()).failed,1);assert.equal((await f.row()).state,'needs_review');assert.equal(f.calls.length,0);
});
test('the schema prevents successful or expired receipts from retaining a notification address',async t=>{
  const f=setup(t);
  for(const state of ['sent','expired'])assert.throws(()=>f.db.exec(`UPDATE account_deletion_notifications SET state='${state}'`),/CHECK constraint failed/);
  assert.throws(()=>f.db.exec('UPDATE account_deletion_notifications SET email=NULL'),/CHECK constraint failed/);
});
