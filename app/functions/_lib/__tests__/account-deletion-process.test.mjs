import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, webcrypto } from 'node:crypto';
import { processAccountDeletion, stopRenewalsForPendingDeletion, reassertRenewalStopForWebhook, checkUnverifiedRequester } from '../account-deletion-process.js';
import { beginDeletionAdmission, admitAccountOperation, settleAccountOperation } from '../account-deletion-admission.js';
import { prepareDeletionRecovery, advanceDeletionRecovery, withdrawInactiveDeletion } from '../account-deletion-recovery.js';
import { createFirebaseDeletionClient } from '../../../../shared/firebase-deletion-client.js';
import { isTokenAddressVerified, isLiveAccountStillUnverified } from '../token-address.js';
import { isTrialEligible } from '../db.js';
import { tombstoneEmailHash } from '../tombstone-email.js';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { createFakeKV, stubStripeFetch } from './billing-test-helper.mjs';
import { inspectionSql, inspectReport, planReconciliation } from '../../../scripts/lib/deletion-execution-reconcile-core.mjs';
if(!globalThis.crypto) globalThis.crypto=webcrypto;
const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
const credentials=JSON.stringify({project_id:'fixture-project',client_email:'fixture@fixture-project.iam.gserviceaccount.com',private_key:privateKey});
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
// Finishes the earlier operation only after the deletion has seen it unfinished,
// so a passing test proves the wait and not a lucky timer.
function finishAfterFirstPoll(t,f,claim,onPoll=()=>{}) {
  const prepare=f.db.prepare.bind(f.db);let armed=false,timer;t.after(()=>clearTimeout(timer));
  f.db.prepare=sql=>{
    if(!armed && /AS pending FROM account_deletion_admissions/.test(sql)) {
      armed=true;timer=setTimeout(()=>{onPoll();void settleAccountOperation(f.env,claim,'finished');},50);
    }
    return prepare(sql);
  };
  return ()=>armed;
}

function setup(t) {
  const db=sqliteD1();t.after(()=>db.close());
  const sql=name=>readFileSync(new URL('../../../db/'+name,import.meta.url),'utf8');
  db.exec(sql('schema.sql'));
  for(const name of ['002_add_feature_daily_usage','006_linkedin_runs','008_add_cookie_consents','009_role_templates',
    '024_collected_payments','025_checkout_attribution','026_payment_campaign_links','027_analytics_delivery','028_account_deletion_recovery']) {
    db.exec(sql('migrations/'+name+'.sql'));
  }
  const cover=readFileSync(new URL('../../api/cover-letter/generate.js',import.meta.url),'utf8');
  db.exec(cover.match(/`(CREATE TABLE IF NOT EXISTS cover_letter_history[\s\S]+?)`/)[1]);
  db.exec("INSERT INTO users(id,auth_id,email,stripe_customer_id) VALUES(1,'owner','owner@example.test','cus_owner')");
  const kv=createFakeKV();
  const env={DB:db,JOBHACKAI_KV:kv,ENVIRONMENT:'qa',STRIPE_SECRET_KEY:'sk_test_fixture',
    OPENAI_API_KEY:'sk-voice-fixture',
    FIREBASE_PROJECT_ID:'fixture-project',FIREBASE_SERVICE_ACCOUNT_JSON:credentials};
  const fixture={exists:true,billingFails:false,deleteFails:false,deleteTimeout:false,lookupFails:false,
    sub:{id:'sub_owner',customer:'cus_owner',status:'active',metadata:{firebaseUid:'owner',environment:'qa'}},
    billingWait:null,lookupReply:null,failLookupAfterDelete:false};
  const events=[];
  const stub=stubStripeFetch([
    {match:'api.openai.com/v1/realtime/calls/',reply:()=>{
      events.push('voice-hangup');
      if(fixture.voiceOutcome==='timeout')throw Error('private voice diagnostic');
      return {status:fixture.voiceOutcome==='missing'?404:200,json:{}};
    }},
    {match:'oauth2.googleapis.com/token',reply:()=>({json:{access_token:'fixture-token'}})},
    {match:'accounts:lookup',reply:()=>{
      events.push('lookup');if(fixture.lookupFails)throw Error('private fixture diagnostic');
      return {json:fixture.lookupReply || (fixture.exists?{users:[{localId:'owner',...fixture.activity}]}:{})};
    }},
    {match:'accounts:delete',reply:async()=>{
      events.push('identity-delete');
      assert.equal((await row()).phase,'billing_verified');
      assert.ok((await row()).execution_token);
      if(!fixture.deleteFails)fixture.exists=false;
      if(fixture.failLookupAfterDelete)fixture.lookupFails=true;
      if(fixture.deleteTimeout)throw Error('private identity timeout');
      return fixture.deleteFails?{status:503,json:{error:{message:'private identity error'}}}:{json:{}};
    }},
    {match:'api.stripe.com',reply:async(url,init)=>{
      events.push('stripe:'+init.method+':'+new URL(url).pathname);
      const path=new URL(url).pathname;
      // The only billing work allowed without an execution claim is stopping
      // renewals for a saved request: reads, a schedule release and the
      // cancel at period end flag. Never a cancellation or a checkout change.
      // 'first': the stop's rules apply until a deletion run holds its token.
      if(fixture.renewalStop && !(fixture.renewalStop==='first' && (await row())?.execution_token)) {
        const subs=[fixture.sub,...(fixture.lateSubs || [])],target=subs.find(s=>path==='/v1/subscriptions/'+s.id);
        // A held request may also turn off collection of an open invoice
        // (owner decision O9), never void it.
        const pausedInvoice=init.method==='POST' && /^\/v1\/invoices\/[^/]+$/.test(path) && String(init.body)==='auto_advance=false';
        // The request also closes an open checkout of the owner (owner decision O10).
        const closing=init.method==='POST' && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(path);
        if(closing){
          const found=(fixture.checkouts || []).find(c=>path==='/v1/checkout/sessions/'+c.id+'/expire');
          // Paid in the moment before it could be closed.
          if(fixture.completeOnExpire && found)found.status='complete';
          if(fixture.expireFails || found?.status!=='open')return {status:400,json:{error:{message:'private checkout diagnostic'}}};
          found.status='expired';return {json:found};
        }
        const checkoutRead=/^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path);
        if(checkoutRead)return {json:(fixture.checkouts || []).find(c=>c.id===checkoutRead[1])};
        assert.ok(init.method==='GET' || init.method===undefined || pausedInvoice || (init.method==='POST' &&
          (target || /^\/v1\/subscription_schedules\/[^/]+\/release$/.test(path))),'unexpected billing write '+init.method+' '+path);
        if(fixture.renewalFails)return {status:503,json:{error:'private billing diagnostic'}};
        if(pausedInvoice){
          if(fixture.invoicePauseFails)return {status:503,json:{error:'private billing diagnostic'}};
          const found=fixture.invoices.find(i=>path.endsWith('/'+i.id));found.auto_advance=false;return {json:found};
        }
        const invoiceRead=/^\/v1\/invoices\/([^/]+)$/.exec(path);
        if(invoiceRead)return {json:(fixture.invoices || []).find(i=>i.id===invoiceRead[1])};
        if(path==='/v1/invoices')return {json:{data:(fixture.invoices || []).filter(i=>i.status===(new URL(url).searchParams.get('status') || i.status)),has_more:false}};
        if(init.method==='POST' && path.endsWith('/release')){fixture.sub.schedule=null;return {json:{id:path.split('/')[3],status:'released'}};}
        if(init.method==='POST') {
          assert.equal(String(init.body),'cancel_at_period_end=true');
          if(fixture.writeFails)return {status:503,json:{error:'private billing diagnostic'}};
          if(target.schedule)return {status:400,json:{error:{message:'managed by the subscription schedule'}}};
          if(fixture.writeLeaves)Object.assign(target,fixture.writeLeaves);else target.cancel_at_period_end=true;
          return {json:target};
        }
        if(target)return {json:target};
        const forCustomer=new URL(url).searchParams.get('customer');
        if(path==='/v1/subscriptions')return {json:{data:fixture.otherSubs?.[forCustomer] || subs,has_more:false}};
        if(path==='/v1/checkout/sessions')return {json:{data:fixture.checkouts || [],has_more:false}};
      } else {
        const job=await row();assert.ok(job?.execution_token,'manifest and execution claim precede billing');
      }
      if(fixture.billingWait)await fixture.billingWait();
      if(fixture.billingFails)return {status:503,json:{error:'private billing diagnostic'}};
      if(path==='/v1/invoices')return {json:{data:fixture.invoices || [],has_more:false}};
      if(path==='/v1/invoice_payments')return {json:{data:[],has_more:false}};
      if(init.method==='POST' && /^\/v1\/invoices\/[^/]+\/void$/.test(path)) {
        const found=fixture.invoices.find(i=>path==='/v1/invoices/'+i.id+'/void');found.status='void';return {json:found};
      }
      if(init.method==='DELETE'){fixture.sub.status='canceled';return {json:fixture.sub};}
      const customer={id:'cus_owner',metadata:{firebaseUid:fixture.customerOwner || 'owner'}};
      if(path==='/v1/customers/cus_owner')return {json:customer};
      if(path==='/v1/customers')return {json:{data:[customer,...(fixture.extraCustomers || [])],has_more:false}};
      if(path==='/v1/subscriptions')return {json:{data:[fixture.sub],has_more:false}};
      return {json:{data:[],has_more:false}};
    }}
  ]);
  t.after(()=>stub.restore());
  const row=()=>db.prepare("SELECT * FROM account_deletion_jobs WHERE auth_id='owner'").first();
  return {db,env,kv,fixture,events,stub,row,
    count:table=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'),
    run:()=>processAccountDeletion(env,{uid:'owner',email:'owner@example.test',requestedByUser:true}),
    resume:()=>processAccountDeletion(env,{uid:'owner'})};
}

async function seedInactive(f) {
  f.db.exec(`UPDATE users SET last_login_at='2020-01-01 00:00:00',last_activity_at=NULL,
    deletion_warning_sent_at=datetime('now','-40 days');
    INSERT INTO account_inactivity_warnings(id,auth_id,email,state,provider_id,sent_at)
    SELECT 'warning',auth_id,email,'sent','mail_fixture',deletion_warning_sent_at FROM users;`);
  f.fixture.activity={lastLoginAt:String(Date.parse('2020-01-01T00:00:00Z'))};
  f.fixture.sub.status='canceled';
  await beginDeletionAdmission(f.env,{uid:'owner',email:'owner@example.test',origin:'inactivity'});
}

test('a recovery invocation cannot create a deletion request from an arbitrary UID',async t=>{
  const f=setup(t);await assert.rejects(f.resume(),/admission_required/);
  assert.equal(await f.count('account_deletion_admissions'),0);assert.equal(f.stub.calls.length,0);
});
test('persisted inactivity origin uses only read-only billing before deleting an eligible warned account',async t=>{
  const f=setup(t);await seedInactive(f);
  const result=await f.resume();assert.equal(result.status,'complete');
  assert.equal(f.events.some(event=>event.startsWith('stripe:DELETE')||event.startsWith('stripe:POST')),false);
  assert.equal(await f.count('users'),0);assert.equal(await f.count('account_inactivity_warnings'),0);
  assert.equal(await f.db.prepare('SELECT origin FROM account_deletion_admissions').first('origin'),'inactivity');
});
test('recent provider activity withdraws an automatic intent and preserves account access',async t=>{
  const f=setup(t);await seedInactive(f);f.fixture.activity.lastRefreshAt=new Date().toISOString();
  const result=await f.resume();assert.equal(result.status,'withdrawn');assert.equal(result.identityRemoved,false);
  assert.equal(await f.count('account_deletion_admissions'),0);assert.equal(await f.count('account_deletion_jobs'),0);
  assert.equal(await f.count('users'),1);assert.equal(f.fixture.exists,true);assert.equal(await f.count('account_deletion_withdrawals'),1);
  assert.equal(f.events.some(event=>event.startsWith('stripe:')||event==='identity-delete'),false);
  assert.ok(await admitAccountOperation(f.env,'owner'));
});
test('an old warning timestamp without recorded acceptance cannot trigger deletion',async t=>{
  const f=setup(t);await seedInactive(f);f.db.exec('DELETE FROM account_inactivity_warnings');
  assert.equal((await f.resume()).status,'withdrawn');assert.equal(f.fixture.exists,true);
  assert.equal(f.events.some(event=>event.startsWith('stripe:')||event==='identity-delete'),false);
});
test('a paid or unverified Stripe account is released from automatic cleanup without billing mutations',async t=>{
  const f=setup(t);await seedInactive(f);f.fixture.sub.status='active';
  assert.equal((await f.resume()).status,'withdrawn');assert.equal(f.fixture.sub.status,'active');
  assert.equal(await f.db.prepare('SELECT reason FROM account_deletion_withdrawals').first('reason'),'inactivity_billing_unconfirmed');
  assert.equal(f.events.some(event=>event.startsWith('stripe:DELETE')||event.startsWith('stripe:POST')||event==='identity-delete'),false);
});
test('provider activity arriving during billing verification stops identity removal',async t=>{
  const f=setup(t);await seedInactive(f);
  f.fixture.billingWait=async()=>{f.fixture.activity.lastRefreshAt=new Date().toISOString();};
  assert.equal((await f.resume()).status,'withdrawn');assert.equal(f.fixture.exists,true);
  assert.equal(f.events.includes('identity-delete'),false);
});
test('a Stripe outage during automatic cleanup restores access when identity is confirmed present',async t=>{
  const f=setup(t);await seedInactive(f);f.fixture.billingFails=true;
  assert.equal((await f.resume()).status,'withdrawn');assert.equal(f.fixture.exists,true);
  assert.equal(await f.count('account_deletion_admissions'),0);
  assert.equal(f.events.some(event=>event.startsWith('stripe:DELETE')||event.startsWith('stripe:POST')||event==='identity-delete'),false);
});
test('explicit user request upgrades the automatic intent and alone permits subscription cancellation',async t=>{
  const f=setup(t);await seedInactive(f);f.fixture.sub.status='active';
  const id=await f.db.prepare('SELECT id FROM account_deletion_admissions').first('id');
  const result=await f.run();assert.equal(result.status,'complete');assert.equal(result.reference,id);
  assert.equal(f.fixture.sub.status,'canceled');
  assert.equal(await f.db.prepare('SELECT origin FROM account_deletion_admissions').first('origin'),'user_request');
});
test('withdrawal cannot erase a concurrent explicit request, take over another runner, or erase confirmed progress',async t=>{
  const f=setup(t);await seedInactive(f);const job=await prepareDeletionRecovery(f.env,{uid:'owner'});
  f.db.exec("UPDATE account_deletion_jobs SET execution_token='active-runner'");
  await assert.rejects(withdrawInactiveDeletion(f.env,job.id,'other-runner'));
  assert.equal(await f.count('account_deletion_withdrawals'),0);
  await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
  await assert.rejects(withdrawInactiveDeletion(f.env,job.id,'active-runner'));
  assert.equal(await f.count('account_deletion_jobs'),1);assert.equal(await f.count('account_deletion_admissions'),1);
  assert.equal(await f.count('account_deletion_withdrawals'),0);
  f.db.exec("UPDATE account_deletion_admissions SET origin='inactivity';UPDATE account_deletion_jobs SET phase='identity_removed'");
  await assert.rejects(withdrawInactiveDeletion(f.env,job.id,'active-runner'));
  assert.equal(await f.count('account_deletion_jobs'),1);assert.equal(await f.count('account_deletion_withdrawals'),0);
});
test('a user request racing inactivity withdrawal survives and completes on retry',async t=>{
  const f=setup(t);await seedInactive(f);f.fixture.activity.lastRefreshAt=new Date().toISOString();
  const batch=f.db.batch.bind(f.db);let upgraded=false;
  f.db.batch=async statements=>{
    if(!upgraded && statements[0].sql.includes('INSERT INTO account_deletion_withdrawals')) {
      upgraded=true;await beginDeletionAdmission(f.env,{uid:'owner',origin:'user_request'});
    }
    return batch(statements);
  };
  assert.equal((await f.resume()).status,'pending');assert.equal(upgraded,true);
  assert.equal(await f.count('account_deletion_jobs'),1);assert.equal(await f.count('account_deletion_withdrawals'),0);
  assert.equal(await f.db.prepare('SELECT origin FROM account_deletion_admissions').first('origin'),'user_request');
  assert.equal((await f.run()).status,'complete');
});
test('inactivity recovery after confirmed remote identity removal finishes storage without billing mutation',async t=>{
  const f=setup(t);await seedInactive(f);const job=await prepareDeletionRecovery(f.env,{uid:'owner'});
  await advanceDeletionRecovery(f.env,job.id,'billing_verified');f.fixture.exists=false;
  assert.equal((await f.resume()).status,'complete');assert.equal(f.events.some(event=>event.startsWith('stripe:')),false);
});

test('actual processor saves manifest, settles billing, verifies identity removal and atomically queues notification',async t=>{
  const f=setup(t),result=await f.run();
  assert.equal(result.status,'complete');assert.equal(result.identityRemoved,true);
  assert.equal(await f.count('users'),0);assert.equal(f.fixture.exists,false);
  assert.ok(f.events.findIndex(x=>x.startsWith('stripe:DELETE'))<f.events.indexOf('identity-delete'));
  const job=await f.row();assert.equal(job.phase,'complete');assert.equal(job.email,null);assert.equal(job.kv_keys_json,'[]');assert.equal(job.execution_token,null);
  assert.equal(result.reference,await f.db.prepare('SELECT id FROM account_deletion_admissions').first('id'));
  assert.deepEqual(await f.db.prepare('SELECT email,state FROM account_deletion_notifications').first(),{email:'owner@example.test',state:'pending'});
  const count=f.stub.calls.length;delete f.env.JOBHACKAI_KV;delete f.env.STRIPE_SECRET_KEY;delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  assert.equal((await f.run()).status,'complete');assert.equal(f.stub.calls.length,count);
  assert.equal(await f.count('account_deletion_notifications'),1);
});

// Owner decision O11: an account whose address is not verified can delete
// itself, and no deletion email goes to that address. The mark is saved with
// the request (migration 039), set only by an unverified request and never
// cleared, so a later verified retry or a resumed run cannot send it.
const MIGRATION_039=readFileSync(new URL('../../../db/migrations/039_deletion_unverified_address.sql',import.meta.url),'utf8');
const requestAs=(f,emailVerified,more={})=>processAccountDeletion(f.env,{uid:'owner',email:'owner@example.test',requestedByUser:true,emailVerified,...more});
const unverifiedMark=f=>f.db.prepare("SELECT email_unverified FROM account_deletion_admissions WHERE auth_id='owner'").first('email_unverified');
const noticeRows=async f=>(await f.db.prepare('SELECT email,state FROM account_deletion_notifications').all()).results;
// Every statement prepared from here on, for checking what a request wrote.
function recordStatements(f) {
  const seen=[],prepare=f.db.prepare.bind(f.db);
  f.db.prepare=sql=>{seen.push(sql);return prepare(sql);};
  return seen;
}
// A statement that writes the mark (the notice statement only reads it).
const marksUnverified=sql=>/^\s*(INSERT INTO|UPDATE) account_deletion_admissions/i.test(sql) && /email_unverified/.test(sql);

test('an unverified request is marked when saved and completes without a deletion notice',async t=>{
  const f=setup(t);f.db.exec(MIGRATION_039);
  const result=await requestAs(f,false);
  assert.equal(result.status,'complete');assert.equal(result.identityRemoved,true);
  assert.equal(await f.count('users'),0);assert.equal(f.fixture.exists,false);
  assert.equal(await unverifiedMark(f),1);
  assert.deepEqual(await noticeRows(f),[]);
  const job=await f.row();assert.equal(job.phase,'complete');assert.equal(job.email,null);
  assert.equal(await f.count('deleted_auth_ids'),1,'the tombstone is written as for any deletion');
  assert.equal((await requestAs(f,false)).status,'complete');assert.deepEqual(await noticeRows(f),[]);
});

test('a verified request writes no mark and queues its notice, with or without migration 039',async t=>{
  for(const migrated of [true,false]) for(const emailVerified of [true,undefined]) {
    const f=setup(t);if(migrated)f.db.exec(MIGRATION_039);
    const seen=recordStatements(f);
    const result=await processAccountDeletion(f.env,{uid:'owner',email:'owner@example.test',requestedByUser:true,
      ...(emailVerified===undefined?{}:{emailVerified})});
    assert.equal(result.status,'complete');
    assert.deepEqual(seen.filter(marksUnverified),[],'a verified request runs no new write');
    if(migrated)assert.equal(await unverifiedMark(f),0);
    assert.deepEqual(await noticeRows(f),[{email:'owner@example.test',state:'pending'}]);
  }
});

test('the mark is never cleared: a verified retry of an unverified request sends no notice',async t=>{
  const f=setup(t);f.db.exec(MIGRATION_039);
  const claim=await admitAccountOperation(f.env,'owner','billing');
  const held=await requestAs(f,false);assert.equal(held.code,'waiting_for_operations');
  assert.equal(await unverifiedMark(f),1);
  await settleAccountOperation(f.env,claim,'finished');
  const seen=recordStatements(f);
  const done=await requestAs(f,true);assert.equal(done.status,'complete');assert.equal(done.reference,held.reference);
  assert.deepEqual(seen.filter(marksUnverified),[]);
  assert.equal(await unverifiedMark(f),1);assert.deepEqual(await noticeRows(f),[]);
});

test('an unverified retry marks a request that was saved verified, and a resumed run keeps the mark',async t=>{
  const f=setup(t);f.db.exec(MIGRATION_039);
  const claim=await admitAccountOperation(f.env,'owner','billing');
  assert.equal((await requestAs(f,true)).code,'waiting_for_operations');assert.equal(await unverifiedMark(f),0);
  assert.equal((await requestAs(f,false)).code,'waiting_for_operations');assert.equal(await unverifiedMark(f),1);
  await settleAccountOperation(f.env,claim,'finished');
  // The scheduled cleaner resumes a saved request without a caller.
  assert.equal((await f.resume()).status,'complete');
  assert.equal(await unverifiedMark(f),1);assert.deepEqual(await noticeRows(f),[]);
});

test('an unverified request fails closed when its mark cannot be saved',async t=>{
  // Without migration 039 nothing is saved at all: the request stays unmade.
  const f=setup(t);
  await assert.rejects(requestAs(f,false),/no such column|has no column/i);
  assert.equal(await f.count('account_deletion_admissions'),0);assert.equal(await f.count('users'),1);
  assert.equal(f.fixture.exists,true);assert.ok(!f.events.includes('identity-delete'));assert.deepEqual(await noticeRows(f),[]);
  // With the migration, a failed mark on a request saved earlier stops before
  // any billing, identity or content change.
  const g=setup(t);g.db.exec(MIGRATION_039);
  const claim=await admitAccountOperation(g.env,'owner','billing');
  assert.equal((await requestAs(g,true)).code,'waiting_for_operations');
  await settleAccountOperation(g.env,claim,'finished');
  const prepare=g.db.prepare.bind(g.db);
  g.db.prepare=sql=>/SET email_unverified=1/.test(sql)?{bind:()=>({run:async()=>{throw Error('synthetic database outage');}})}:prepare(sql);
  let afterAdmission=0;
  await assert.rejects(requestAs(g,false,{afterAdmission:async()=>{afterAdmission++;}}),/synthetic database outage/);
  assert.equal(afterAdmission,0,'nothing runs after a failed mark');
  assert.equal(g.stub.calls.length,0);assert.equal(await g.count('users'),1);assert.equal(g.fixture.exists,true);
  assert.equal(await g.count('account_deletion_jobs'),0);
});

test('the address state must be a boolean and only an owner request can be unverified',async t=>{
  const f=setup(t);f.db.exec(MIGRATION_039);
  for(const emailVerified of ['false',0,null,1])await assert.rejects(requestAs(f,emailVerified),/deletion_request_invalid/);
  await assert.rejects(processAccountDeletion(f.env,{uid:'owner',emailVerified:false}),/deletion_request_invalid/);
  assert.equal(await f.count('account_deletion_admissions'),0);
});

test('billing failure preserves identity/content and returns the durable pending reference without diagnostics',async t=>{
  const f=setup(t);f.fixture.billingFails=true;
  const result=await f.run();assert.equal(result.status,'pending');assert.equal(result.code,'billing_unconfirmed');
  assert.equal(result.identityRemoved,false);assert.equal(f.fixture.exists,true);assert.equal(await f.count('users'),1);
  assert.equal((await f.row()).phase,'prepared');assert.equal((await f.row()).execution_token,null);
  assert.match(result.message,/Some subscriptions may already be canceled/);
  assert.ok(!JSON.stringify(result).includes('private'));assert.ok(!f.events.includes('identity-delete'));
  f.fixture.billingFails=false;assert.equal((await f.run()).reference,result.reference);
  assert.equal((await f.row()).phase,'complete');
});

test('earlier account operation saves only intent and prevents every billing/identity call until it finishes',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');
  const result=await f.run();assert.equal(result.code,'waiting_for_operations');assert.equal(f.stub.calls.length,0);
  assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(await f.count('account_deletion_admissions'),1);
  await settleAccountOperation(f.env,claim,'finished');
  const done=await f.run();assert.equal(done.status,'complete');assert.equal(done.reference,result.reference);
});

test('a bounded wait finishes the deletion in the same call once the earlier operation ends',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');
  const polled=finishAfterFirstPoll(t,f,claim);
  const result=await processAccountDeletion(f.env,{uid:'owner',email:'owner@example.test',requestedByUser:true,waitForOperationsMs:5000});
  assert.ok(polled());assert.equal(result.status,'complete');assert.equal(f.fixture.exists,false);assert.equal(await f.count('users'),0);
});

test('a bounded wait gives up without any billing or identity call when the earlier operation never ends',async t=>{
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');
  const started=Date.now();
  const result=await processAccountDeletion(f.env,{uid:'owner',email:'owner@example.test',requestedByUser:true,waitForOperationsMs:600});
  assert.ok(Date.now()-started>=500,'the wait was used');assert.ok(Date.now()-started<3000,'the wait is bounded');
  assert.equal(result.status,'pending');assert.equal(result.code,'waiting_for_operations');assert.equal(result.identityRemoved,false);
  assert.match(result.message,/no subscription has been canceled yet/i);
  assert.equal(f.stub.calls.length,0);assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(await f.count('users'),1);
  for(const bad of [-1,NaN,'5',15001]) await assert.rejects(
    processAccountDeletion(f.env,{uid:'owner',requestedByUser:true,waitForOperationsMs:bad}),/deletion_request_invalid/);
});

test('simultaneous retry cannot execute providers while the first runner holds its token',async t=>{
  const f=setup(t),entered=deferred(),release=deferred();
  f.fixture.billingWait=async()=>{entered.resolve();await release.promise;};
  const first=f.run();await entered.promise;const before=f.stub.calls.length;
  const second=await f.run();assert.equal(second.code,'execution_in_progress');assert.equal(f.stub.calls.length,before);
  release.resolve();assert.equal((await first).status,'complete');
  assert.equal(f.events.filter(x=>x==='identity-delete').length,1);
});

test('a crashed execution token never expires into permission to delete',async t=>{
  const f=setup(t);await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});const job=await prepareDeletionRecovery(f.env,{uid:'owner'});
  f.db.exec("UPDATE account_deletion_jobs SET execution_token='interrupted',execution_started_at='2000-01-01'");
  const result=await f.run();assert.equal(result.code,'execution_in_progress');assert.equal(result.reference,job.id);
  assert.equal(f.stub.calls.length,0);assert.equal((await f.row()).execution_token,'interrupted');
});

test('a reconciled stopped execution resumes the real processor without repeating confirmed remote deletion',async t=>{
  const f=setup(t);await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  const job=await prepareDeletionRecovery(f.env,{uid:'owner'});
  await advanceDeletionRecovery(f.env,job.id,'billing_verified');
  f.fixture.exists=false;
  f.db.exec("UPDATE account_deletion_jobs SET execution_token='interrupted',execution_started_at=datetime('now','-1 hour')");
  const current=await f.db.prepare(inspectionSql(job.id)).first(),now=Date.now();
  const report=inspectReport('qa',current,now);
  report.evidence={operatorRef:'fixture-operator',
    invocation:{status:'terminated',executionToken:'interrupted',observedAt:new Date(now-2000).toISOString(),reference:'fixture/invocation'},
    providers:{status:'settled',pendingRequests:false,observedAt:new Date(now-1000).toISOString(),reference:'fixture/identity-absent'}};
  await f.db.prepare(planReconciliation(report,current,'qa',now).sql).run();
  assert.equal((await f.resume()).status,'complete');
  assert.equal(f.events.filter(event=>event==='identity-delete'||event.startsWith('stripe:')).length,0);
  assert.equal(await f.count('deletion_execution_reconciliations'),1);assert.equal(await f.count('users'),0);
  assert.equal(await f.count('account_deletion_notifications'),1);
});

test('identity failure leaves the confirmed billing phase and resumes with a fresh billing check',async t=>{
  const f=setup(t);f.fixture.deleteFails=true;
  const first=await f.run();assert.equal(first.status,'pending');assert.equal(first.code,'identity_unconfirmed');
  assert.equal((await f.row()).phase,'billing_verified');assert.equal(await f.count('users'),1);assert.equal(f.fixture.exists,true);
  const before=f.events.filter(x=>x.startsWith('stripe:')).length;f.fixture.deleteFails=false;
  assert.equal((await f.run()).status,'complete');assert.ok(f.events.filter(x=>x.startsWith('stripe:')).length>before);
  assert.equal(f.events.filter(x=>x.startsWith('stripe:DELETE')).length,1,'already canceled subscription is not canceled again');
});

test('an ambiguous delete is reconciled by a fresh lookup rather than assuming failure or success',async t=>{
  const f=setup(t);f.fixture.deleteTimeout=true;
  assert.equal((await f.run()).status,'complete');
  assert.equal(f.events.filter(x=>x==='identity-delete').length,1);assert.equal(f.events.filter(x=>x==='lookup').length,2);
});

test('unconfirmed identity outcome stays pending and a later lookup resumes without repeating billing',async t=>{
  const f=setup(t);f.fixture.failLookupAfterDelete=true;
  const first=await f.run();assert.equal(first.code,'identity_unconfirmed');assert.equal(first.identityRemoved,null);
  assert.equal((await f.row()).phase,'billing_verified');assert.equal(await f.count('users'),1);
  const calls=f.events.filter(x=>x.startsWith('stripe:')).length;f.fixture.lookupFails=false;
  assert.equal((await f.run()).status,'complete');assert.equal(f.events.filter(x=>x.startsWith('stripe:')).length,calls);
  assert.equal(f.events.filter(x=>x==='identity-delete').length,1);
});

test('retry after confirmed remote deletion but failed phase persistence skips all billing/identity mutations',async t=>{
  const f=setup(t);
  f.db.exec("CREATE TRIGGER deny_identity_phase BEFORE UPDATE OF phase ON account_deletion_jobs WHEN NEW.phase='identity_removed' BEGIN SELECT RAISE(ABORT,'fixture phase outage'); END;");
  const first=await f.run();assert.equal(first.status,'pending');assert.equal(first.identityRemoved,true);
  assert.equal((await f.row()).phase,'billing_verified');assert.equal(f.fixture.exists,false);
  const billing=f.events.filter(x=>x.startsWith('stripe:')).length;f.db.exec('DROP TRIGGER deny_identity_phase');
  assert.equal((await f.run()).status,'complete');assert.equal(f.events.filter(x=>x.startsWith('stripe:')).length,billing);
  assert.equal(f.events.filter(x=>x==='identity-delete').length,1);
});

test('cleanup failure remains pending with content references, then resumes without provider credentials',async t=>{
  const f=setup(t),remove=f.kv.delete;f.kv.delete=async()=>{throw Error('private KV diagnostic');};
  const first=await f.run();assert.equal(first.code,'cleanup_pending');assert.equal(first.identityRemoved,true);
  assert.equal((await f.row()).phase,'identity_removed');assert.equal(await f.count('users'),1);assert.equal(await f.count('account_deletion_notifications'),0);
  f.kv.delete=remove;delete f.env.STRIPE_SECRET_KEY;delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const count=f.stub.calls.length;assert.equal((await f.run()).status,'complete');assert.equal(f.stub.calls.length,count);
  assert.equal(await f.count('account_deletion_notifications'),1);
});

test('notification staging failure rolls erasure back so the address is not lost',async t=>{
  const f=setup(t);
  f.db.exec("CREATE TRIGGER deny_notice BEFORE INSERT ON account_deletion_notifications BEGIN SELECT RAISE(ABORT,'fixture outbox failure'); END;");
  const result=await f.run();assert.equal(result.code,'cleanup_pending');assert.equal(await f.count('users'),1);
  assert.equal((await f.row()).email,'owner@example.test');assert.equal((await f.row()).phase,'identity_removed');
  f.db.exec('DROP TRIGGER deny_notice');assert.equal((await f.run()).status,'complete');assert.equal(await f.count('account_deletion_notifications'),1);
});

test('project mismatch and invalid service credentials fail before accepting intent or calling providers',async t=>{
  const f=setup(t);
  for(const config of ['not-json',credentials.replace('fixture-project','another-project'),JSON.stringify({project_id:'fixture-project'})]) {
    f.env.FIREBASE_SERVICE_ACCOUNT_JSON=config;
    await assert.rejects(f.run(),/identity_configuration_invalid/);
    assert.equal(await f.count('account_deletion_admissions'),0);assert.equal(f.stub.calls.length,0);
  }
});

test('missing binding or durable schema refuses destructive work',async t=>{
  const f=setup(t),cache=f.env.JOBHACKAI_KV;delete f.env.JOBHACKAI_KV;
  await assert.rejects(f.run(),/configuration_unavailable/);assert.equal(f.stub.calls.length,0);
  f.env.JOBHACKAI_KV=cache;f.db.exec('DROP TABLE account_deletion_jobs');
  await assert.rejects(f.run(),/no such table/);assert.equal(f.stub.calls.length,0);
});

test('Firebase client pins project and UID, rejects foreign/tenant responses and redacts provider errors',async t=>{
  const f=setup(t),client=await createFirebaseDeletionClient(credentials,'fixture-project');
  assert.equal(await client.exists('owner'),true);
  const call=f.stub.calls.find(x=>x.url.includes('accounts:lookup'));
  assert.equal(call.url,'https://identitytoolkit.googleapis.com/v1/projects/fixture-project/accounts:lookup');
  assert.deepEqual(JSON.parse(call.init.body),{localId:['owner']});
  for(const reply of [{users:[{localId:'other'}]},{users:[{localId:'owner',tenantId:'foreign'}]},{users:'bad'},{users:null},{unexpected:true}]) {
    f.fixture.lookupReply=reply;await assert.rejects(client.exists('owner'),/identity_response_invalid/);
  }
  f.fixture.lookupReply=null;f.fixture.lookupFails=true;
  await assert.rejects(client.exists('owner'),error=>error.message==='identity_request_unconfirmed');
});

test('Firebase activity reads fresh login and refresh times without exposing account data',async t=>{
  const f=setup(t),client=await createFirebaseDeletionClient(credentials,'fixture-project');
  f.fixture.lookupReply={users:[{localId:'owner',lastLoginAt:'1690000000123',
    lastRefreshAt:'2026-09-20T15:01:23.045123456Z',passwordHash:'private-hash',email:'private@example.test'}]};
  assert.deepEqual(await client.activity('owner'),{lastLoginAt:1690000000123,lastRefreshAt:Date.parse('2026-09-20T15:01:23.045Z')});
  f.fixture.lookupReply={users:[{localId:'owner',lastLoginAt:'1789900000000',lastRefreshAt:'2026-09-20T10:01:23-05:00'}]};
  assert.deepEqual(await client.activity('owner'),{lastLoginAt:1789900000000,lastRefreshAt:Date.parse('2026-09-20T15:01:23Z')});
  assert.equal(f.events.filter(event=>event==='lookup').length,2);
  assert.equal(f.events.filter(event=>event==='identity-delete'||event.startsWith('stripe:')).length,0);
});
test('Firebase activity distinguishes missing identity, missing timestamps, and malformed evidence',async t=>{
  const f=setup(t),client=await createFirebaseDeletionClient(credentials,'fixture-project');
  f.fixture.exists=false;assert.equal(await client.activity('owner'),null);
  f.fixture.exists=true;assert.deepEqual(await client.activity('owner'),{lastLoginAt:null,lastRefreshAt:null});
  for(const field of ['lastLoginAt','lastRefreshAt']) {
    const invalid=field==='lastLoginAt'?[null,1690000000123,'-1','1.5','1e12','9007199254740992','8640000000000001']:
      [null,1690000000123,'yesterday','2026-09-20','2026-02-30T01:02:03Z','2026-09-20T24:00:00Z','2026-09-20T10:00:00+99:00'];
    for(const value of invalid) {
      f.fixture.lookupReply={users:[{localId:'owner',[field]:value}]};
      await assert.rejects(client.activity('owner'),error=>error.message==='identity_activity_invalid');
    }
  }
  for(const reply of [{users:null},{users:[{localId:'other'}]},{users:[{localId:'owner',tenantId:'foreign'}]}]) {
    f.fixture.lookupReply=reply;await assert.rejects(client.activity('owner'),/identity_response_invalid/);
  }
  f.fixture.lookupReply=null;f.fixture.lookupFails=true;
  await assert.rejects(client.activity('owner'),error=>error.message==='identity_request_unconfirmed');
});

test('actual request handler uses only verified UID, returns 202 for pending and hides failures',async t=>{
  // Billing is down for the deletion run and for the renewal stop alike.
  const f=setup(t);f.fixture.renewalStop=true;f.fixture.renewalFails=true;
  const source=readFileSync(new URL('../../api/user/delete.js',import.meta.url),'utf8');
  const sandbox={Response,processAccountDeletion,stopRenewalsForPendingDeletion,isTokenAddressVerified,getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async token=>{if(token!=='valid')throw Error('private auth');return {uid:'owner',payload:{email:'owner@example.test',email_verified:true}};}};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest;',sandbox);
  const run=token=>sandbox.handler({env:f.env,request:new Request('https://qa.jobhackai.io/api/user/delete',{
    method:'POST',headers:token?{authorization:token}:{},body:JSON.stringify({uid:'other'})})});
  assert.equal((await run(null)).status,401);assert.equal((await run('bad')).status,401);assert.equal(await f.count('account_deletion_admissions'),0);
  const pending=await run('valid');assert.equal(pending.status,202);const held=await pending.json();assert.equal(held.status,'pending');
  assert.equal(held.code,'billing_unconfirmed');assert.equal(held.renewals,'unconfirmed');assert.match(held.message,/could not confirm/i);
  assert.ok(!/has been turned off/i.test(held.message));assert.ok(!JSON.stringify(held).includes('private'));
  assert.equal(await f.db.prepare('SELECT auth_id FROM account_deletion_admissions').first('auth_id'),'owner');
  f.env.FIREBASE_SERVICE_ACCOUNT_JSON='private invalid credentials';
  const error=await run('valid');assert.equal(error.status,503);assert.ok(!(await error.text()).includes('private invalid'));
});

// The actual handler with a token whose claims the fixture sets; the token is
// verified as before. A token that says the address is not verified is
// checked against the live account (the fixture's Firebase lookup).
const SIGNED_IN_AT=1800000000;
const unverifiedClaims=(provider='password',more={})=>({email:'owner@example.test',email_verified:false,
  auth_time:SIGNED_IN_AT,firebase:{sign_in_provider:provider},...more});
// The live account as Firebase's accounts:lookup describes it.
const liveAccount=(more={})=>({email:'owner@example.test',providerUserInfo:[{providerId:'password'}],validSince:String(SIGNED_IN_AT-60),...more});
function deleteHandler(f,payload,{process=processAccountDeletion}={}) {
  const source=readFileSync(new URL('../../api/user/delete.js',import.meta.url),'utf8');
  const sandbox={Response,Promise,processAccountDeletion:process,stopRenewalsForPendingDeletion,isTokenAddressVerified,checkUnverifiedRequester,
    getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async token=>{if(token!=='valid')throw Error('private auth');return {uid:'owner',payload};}};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest;',sandbox);
  return (token='valid')=>sandbox.handler({env:f.env,request:new Request('https://qa.jobhackai.io/api/user/delete',{
    method:'POST',headers:token?{authorization:token}:{},body:JSON.stringify({uid:'other',emailVerified:true})})});
}

test('actual request handler deletes for a signed in owner whose address is not verified, and sends no notice',async t=>{
  const password={sign_in_provider:'password'},linkedin={sign_in_provider:'oidc.linkedin.com'};
  for(const [payload,verified,live] of [
    [unverifiedClaims('password'),false,liveAccount()],
    [unverifiedClaims('oidc.linkedin.com'),false,liveAccount({providerUserInfo:[{providerId:'oidc.linkedin.com'}]})],
    [{email:'owner@example.test',email_verified:true,firebase:password},true,{}],
    [{email:'owner@example.test',firebase:linkedin},true,{}]
  ]) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.activity=live;
    const run=deleteHandler(f,payload);
    assert.equal((await run(null)).status,401);assert.equal((await run('bad')).status,401);
    assert.equal(await f.count('account_deletion_admissions'),0);
    const response=await run();assert.equal(response.status,200,JSON.stringify(payload));
    assert.equal((await response.json()).status,'complete');
    assert.equal(await f.count('users'),0);assert.equal(f.fixture.exists,false);
    assert.equal(await unverifiedMark(f),verified?0:1,'a body field cannot claim a verified address');
    assert.deepEqual(await noticeRows(f),verified?[{email:'owner@example.test',state:'pending'}]:[]);
  }
});

test('actual request handler deletes an unverified account that has no database record yet',async t=>{
  const f=setup(t);f.db.exec(MIGRATION_039);f.db.exec("DELETE FROM users WHERE auth_id='owner'");f.fixture.activity=liveAccount();
  const response=await deleteHandler(f,unverifiedClaims())();
  assert.equal(response.status,200);assert.equal((await response.json()).status,'complete');
  assert.equal(f.fixture.exists,false);assert.equal((await f.row()).phase,'complete');assert.equal((await f.row()).user_id,null);
  assert.equal(await unverifiedMark(f),1);assert.deepEqual(await noticeRows(f),[]);
});

test('actual request handler answers 503 when an unverified request cannot be marked, after the renewal stop',async t=>{
  // Migration 039 is missing: nothing is saved, so the stop finds no request.
  const f=setup(t);f.fixture.renewalStop=true;f.fixture.activity=liveAccount();
  const response=await deleteHandler(f,unverifiedClaims())();
  assert.equal(response.status,503);const body=await response.text();
  assert.ok(!/column|private|sql/i.test(body),'no database detail escapes');
  assert.ok(f.events.includes('lookup'),'the live account was confirmed first');
  assert.equal(await f.count('account_deletion_admissions'),0);assert.equal(f.fixture.exists,true);
  assert.deepEqual(f.events.filter(e=>/^stripe:(POST|DELETE)/.test(e)),[]);assert.deepEqual(await noticeRows(f),[]);
});

// Review finding: the claim alone can be stale (up to an hour) and Firebase
// lets a Google sign in take over an unverified password account (same uid,
// password unlinked). A token that says unverified is therefore checked
// against the live account, and the mark comes from that check.
test('the live account check: only the same unverified account with the token sign in method and no later revocation passes',()=>{
  const claims=unverifiedClaims();
  const account={email:'owner@example.test',emailVerified:false,providers:['password'],validSince:SIGNED_IN_AT-60};
  assert.equal(isLiveAccountStillUnverified(claims,account),true);
  assert.equal(isLiveAccountStillUnverified(claims,{...account,validSince:null}),true,'no revocation on record');
  assert.equal(isLiveAccountStillUnverified(claims,{...account,validSince:SIGNED_IN_AT}),true,'signed in at the revocation time');
  assert.equal(isLiveAccountStillUnverified({...claims,email:' Owner@Example.test '},account),true,'addresses compare trimmed and lowercased');
  assert.equal(isLiveAccountStillUnverified(unverifiedClaims('oidc.linkedin.com'),{...account,providers:['oidc.linkedin.com']}),true);
  for(const [name,payload,live] of [
    ['no account',claims,null],
    ['verified now',claims,{...account,emailVerified:true}],
    ['verified state unknown',claims,{...account,emailVerified:undefined}],
    ['another address',claims,{...account,email:'someone@example.test'}],
    ['no address on the account',claims,{...account,email:null}],
    ['password unlinked by a Google sign in',claims,{...account,providers:['google.com']}],
    ['token issued for another sign in method',unverifiedClaims('google.com'),account],
    ['no sign in method in the token',{...claims,firebase:{}},account],
    ['token predates a revocation',claims,{...account,validSince:SIGNED_IN_AT+1}],
    ['malformed revocation time',claims,{...account,validSince:'later'}],
    ['no sign in time in the token',{...claims,auth_time:undefined},account],
    ['malformed sign in time',{...claims,auth_time:String(SIGNED_IN_AT)},account],
    ['no claims',null,account]
  ]) assert.equal(isLiveAccountStillUnverified(payload,live),false,name);
});

test('Firebase addressState returns only the address, its state, sign in methods and revocation time',async t=>{
  const f=setup(t),client=await createFirebaseDeletionClient(credentials,'fixture-project');
  f.fixture.lookupReply={users:[{localId:'owner',email:'owner@example.test',emailVerified:true,passwordHash:'private-hash',
    providerUserInfo:[{providerId:'password',rawId:'private'},{providerId:'google.com'},{providerId:'password'}],validSince:'1700000000',disabled:false}]};
  assert.deepEqual(await client.addressState('owner'),{email:'owner@example.test',emailVerified:true,providers:['password','google.com'],validSince:1700000000});
  // Firebase leaves out a false or empty field.
  f.fixture.lookupReply={users:[{localId:'owner'}]};
  assert.deepEqual(await client.addressState('owner'),{email:null,emailVerified:false,providers:[],validSince:null});
  f.fixture.lookupReply={};assert.equal(await client.addressState('owner'),null);
  for(const user of [{emailVerified:'false'},{email:7},{providerUserInfo:'password'},{providerUserInfo:[{}]},{providerUserInfo:[{providerId:''}]},
    {validSince:1700000000},{validSince:'soon'},{validSince:'-1'},{validSince:'1.5'}]) {
    f.fixture.lookupReply={users:[{localId:'owner',...user}]};
    await assert.rejects(client.addressState('owner'),error=>error.message==='identity_response_invalid',JSON.stringify(user));
  }
  for(const reply of [{users:[{localId:'other'}]},{users:[{localId:'owner',tenantId:'foreign'}]}]) {
    f.fixture.lookupReply=reply;await assert.rejects(client.addressState('owner'),/identity_response_invalid/);
  }
  f.fixture.lookupReply=null;f.fixture.lookupFails=true;
  await assert.rejects(client.addressState('owner'),error=>error.message==='identity_request_unconfirmed');
  assert.equal(f.events.filter(event=>event==='identity-delete'||event.startsWith('stripe:')).length,0);
});

// What a refused or unconfirmed request leaves behind: nothing.
async function assertNothingChanged(f,label) {
  assert.equal(await f.count('account_deletion_admissions'),0,label);assert.equal(await f.count('account_deletion_jobs'),0,label);
  assert.equal(await f.count('users'),1,label);assert.equal(f.fixture.exists,true,label);
  assert.ok(!f.events.includes('identity-delete'),label);
  assert.deepEqual(f.events.filter(e=>e.startsWith('stripe:')),[],label+': no billing call');
  assert.deepEqual(await noticeRows(f),[],label);
  assert.equal(await f.count('deleted_auth_ids'),0,label);
}

test('actual request handler refuses with 401 when the live account is not the unverified account of the token, saving nothing',async t=>{
  for(const [label,payload,live] of [
    ['verified on another device since the token was issued',unverifiedClaims(),liveAccount({emailVerified:true})],
    ['a Google sign in took the account over',unverifiedClaims(),liveAccount({emailVerified:true,providerUserInfo:[{providerId:'google.com'}]})],
    ['the password was unlinked',unverifiedClaims(),liveAccount({providerUserInfo:[{providerId:'google.com'}]})],
    ['the address changed',unverifiedClaims(),liveAccount({email:'someone@example.test'})],
    ['tokens were revoked after this sign in',unverifiedClaims(),liveAccount({validSince:String(SIGNED_IN_AT+1)})],
    ['the token has no sign in time',unverifiedClaims('password',{auth_time:undefined}),liveAccount()]
  ]) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.renewalStop=true;f.fixture.activity=live;
    const response=await deleteHandler(f,payload)();
    assert.equal(response.status,401,label);
    const body=await response.json();
    assert.equal(body.code,'sign_in_again',label);assert.equal(body.ok,false);assert.match(body.error,/^Nothing was deleted\..*sign in again/i);
    assert.ok(!/owner|example\.test|password|google/i.test(JSON.stringify(body)),'no account detail escapes');
    assert.deepEqual(f.events,['lookup'],label+': one lookup and nothing else');
    await assertNothingChanged(f,label);
  }
  // No account any more.
  const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.exists=false;
  const response=await deleteHandler(f,unverifiedClaims())();
  assert.equal(response.status,401);assert.equal((await response.json()).code,'sign_in_again');
  assert.equal(await f.count('account_deletion_admissions'),0);assert.deepEqual(f.events,['lookup']);
});

test('actual request handler answers 503 and saves nothing when the live account cannot be read',async t=>{
  const cases=[
    ['the lookup fails',f=>{f.fixture.lookupFails=true;}],
    ['the lookup times out',f=>{f.stub.restore();const timeout=stubStripeFetch([{match:'oauth2.googleapis.com/token',reply:()=>({json:{access_token:'fixture-token'}})},
      {match:'accounts:lookup',reply:()=>{f.events.push('lookup');throw new DOMException('The operation timed out.','TimeoutError');}}]);t.after(()=>timeout.restore());}],
    ['the lookup answer is malformed',f=>{f.fixture.activity=liveAccount({validSince:'soon'});}],
    ['the lookup names another account',f=>{f.fixture.lookupReply={users:[{localId:'other',email:'owner@example.test'}]};}],
    ['the Admin credentials are refused',f=>{f.stub.restore();const refused=stubStripeFetch([{match:'oauth2.googleapis.com/token',reply:()=>({status:400,json:{error:'invalid_grant'}})}]);t.after(()=>refused.restore());}],
    ['the Admin credentials are missing',f=>{delete f.env.FIREBASE_SERVICE_ACCOUNT_JSON;}]
  ];
  for(const [label,arrange] of cases) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.renewalStop=true;f.fixture.activity=liveAccount();arrange(f);
    const response=await deleteHandler(f,unverifiedClaims())();
    assert.equal(response.status,503,label);
    const body=await response.json();
    assert.equal(body.code,'sign_in_check_unavailable',label);assert.match(body.error,/^Nothing was deleted\./);
    assert.ok(!/private|grant|timed out|identity_/i.test(JSON.stringify(body)),'no provider detail escapes');
    await assertNothingChanged(f,label);
  }
});

// Second review: a press repeated after the account is already gone (the
// answer of a completed deletion was lost, or its cleanup stopped part way)
// can only send the cached unverified token. The saved request goes on as
// before and keeps its own mark; no false "Nothing was deleted".
test('a press repeated once the account is gone continues the saved request and keeps its mark',async t=>{
  const verifiedClaims={email:'owner@example.test',email_verified:true,firebase:{sign_in_provider:'password'},auth_time:SIGNED_IN_AT};
  for(const [label,first,stopCleanup,mark,notices] of [
    ['an unverified deletion that completed',unverifiedClaims(),false,1,[]],
    ['an unverified deletion whose cleanup stopped after sign in was removed',unverifiedClaims(),true,1,[]],
    ['a verified deletion whose cleanup stopped after sign in was removed',verifiedClaims,true,0,[{email:'owner@example.test',state:'pending'}]]
  ]) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.activity=liveAccount();
    const remove=f.kv.delete;if(stopCleanup)f.kv.delete=async()=>{throw Error('private KV diagnostic');};
    const answer=await deleteHandler(f,first)();const body=await answer.json();
    assert.equal(body.identityRemoved,true,label);assert.equal(f.fixture.exists,false,label);
    if(stopCleanup){assert.equal(answer.status,202,label);assert.equal(body.code,'cleanup_pending',label);assert.equal((await f.row()).phase,'identity_removed',label);}
    else assert.equal(answer.status,200,label);
    f.kv.delete=remove;
    const deletes=f.events.filter(e=>e==='identity-delete').length;
    const again=await deleteHandler(f,unverifiedClaims())();
    assert.equal(again.status,200,label);assert.equal((await again.json()).status,'complete',label);
    assert.equal(f.events.filter(e=>e==='identity-delete').length,deletes,label+': sign in is not removed twice');
    assert.equal((await f.row()).phase,'complete',label);assert.equal(await f.count('users'),0,label);
    assert.equal(await unverifiedMark(f),mark,label+': the saved request keeps its own mark');
    assert.deepEqual(await noticeRows(f),notices,label);
  }
});

test('a refused press still reasserts the renewal stop of a request saved earlier, and saves nothing new',async t=>{
  for(const [label,arrange,status] of [
    ['the address was verified on another device since',f=>{f.fixture.activity=liveAccount({emailVerified:true});},401],
    ['the live account cannot be read',f=>{f.fixture.lookupFails=true;},503]
  ]) {
    // The first press is saved and held behind earlier work, with renewal off.
    const f=setup(t);f.db.exec(MIGRATION_039);await admitAccountOperation(f.env,'owner','billing');
    f.fixture.renewalStop=true;f.fixture.activity=liveAccount();
    const first=await deleteHandler(f,unverifiedClaims())();
    assert.equal(first.status,202,label);assert.equal(f.fixture.sub.cancel_at_period_end,true,label);
    // Renewal was turned back on outside the app; the next press is refused.
    f.fixture.sub.cancel_at_period_end=false;arrange(f);
    const refused=await deleteHandler(f,unverifiedClaims())();
    assert.equal(refused.status,status,label);
    assert.equal(f.fixture.sub.cancel_at_period_end,true,label+': the stop was reasserted');
    assert.equal(await f.count('account_deletion_admissions'),1,label);assert.equal(await f.count('account_deletion_jobs'),0,label);
    assert.equal(f.fixture.exists,true,label);assert.equal(f.fixture.sub.status,'active',label);
  }
});

test('a token that says verified is taken as before: no lookup, and the request is not marked',async t=>{
  for(const payload of [{email:'owner@example.test',email_verified:true,firebase:{sign_in_provider:'password'},auth_time:SIGNED_IN_AT},
    {email:'owner@example.test',firebase:{sign_in_provider:'oidc.linkedin.com'}}]) {
    const f=setup(t);f.db.exec(MIGRATION_039);
    const seen=[];
    const response=await deleteHandler(f,payload,{process:async(env,options)=>{seen.push(options.emailVerified);
      return {ok:true,status:'complete',reference:'fixture-reference',identityRemoved:true,message:'done'};}})();
    assert.equal(response.status,200);assert.deepEqual(seen,[true]);
    assert.deepEqual(f.stub.calls.map(call=>call.url),[],'no Firebase or other request');
  }
  // With the real deletion, the only lookups are the deletion's own.
  const counted=[];
  for(const payload of [{email:'owner@example.test',email_verified:true,firebase:{sign_in_provider:'password'}},unverifiedClaims()]) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.fixture.activity=liveAccount();
    assert.equal((await deleteHandler(f,payload)()).status,200);
    counted.push(f.events.filter(e=>e==='lookup').length);
  }
  assert.equal(counted[1],counted[0]+1,'exactly one extra lookup, for the unverified token only');
});

// Review finding: deleting an unverified account must not take the free
// trial away from whoever really owns that address. Its tombstone keeps the
// address hash only when the account used a trial or paid.
test('an unverified deletion leaves the address free for a trial unless the account used one or paid',async t=>{
  const laterAccount=f=>isTrialEligible(f.env,'later-account','owner@example.test');
  const tombstone=f=>f.db.prepare("SELECT email FROM deleted_auth_ids WHERE auth_id='owner'").first('email');
  const hash=await tombstoneEmailHash('owner@example.test');
  for(const [label,verified,arrange,keeps] of [
    ['unverified, no trial and no payment',false,()=>{},false],
    ['unverified, a trial was used',false,f=>f.db.exec("UPDATE users SET trial_ends_at='2026-12-01T00:00:00Z'"),true],
    ['unverified, paid before',false,f=>f.db.exec('UPDATE users SET has_ever_paid=1'),true],
    ['unverified, a Stripe customer on record',false,f=>f.db.exec("UPDATE users SET stripe_customer_id='cus_owner'"),true],
    ['unverified, a subscription on record',false,f=>f.db.exec("UPDATE users SET stripe_subscription_id='sub_owner',plan='trial',subscription_status='trialing'"),true],
    ['unverified, a Stripe customer cached only',false,f=>f.kv.put('cusByUid:owner','cus_owner'),true],
    ['verified, no trial and no payment',true,()=>{},true]
  ]) {
    const f=setup(t);f.db.exec(MIGRATION_039);f.db.exec('UPDATE users SET stripe_customer_id=NULL');await arrange(f);
    assert.equal(await laterAccount(f),true,label+': eligible before');
    assert.equal((await requestAs(f,verified)).status,'complete',label);
    assert.equal(await f.count('deleted_auth_ids'),1,label+': the uid tombstone is always written');
    assert.equal(await tombstone(f),keeps?hash:null,label);
    assert.equal(await laterAccount(f),!keeps,label+': a later account with that address');
  }
});

test('a bounded wait does not wait for an operation whose outcome is uncertain',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');
  await settleAccountOperation(f.env,claim,'uncertain');
  const started=Date.now();
  const result=await processAccountDeletion(f.env,{uid:'owner',email:'owner@example.test',requestedByUser:true,waitForOperationsMs:15000});
  assert.ok(Date.now()-started<3000,'answers at once');
  assert.equal(result.status,'pending');assert.equal(result.code,'operations_need_review');assert.equal(result.identityRemoved,false);
  assert.equal(f.stub.calls.length,0);assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(await f.count('users'),1);
  assert.equal((await f.run()).code,'waiting_for_operations','callers that do not wait keep the earlier answer');
});

const stripeWrites=f=>f.events.filter(e=>e.startsWith('stripe:POST')||e.startsWith('stripe:DELETE'));
async function savedRequest(t,{state='uncertain'}={}) {
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');
  if(state!=='active')await settleAccountOperation(f.env,claim,state);
  assert.equal((await f.run()).code,'waiting_for_operations');f.fixture.renewalStop=true;
  return f;
}
const stop=f=>stopRenewalsForPendingDeletion(f.env,{uid:'owner',email:'owner@example.test'});

test('a saved request held by an uncertain operation stops renewals once, without cancelling or erasing',async t=>{
  const f=await savedRequest(t);
  assert.equal(await stop(f),'stopped');assert.equal(f.fixture.sub.cancel_at_period_end,true);assert.equal(f.fixture.sub.status,'active');
  assert.deepEqual(stripeWrites(f),['stripe:POST:/v1/subscriptions/sub_owner']);
  assert.equal(await stop(f),'stopped','a repeat confirms the stop');assert.equal(stripeWrites(f).length,1,'and writes nothing more');
  assert.equal(await f.count('users'),1);assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(f.fixture.exists,true);
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE state='uncertain'").first('n'),1,'the uncertain operation stays held');
  assert.equal((await f.run()).code,'waiting_for_operations','deletion itself still waits');
});

const handlerFor=(f,{wait=50}={})=>{
  const source=readFileSync(new URL('../../api/user/delete.js',import.meta.url),'utf8');
  const sandbox={Response,Promise,processAccountDeletion:(env,options)=>f.process?f.process(env,options):processAccountDeletion(env,options),
    stopRenewalsForPendingDeletion,isTokenAddressVerified,getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async()=>({uid:'owner',payload:{email:'owner@example.test',email_verified:true}})};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function').replace('const OPERATIONS_WAIT_MS=8000','const OPERATIONS_WAIT_MS='+wait)+'\nglobalThis.handler=onRequest;',sandbox);
  return ()=>sandbox.handler({env:f.env,request:new Request('https://qa.jobhackai.io/api/user/delete',{method:'POST',headers:{authorization:'valid'}})});
};

test('the first request stops renewals even while earlier work is seconds old, with no later request or billing event',async t=>{
  // An operation was cut off moments ago. The owner presses Delete once, the
  // request is saved and held, and the page is closed. Nothing else happens:
  // no status check, no billing event, no cleaner run.
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  assert.equal(await f.count('account_deletion_admissions'),0,'no request exists before this press');
  const answer=await handlerFor(f)();const body=await answer.json();
  assert.equal(answer.status,202);assert.equal(body.code,'waiting_for_operations');assert.equal(body.renewals,'stopped');
  assert.match(body.message,/renewal has been turned off/i);
  // The state left behind with no further call of any kind.
  assert.equal(f.fixture.sub.cancel_at_period_end,true,'the subscription is set not to renew');assert.equal(f.fixture.sub.status,'active');
  assert.deepEqual(stripeWrites(f),['stripe:POST:/v1/subscriptions/sub_owner'],'one write: no cancellation, no checkout change');
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE state='active'").first('n'),1,'the held operation is not released');
  assert.equal(await f.count('users'),1);assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(f.fixture.exists,true);
});

test('renewal is already off when the destructive run begins, with no earlier activity at all',async t=>{
  // An ordinary deletion: nothing is held. The run that follows may be cut
  // off before it cancels anything, so the stop must already be in place.
  const f=setup(t);f.fixture.renewalStop='first';
  let atRunStart=null;
  // Reads made by the stop itself also pass here; the run is the first call
  // made while a deletion run holds its token.
  f.fixture.billingWait=async()=>{if(atRunStart===null && (await f.row())?.execution_token)atRunStart={stopped:f.fixture.sub.cancel_at_period_end===true,
    status:f.fixture.sub.status,token:true,writes:stripeWrites(f).slice()};};
  const answer=await handlerFor(f)();const body=await answer.json();
  assert.deepEqual(atRunStart,{stopped:true,status:'active',token:true,writes:['stripe:POST:/v1/subscriptions/sub_owner']},
    'the first billing call of the run already finds renewal off');
  assert.equal(answer.status,200);assert.equal(body.status,'complete');assert.equal(body.renewals,undefined);
  assert.equal(f.fixture.sub.status,'canceled','the run then cancels as before');assert.equal(await f.count('users'),0);
  // The same run killed at its first billing call, never to be retried.
  const g=setup(t);g.fixture.renewalStop='first';
  g.fixture.billingWait=async()=>{if((await g.row())?.execution_token)await new Promise(()=>{});};
  const never=handlerFor(g)();
  await new Promise(resolve=>{const poll=async()=>((await g.row())?.execution_token?resolve():setTimeout(poll,20));poll();});
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(g.fixture.sub.cancel_at_period_end,true,'renewal is off although the run never returns');
  assert.equal(g.fixture.sub.status,'active');assert.equal(await g.count('users'),1);assert.equal(g.fixture.exists,true);
  void never;
});

test('the renewal stop precedes the wait and survives a deletion that fails after the request is saved',async t=>{
  // The stop is in place before the wait begins, so an invocation that ends
  // during the wait or in the run after it cannot leave renewal on.
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  let duringWait=null;
  f.process=async(env,options)=>{
    const original=options.afterAdmission;
    return processAccountDeletion(env,{...options,afterAdmission:async()=>{await original();duringWait=f.fixture.sub.cancel_at_period_end===true;}});
  };
  const answer=await handlerFor(f)();
  assert.equal(answer.status,202);assert.equal(duringWait,true,'renewal is already off when the wait starts');
  assert.equal((await answer.json()).renewals,'stopped');assert.equal(stripeWrites(f).length,1,'the stop is not repeated for the answer');
  // The deletion fails right after saving the request, before the stop ran.
  const g=setup(t);await admitAccountOperation(g.env,'owner','billing');g.fixture.renewalStop=true;
  g.process=async(env,options)=>{await processAccountDeletion(env,{...options,afterAdmission:null});throw Error('private: failure after the request was saved');};
  const failed=await handlerFor(g)();assert.equal(failed.status,503);assert.ok(!(await failed.text()).includes('private'));
  assert.equal(g.fixture.sub.cancel_at_period_end,true,'renewal is off although the request answered with an error');
  assert.deepEqual(stripeWrites(g),['stripe:POST:/v1/subscriptions/sub_owner']);
  // A failure with no saved request changes nothing in billing.
  const h=setup(t);h.fixture.renewalStop=true;h.process=async()=>{throw Error('private: failure before anything was saved');};
  assert.equal((await handlerFor(h)()).status,503);assert.equal(h.stub.calls.length,0);
  // The hook is the owner's only: no other caller can pass one.
  await assert.rejects(processAccountDeletion(h.env,{uid:'owner',afterAdmission:async()=>{}}),/deletion_request_invalid/);
});

test('a late writer cannot undo the renewal stop: the next billing event for the held account reasserts it',async t=>{
  // The earlier operation is still unfinished long after the cutoff. Its age
  // proves nothing: it resumes after the scan, turns renewal back on, and an
  // owned checkout that was already open completes into a new subscription.
  const f=await savedRequest(t,{state:'active'});
  f.fixture.checkouts=[{id:'cs_test_open',customer:'cus_owner',status:'open',mode:'subscription',payment_status:'unpaid',metadata:{firebaseUid:'owner',environment:'qa'}}];
  // The request closes an open checkout of the owner at once (owner decision O10).
  assert.equal(await stop(f),'stopped_checkout_closed','an open checkout is closed and the owner is told');
  assert.equal(f.fixture.checkouts[0].status,'expired');
  // Suppose it had completed first, in a race with the request.
  f.fixture.sub.cancel_at_period_end=false;
  f.fixture.lateSubs=[{id:'sub_late',customer:'cus_owner',status:'active',metadata:{firebaseUid:'owner',environment:'qa'}}];
  f.fixture.checkouts[0].status='complete';f.fixture.checkouts[0].payment_status='paid';
  // The fenced webhook for the late subscription is what makes the stop last.
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:false,renewals:'stopped'});
  assert.equal(f.fixture.sub.cancel_at_period_end,true);assert.equal(f.fixture.lateSubs[0].cancel_at_period_end,true,'the late subscription cannot keep renewing');
  assert.equal(f.fixture.lateSubs[0].status,'active','it is not cancelled, only set not to renew');
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE state='active'").first('n'),1,'the held operation is not released');
  assert.equal(await f.count('users'),1);assert.equal(await f.count('account_deletion_jobs'),0);assert.equal(f.fixture.exists,true);
  // A reassertion that cannot be confirmed asks Stripe to deliver again.
  f.fixture.lateSubs.push({id:'sub_later',customer:'cus_owner',status:'active',metadata:{firebaseUid:'owner',environment:'qa'}});
  f.fixture.renewalFails=true;
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:true,renewals:'unconfirmed'});
  f.fixture.renewalFails=false;
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:false,renewals:'stopped'});
  assert.equal(f.fixture.lateSubs[1].cancel_at_period_end,true);
  // An account with no held request stays an ordinary no-op.
  const g=setup(t);g.fixture.renewalStop=true;
  assert.deepEqual(await reassertRenewalStopForWebhook(g.env,'owner'),{retry:false,renewals:'not_applicable'});assert.equal(g.stub.calls.length,0);
  const source=readFileSync(new URL('../../api/stripe-webhook.js',import.meta.url),'utf8');
  assert.equal(source.split("return noop('account_deletion_pending_or_deleted')").length-1,0,'every fenced webhook path reasserts the stop');
  assert.equal(source.split('return fencedByDeletion(env, uid)').length-1,4);
  // A completed checkout first settles a payment made after the request (O10).
  assert.equal(source.split('return late || fencedByDeletion(env, uid)').length-1,1);
});

test('a deletion run marked as at work never puts the renewal stop off',async t=>{
  const running="INSERT INTO account_deletion_jobs(id,auth_id,email,phase,kv_keys_json,execution_token,execution_started_at) VALUES('job-run','owner','owner@example.test','prepared','[]','run',datetime('now'))";
  // A run only starts once every earlier operation has finished.
  const finish="UPDATE account_operation_claims SET state='finished';";
  // The run was killed a moment ago, before it settled billing; its token is
  // fresh and nothing will ever retry it. The stop is applied at once, by the
  // owner's request and by a billing event alike.
  const d=await savedRequest(t);d.db.exec(finish+running);
  assert.equal(await stop(d),'stopped');assert.equal(d.fixture.sub.cancel_at_period_end,true);
  assert.deepEqual(stripeWrites(d),['stripe:POST:/v1/subscriptions/sub_owner']);
  const e=await savedRequest(t);e.db.exec(finish+running);
  assert.deepEqual(await reassertRenewalStopForWebhook(e.env,'owner'),{retry:false,renewals:'stopped'});assert.equal(e.fixture.sub.cancel_at_period_end,true);
  for(const f of [d,e]) {
    assert.equal(await f.db.prepare("SELECT execution_token FROM account_deletion_jobs").first('execution_token'),'run','the dead run is not taken over or cleared');
    assert.equal(await f.count('users'),1);assert.equal(f.fixture.exists,true);
  }
  // An ordinary deletion whose run already cancelled the subscription: the
  // event finds nothing to stop and writes nothing.
  const n=await savedRequest(t);n.db.exec(finish+running);n.fixture.sub.status='canceled';
  assert.deepEqual(await reassertRenewalStopForWebhook(n.env,'owner'),{retry:false,renewals:'none'});assert.equal(stripeWrites(n).length,0);
  // Once billing is verified the event is a plain no-op with no billing call.
  n.db.exec("UPDATE account_deletion_jobs SET phase='billing_verified'");const calls=n.stub.calls.length;
  assert.deepEqual(await reassertRenewalStopForWebhook(n.env,'owner'),{retry:false,renewals:'not_applicable'});assert.equal(n.stub.calls.length,calls);
});

test('only a cancellation at or before the next billing boundary counts as renewal already stopped',async t=>{
  const day=86400,now=Math.floor(Date.now()/1000);
  const cases=[
    ['a cancellation dated two periods out still renews',{current_period_end:now+30*day,cancel_at:now+90*day},'written'],
    ['the same with the period on the item',{items:{data:[{current_period_end:now+30*day}]},cancel_at:now+90*day},'written'],
    ['a cancellation exactly at the boundary',{current_period_end:now+30*day,cancel_at:now+30*day},'kept'],
    ['an earlier cancellation is preserved',{items:{data:[{current_period_end:now+30*day}]},cancel_at:now+10*day},'kept'],
    ['several items: the earliest boundary decides',{items:{data:[{current_period_end:now+30*day},{current_period_end:now+365*day}]},cancel_at:now+60*day},'written'],
    ['no period data: a cancellation date proves nothing and is not overwritten',{cancel_at:now+10*day},'unverifiable'],
    ['an item without a period is incomplete data',{items:{data:[{current_period_end:now+30*day},{}]},cancel_at:now+10*day},'unverifiable'],
    ['a truncated item list is incomplete data',{items:{data:[{current_period_end:now+30*day}],has_more:true},cancel_at:now+10*day},'unverifiable'],
    ['a malformed cancellation date',{current_period_end:now+30*day,cancel_at:'soon'},'unverifiable'],
    ['no period data and no cancellation',{},'written'],
  ];
  for(const [name,fields,expect] of cases) {
    const f=await savedRequest(t);Object.assign(f.fixture.sub,{cancel_at_period_end:false},fields);
    const result=await stop(f),writes=stripeWrites(f);
    if(expect==='written'){assert.equal(result,'stopped',name);assert.deepEqual(writes,['stripe:POST:/v1/subscriptions/sub_owner'],name);assert.equal(f.fixture.sub.cancel_at_period_end,true,name);}
    else {assert.equal(result,expect==='kept'?'stopped':'unverifiable',name);assert.equal(writes.length,0,name);assert.equal(f.fixture.sub.cancel_at_period_end,false,name);}
  }
  // A write that Stripe answers with only a later cancellation date is not a stop.
  const late=await savedRequest(t);Object.assign(late.fixture.sub,{current_period_end:now+30*day});
  late.fixture.writeLeaves={cancel_at_period_end:false,cancel_at:now+90*day};
  assert.equal(await stop(late),'unconfirmed');
});

test('what cannot be proven or is merely open is reported exactly, never as a stop',async t=>{
  const live={id:'sub_legacy',customer:'cus_legacy',status:'active',metadata:{}};
  // A customer sharing the email with no owner stamp and a live subscription:
  // never written, but the owner is not told that renewal is off.
  const a=await savedRequest(t);a.fixture.extraCustomers=[{id:'cus_legacy',metadata:{}}];a.fixture.otherSubs={cus_legacy:[live]};
  assert.equal(await stop(a),'unverifiable');assert.deepEqual(stripeWrites(a),['stripe:POST:/v1/subscriptions/sub_owner'],'only the owned subscription is written');
  assert.deepEqual(await reassertRenewalStopForWebhook(a.env,'owner'),{retry:false,renewals:'unverifiable'},'no endless redelivery for what a retry cannot settle');
  // The same customer with nothing renewing, or stamped with another account, changes nothing.
  const b=await savedRequest(t);b.fixture.extraCustomers=[{id:'cus_legacy',metadata:{}},{id:'cus_other',metadata:{firebaseUid:'someone-else'}}];
  b.fixture.otherSubs={cus_legacy:[{...live,status:'canceled'}],cus_other:[{...live,id:'sub_other',customer:'cus_other'}]};
  assert.equal(await stop(b),'stopped');
  // An open checkout with nothing to stop is not called a stop; one of another
  // account or environment is not this account's to report.
  const c=await savedRequest(t);c.fixture.sub.status='canceled';
  c.fixture.checkouts=[{id:'cs_test_open',customer:'cus_owner',status:'open',mode:'subscription',payment_status:'unpaid',metadata:{firebaseUid:'owner',environment:'qa'}}];
  // An open checkout that cannot be closed is reported as open, and the next
  // billing event tries again; once closed it is reported as closed.
  c.fixture.expireFails=true;
  assert.equal(await stop(c),'checkout_open');assert.equal(c.fixture.checkouts[0].status,'open');
  assert.deepEqual(await reassertRenewalStopForWebhook(c.env,'owner'),{retry:true,renewals:'checkout_open'});
  c.fixture.expireFails=false;
  assert.equal(await stop(c),'checkout_closed');assert.equal(c.fixture.checkouts[0].status,'expired');
  // A pack checkout is closed the same way.
  c.fixture.checkouts[0]={...c.fixture.checkouts[0],mode:'payment',status:'open'};
  assert.equal(await stop(c),'checkout_closed');assert.equal(c.fixture.checkouts[0].status,'expired');
  assert.deepEqual(stripeWrites(c),Array(4).fill('stripe:POST:/v1/checkout/sessions/cs_test_open/expire'),'only the owner\'s checkout is written');
  // A checkout paid in the moment before it could be closed is not called
  // closed (its billing event refunds it) and is not tried again.
  const race=await savedRequest(t);race.fixture.sub.status='canceled';race.fixture.completeOnExpire=true;
  race.fixture.checkouts=[{id:'cs_test_open',customer:'cus_owner',status:'open',mode:'payment',payment_status:'unpaid',metadata:{firebaseUid:'owner',environment:'qa'}}];
  assert.equal(await stop(race),'none');assert.equal(race.fixture.checkouts[0].status,'complete');
  for (const [metadata,over] of [[{firebaseUid:'owner',environment:'dev'}],[{firebaseUid:'someone-else',environment:'qa'}],[{environment:'qa'}],
    [{firebaseUid:'owner',environment:'qa'},{customer:'cus_other'}],[{firebaseUid:'owner',environment:'qa'},{mode:'setup'}],
    [{firebaseUid:'owner',environment:'qa'},{client_reference_id:'someone-else'}]]) {
    const before=stripeWrites(c).length;
    c.fixture.checkouts[0]={...c.fixture.checkouts[0],customer:'cus_owner',mode:'subscription',client_reference_id:null,status:'open',metadata,...over};
    assert.equal(await stop(c),'none');assert.equal(stripeWrites(c).length,before,'another account\'s or environment\'s checkout is left alone');
  }
  // An outage is not a schedule refusal: the scheduled change is kept.
  const d=await savedRequest(t);d.fixture.sub.schedule='sub_sched_owner';d.fixture.writeFails=true;
  assert.equal(await stop(d),'unconfirmed');assert.equal(d.fixture.sub.schedule,'sub_sched_owner');
  assert.ok(!d.events.some(e=>e.includes('/release')),'no release without a refusal');
});

test('stopping renewals releases a scheduled plan change first and reports what it cannot confirm',async t=>{
  const f=await savedRequest(t);f.fixture.sub.schedule='sub_sched_owner';
  assert.equal(await stop(f),'stopped');
  assert.deepEqual(stripeWrites(f),['stripe:POST:/v1/subscriptions/sub_owner','stripe:POST:/v1/subscription_schedules/sub_sched_owner/release','stripe:POST:/v1/subscriptions/sub_owner']);
  const g=await savedRequest(t);g.fixture.renewalFails=true;
  assert.equal(await stop(g),'unconfirmed');assert.equal(g.fixture.sub.cancel_at_period_end,undefined);
  const h=await savedRequest(t);h.fixture.sub.status='canceled';
  assert.equal(await stop(h),'none');assert.equal(stripeWrites(h).length,0);
});

test('renewals are never touched for another owner, an automatic cleanup, an unsaved request or verified billing',async t=>{
  const a=await savedRequest(t);a.fixture.customerOwner='someone-else';
  assert.equal(await stop(a),'unverifiable');assert.equal(stripeWrites(a).length,0,'a customer owned by another account is never written');
  const b=await savedRequest(t);b.fixture.sub.metadata.firebaseUid='someone-else';
  assert.equal(await stop(b),'unverifiable');assert.equal(stripeWrites(b).length,0);
  const c=await savedRequest(t);c.db.exec("INSERT INTO users(id,auth_id,email,stripe_subscription_id) VALUES(2,'other','other@example.test','sub_owner')");
  assert.equal(await stop(c),'unverifiable');assert.equal(stripeWrites(c).length,0,'a subscription recorded on another account is never written');
  const d=setup(t);d.fixture.renewalStop=true;
  assert.equal(await stop(d),'not_applicable');assert.equal(d.stub.calls.length,0,'no saved request, no billing call');
  const e=setup(t);await seedInactive(e);e.fixture.sub.status='active';e.fixture.renewalStop=true;
  assert.equal(await stop(e),'not_applicable');assert.equal(e.stub.calls.length,0,'automatic cleanup never changes billing');
  const g=await savedRequest(t);
  g.db.exec("INSERT INTO account_deletion_jobs(id,auth_id,email,phase,kv_keys_json) VALUES('job-fixture','owner','owner@example.test','billing_verified','[]')");
  assert.equal(await stop(g),'not_applicable');assert.equal(g.stub.calls.length,0,'billing already verified');
  await assert.rejects(stopRenewalsForPendingDeletion(g.env,{uid:''}),/deletion_identity_invalid/);
});

test('actual request handler stops renewals for a held request and says so, for the verified caller only',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');await settleAccountOperation(f.env,claim,'uncertain');
  f.fixture.renewalStop=true;
  const source=readFileSync(new URL('../../api/user/delete.js',import.meta.url),'utf8');
  const sandbox={Response,Promise,processAccountDeletion,stopRenewalsForPendingDeletion,isTokenAddressVerified,getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async()=>({uid:'owner',payload:{email:'owner@example.test',email_verified:true}})};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest;',sandbox);
  const run=()=>sandbox.handler({env:f.env,request:new Request('https://qa.jobhackai.io/api/user/delete',{
    method:'POST',headers:{authorization:'valid'},body:JSON.stringify({uid:'other',customer:'cus_other'})})});
  const first=await run();assert.equal(first.status,202);const body=await first.json();
  assert.equal(body.code,'operations_need_review');assert.equal(body.renewals,'stopped');assert.match(body.message,/renewal has been turned off/i);
  assert.match(body.message,/privacy@jobhackai\.io/);
  assert.equal((await (await run()).json()).renewals,'stopped');assert.equal(stripeWrites(f).length,1);
  f.fixture.renewalFails=true;f.fixture.sub.cancel_at_period_end=false;
  const failed=await (await run()).json();assert.equal(failed.renewals,'unconfirmed');assert.match(failed.message,/could not confirm/i);assert.ok(!/has been turned off/i.test(failed.message));
  assert.ok(!JSON.stringify(failed).includes('private'));
});

test('actual request handler waits for an earlier operation, holds the invocation and answers complete',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','billing');
  const source=readFileSync(new URL('../../api/user/delete.js',import.meta.url),'utf8');
  const sandbox={Response,Promise,processAccountDeletion,stopRenewalsForPendingDeletion,isTokenAddressVerified,getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async()=>({uid:'owner',payload:{email:'owner@example.test',email_verified:true}})};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest;',sandbox);
  const holds=[];let held=0;
  const context={env:f.env,waitUntil(p){held++;holds.push(Promise.resolve(p).then(()=>{held--;}));},
    request:new Request('https://qa.jobhackai.io/api/user/delete',{method:'POST',headers:{authorization:'valid'}})};
  let heldWhileWaiting=null;const polled=finishAfterFirstPoll(t,f,claim,()=>{heldWhileWaiting=held;});
  const response=await sandbox.handler(context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(holds.length,1);assert.equal(held,0,'the hold is released with the answer');
  assert.ok(polled());assert.equal(heldWhileWaiting,1,'the invocation is held while waiting');
  assert.equal(response.status,200);assert.equal((await response.json()).status,'complete');
  assert.equal(await f.count('users'),0);
});

// The dialog and its request live in one shared script, loaded by account
// settings and by the verify email page. The tests run the actual file.
const DIALOG_SCRIPT=readFileSync(new URL('../../../../js/account-deletion-dialog-v1.js',import.meta.url),'utf8');
function deletionUi(sandbox) {
  vm.createContext(sandbox);vm.runInContext(DIALOG_SCRIPT,sandbox);
  return sandbox.window.JobHackAIAccountDeletion;
}

test('account settings opens the shared deletion dialog with its own defaults and keeps no copy',()=>{
  const html=readFileSync(new URL('../../../../account-setting.html',import.meta.url),'utf8');
  assert.match(html,/<script src="js\/account-deletion-dialog-v1\.js"><\/script>/);
  assert.match(html,/window\.JobHackAIAccountDeletion\.open\(\);/);
  for(const copied of ['delete-modal-confirm','/api/user/delete','Check Deletion Status'])assert.ok(!html.includes(copied),copied);
  // A new file name, never an address an earlier release used.
  assert.ok(!/account-deletion-dialog-v1\.js\?/.test(html));
});

test('actual account UI keeps trying by itself while earlier activity finishes, then completes',async()=>{
  const make=replies=>{
    const alerts=[],calls=[],texts=[],state={now:0,text:''};
    const button={get textContent(){return state.text;},set textContent(v){state.text=v;texts.push(v);}};
    const sandbox={alert:text=>alerts.push(text),console:{error(){}},Date:{now:()=>state.now},
      setTimeout:(fn,ms)=>{state.now+=ms;fn();},
      localStorage:{clear:()=>calls.push('clear')},window:{location:{href:'unchanged'},FirebaseAuthManager:{
        getCurrentUser:()=>({getIdToken:async()=>'fixture'}),signOut:async()=>calls.push('signout')}},
      fetch:async()=>{calls.push('fetch');state.now+=1000;const r=replies.length>1?replies.shift():replies[0];
        return Response.json(r,{status:r.status==='pending'?202:200});}};
    const ui=deletionUi(sandbox);
    return {alerts,calls,texts,button,sandbox,state,click:()=>ui.requestDeletion(button)};
  };
  const waiting={status:'pending',code:'waiting_for_operations',identityRemoved:false,message:'Saved and waiting',reference:'fixture-reference'};
  const a=make([waiting,waiting,{status:'complete',identityRemoved:true}]);
  await a.click();
  assert.equal(a.calls.filter(x=>x==='fetch').length,3);assert.equal(a.alerts.length,0,'no dead end dialog while it keeps trying');
  assert.equal(a.calls.filter(x=>x==='signout').length,1);assert.equal(a.sandbox.window.location.href,'index.html');
  assert.ok(a.texts.some(x=>/finishing/i.test(x)),'progress is visible');
  const b=make([waiting]);
  await b.click();
  const tries=b.calls.filter(x=>x==='fetch').length;
  assert.ok(tries>=2 && tries<=40,'retries are bounded: '+tries);assert.ok(b.state.now<=150000,'gives up within the limit');
  assert.equal(b.alerts.length,1);assert.match(b.alerts[0],/fixture-reference/);
  assert.equal(b.button.textContent,'Check Deletion Status');assert.equal(b.calls.filter(x=>x==='signout').length,0);
  assert.equal(b.sandbox.window.location.href,'unchanged');
  const d=make([waiting,{status:'error'}]);
  d.sandbox.fetch=(inner=>async()=>{const r=await inner();return d.calls.filter(x=>x==='fetch').length>1?Response.json({error:'private'},{status:503}):r;})(d.sandbox.fetch);
  await d.click();
  assert.equal(d.alerts.length,1);assert.match(d.alerts[0],/Saved and waiting/);assert.match(d.alerts[0],/fixture-reference/);
  assert.equal(d.button.textContent,'Check Deletion Status','a later failure still shows the saved request');
  const c=make([{status:'pending',code:'execution_in_progress',identityRemoved:false,message:'Review',reference:'fixture-reference'}]);
  await c.click();
  assert.equal(c.calls.filter(x=>x==='fetch').length,1,'other pending reasons are not retried');assert.equal(c.alerts.length,1);
});

test('actual account UI preserves pending sign-in and never labels unfinished cleanup deleted',async()=>{
  for(const [status,removed,signouts] of [['pending',false,0],['pending',null,0],['pending',true,1],['complete',true,1]]) {
    const alerts=[],calls=[],button={},sandbox={alert:text=>alerts.push(text),console:{error(){}},
      localStorage:{clear:()=>calls.push('clear')},window:{location:{href:'unchanged'},FirebaseAuthManager:{
        getCurrentUser:()=>({getIdToken:async()=> 'fixture'}),signOut:async()=>calls.push('signout')}},
      fetch:async()=>Response.json({status,identityRemoved:removed,message:'Pending cleanup',reference:'fixture-reference'},{status:status==='pending'?202:200})};
    await deletionUi(sandbox).requestDeletion(button);assert.equal(calls.filter(x=>x==='signout').length,signouts);
    if(status==='pending') {assert.equal(alerts.length,1);assert.match(alerts[0],/fixture-reference/);}
    if(!signouts){assert.equal(button.textContent,'Check Deletion Status');assert.equal(sandbox.window.location.href,'unchanged');}
    else {assert.deepEqual(calls,['signout','clear']);assert.equal(sandbox.window.location.href,'index.html');}
  }
});

test('the verify page runs the same request with its own sign in and its own completion',async()=>{
  for(const [status,removed,done] of [['complete',true,1],['pending',true,0],['pending',false,0]]) {
    const alerts=[],calls=[],button={},requests=[];
    const sandbox={alert:text=>alerts.push(text),console:{error(){}},localStorage:{clear:()=>calls.push('clear')},
      // The page passes its own auth module; the global one is not used.
      window:{location:{href:'unchanged'},FirebaseAuthManager:{getCurrentUser:()=>{throw Error('global auth used');}}},
      fetch:async(url,init)=>{requests.push([url,init.method,init.headers.Authorization]);
        return Response.json({status,identityRemoved:removed,message:'Server wording',reference:'fixture-reference'},{status:status==='pending'?202:200});}};
    await deletionUi(sandbox).requestDeletion(button,{completion:'login',
      getUser:()=>({getIdToken:async()=>'page-token'}),signOut:async()=>calls.push('signout'),
      onComplete:data=>calls.push('done:'+data.message)});
    assert.deepEqual(requests,[['/api/user/delete','POST','Bearer page-token']]);
    if(done)assert.deepEqual(calls,['signout','clear','done:Server wording']);
    else if(removed){assert.deepEqual(calls,['signout','clear']);assert.equal(sandbox.window.location.href,'/login.html');}
    else {assert.deepEqual(calls,[]);assert.equal(button.textContent,'Check Deletion Status');}
    assert.equal(alerts.length,status==='pending'?1:0,'a held request shows its saved message, as on account settings');
    if(alerts.length)assert.match(alerts[0],/Server wording[\s\S]*fixture-reference/);
  }
  // No sign in: nothing is sent and the person is sent to log in.
  const alerts=[],sandbox={alert:text=>alerts.push(text),console:{error(){}},window:{location:{href:'unchanged'}},
    fetch:async()=>{throw Error('no request without a sign in');}};
  await deletionUi(sandbox).requestDeletion({},{getUser:()=>null});
  assert.equal(alerts.length,1);assert.equal(sandbox.window.location.href,'/login.html');
});

// Review finding: the deletion request carries a token refreshed for it, so
// that the server sees the account as it is now, and a server that asks for
// a new sign in (a token that no longer matches the live account) is shown
// as such, with nothing deleted.
test('the deletion request asks for a fresh token first, and falls back to the current one when a refresh fails',async()=>{
  const run=async(replies,getIdToken)=>{
    const tokens=[],requests=[],alerts=[];
    const sandbox={alert:text=>alerts.push(text),console:{error(){}},localStorage:{clear(){}},setTimeout:(fn)=>setTimeout(fn,0),
      window:{location:{href:'unchanged'}},
      fetch:async(url,init)=>{requests.push(init.headers.Authorization);const r=replies.length>1?replies.shift():replies[0];
        return Response.json(r,{status:r.status==='pending'?202:200});}};
    await deletionUi(sandbox).requestDeletion({},{getUser:()=>({getIdToken:async force=>{tokens.push(force===true);return getIdToken(force);}}),
      signOut:async()=>{},onComplete(){}});
    return {tokens,requests,alerts};
  };
  const waiting={status:'pending',code:'waiting_for_operations',identityRemoved:false,message:'Saved and waiting',reference:'fixture-reference'};
  const fresh=await run([waiting,{status:'complete',identityRemoved:true}],force=>force?'fresh-token':'cached-token');
  assert.deepEqual(fresh.tokens,[true,false],'the first request of a press is refreshed, its automatic retries reuse it');
  assert.deepEqual(fresh.requests,['Bearer fresh-token','Bearer cached-token']);
  const offline=await run([{status:'complete',identityRemoved:true}],force=>{if(force)throw Error('refresh failed');return 'cached-token';});
  assert.deepEqual(offline.tokens,[true,false]);assert.deepEqual(offline.requests,['Bearer cached-token']);assert.deepEqual(offline.alerts,[]);
});

test('a request the server asks to sign in again for ends the session and says so, with the server text and nothing deleted',async()=>{
  const signInAgain={ok:false,code:'sign_in_again',error:'Server <b>wording</b>'};
  const make=(reply,status)=>{
    const alerts=[],calls=[],button={};
    const sandbox={alert:text=>alerts.push(text),console:{error(){}},localStorage:{clear:()=>calls.push('clear')},
      window:{location:{href:'unchanged'}},fetch:async()=>{calls.push('fetch');return Response.json(reply,{status});}};
    return {alerts,calls,button,sandbox,ui:deletionUi(sandbox)};
  };
  // With a handler (the dialog passes one): the handler gets the text.
  const a=make(signInAgain,401),shown=[];
  await a.ui.requestDeletion(a.button,{getUser:()=>({getIdToken:async()=>'token'}),signOut:async()=>a.calls.push('signout'),
    onSignInAgain:text=>shown.push(text),onComplete:()=>a.calls.push('complete')});
  assert.deepEqual(shown,['Server <b>wording</b>']);assert.deepEqual(a.calls,['fetch','signout'],'one request, then sign out; nothing cleared');
  assert.deepEqual(a.alerts,[]);assert.equal(a.sandbox.window.location.href,'unchanged');
  // Without one: an alert with the text, then the login page.
  const b=make({ok:false,code:'sign_in_again'},401);
  await b.ui.requestDeletion(b.button,{getUser:()=>({getIdToken:async()=>'token'}),signOut:async()=>{throw Error('offline');}});
  assert.equal(b.alerts.length,1);assert.match(b.alerts[0],/^Nothing was deleted\..*sign in again/i);assert.equal(b.sandbox.window.location.href,'/login.html');
  // Any other refusal is still an error, and the button can be pressed again.
  for(const [reply,status] of [[{error:'Invalid token'},401],[{ok:false,code:'sign_in_check_unavailable',error:'Nothing was deleted. Try later.'},503]]) {
    const c=make(reply,status);
    await c.ui.requestDeletion(c.button,{getUser:()=>({getIdToken:async()=>'token'}),signOut:async()=>c.calls.push('signout'),onSignInAgain:()=>c.calls.push('again')});
    assert.equal(c.alerts.length,1);assert.ok(c.alerts[0].includes(reply.error));
    assert.deepEqual(c.calls,['fetch']);assert.equal(c.button.textContent,'Delete My Account');assert.equal(c.button.disabled,false);
  }
});

// QA-F34 shows an unpaid balance before confirmation. Its endpoint may not be
// deployed yet: any failure, 404 or slow answer shows nothing extra.
test('the dialog states an unpaid balance only from a known positive amount',()=>{
  const ui=deletionUi({window:{},console});
  const text=answer=>ui.unpaidBalanceText(answer);
  const tail=' Deleting your account cancels this balance, and you will not be charged for it.';
  assert.equal(text({ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:1234}]}}),'Unpaid balance: $12.34.'+tail);
  assert.equal(text({ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:1234},{currency:'usd',amountDue:0},{currency:'jpy',amountDue:300}]}}),
    'Unpaid balance: $12.34 and ¥300.'+tail);
  for(const answer of [null,{},{ok:false,unpaid:{known:true,amounts:[{currency:'usd',amountDue:1234}]}},{ok:true,unpaid:{known:false}},
    {ok:true,unpaid:{known:true,amounts:[]}},{ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:0}]}},
    {ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:-5}]}},{ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:'1234'}]}},
    {ok:true,unpaid:{known:'yes',amounts:[{currency:'usd',amountDue:1234}]}},{ok:true,unpaid:{known:true,amounts:'1234'}}]) {
    assert.equal(text(answer),'',JSON.stringify(answer));
  }
  assert.equal(text({ok:true,unpaid:{known:true,amounts:[{currency:'not a currency',amountDue:1234}]}}),'This account has an unpaid balance.'+tail);
});

test('the unpaid balance check asks with the bearer token and gives up quietly',async()=>{
  const waits=[];
  const make=reply=>{
    const requests=[];
    // The 5 second limit is kept, only shortened for the test.
    const sandbox={window:{},console,AbortController,clearTimeout,
      setTimeout:(fn,ms)=>{waits.push(ms);return setTimeout(fn,ms===5000?20:ms);},
      fetch:async(url,init)=>{requests.push([url,init.method,init.headers.Authorization,typeof init.signal]);return reply(init);}};
    return {requests,ui:deletionUi(sandbox)};
  };
  const user={getIdToken:async()=>'fixture-token'};
  const ok=make(()=>Response.json({ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:250}]}}));
  assert.match(await ok.ui.loadUnpaidBalance(user),/^Unpaid balance: \$2\.50\./);
  assert.deepEqual(ok.requests,[['/api/user/delete-preview','GET','Bearer fixture-token','object']]);
  assert.ok(waits.includes(5000),'the wait is bounded at 5 seconds');
  for(const reply of [()=>new Response('not found',{status:404}),()=>Response.json({ok:true,unpaid:{known:false}}),
    ()=>{throw Error('offline');},()=>new Response('<html>',{status:200}),()=>Response.json({error:'private'},{status:503}),
    init=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error('aborted')))),
    ()=>new Promise(()=>{})]) {
    assert.equal(await make(reply).ui.loadUnpaidBalance(user),'');
  }
  assert.equal(await make(()=>{throw Error('not asked');}).ui.loadUnpaidBalance(null),'');
  assert.equal(await make(()=>{throw Error('not asked');}).ui.loadUnpaidBalance({getIdToken:async()=>{throw Error('expired');}}),'');
});

async function seedTrackedVoiceCall(f,{id='call-attempt',sessionId='voice-interview',state='active'}={}) {
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(f.env.OPENAI_API_KEY))),v=>v.toString(16).padStart(2,'0')).join('');
  await f.db.prepare(`INSERT INTO voice_provider_calls(id,auth_id,session_id,state,provider_call_id,provider_key_sha256,execution_token)
    VALUES(?,'owner',?,?,?,?,?)`).bind(id,sessionId,state,state==='creating'?null:'rtc_'+id,hash,state==='creating'?'interrupted':null).run();
}

test('deletion confirms tracked voice hangup before billing, identity removal or content erasure',async t=>{
  const f=setup(t);await seedTrackedVoiceCall(f);
  const result=await f.run();assert.equal(result.status,'complete');
  assert.ok(f.events.indexOf('voice-hangup')<f.events.findIndex(e=>e.startsWith('stripe:')));
  assert.ok(f.events.indexOf('voice-hangup')<f.events.indexOf('identity-delete'));
  assert.equal(await f.count('voice_provider_calls'),0);assert.equal(await f.count('users'),0);
});

for(const outcome of ['missing','timeout']) {
  test('an unconfirmed voice hangup keeps account access and content pending: '+outcome,async t=>{
    const f=setup(t);await seedTrackedVoiceCall(f);f.fixture.voiceOutcome=outcome;
    const result=await f.run();assert.equal(result.status,'pending');assert.equal(result.code,'waiting_for_voice');assert.equal(result.identityRemoved,false);
    assert.equal(f.fixture.exists,true);assert.equal(await f.count('users'),1);assert.equal(await f.count('account_deletion_jobs'),1);
    assert.deepEqual(f.events,['voice-hangup']);
    assert.equal((await f.run()).code,'waiting_for_voice');assert.deepEqual(f.events,['voice-hangup'],'uncertain hangup is not retried');
  });
}

test('interrupted voice creation cannot age into completed account deletion',async t=>{
  const f=setup(t);await seedTrackedVoiceCall(f,{state:'creating'});
  f.db.exec("UPDATE voice_provider_calls SET created_at='2000-01-01',updated_at='2000-01-01'");
  assert.equal((await f.run()).code,'waiting_for_voice');assert.equal(f.events.length,0);assert.equal(await f.count('users'),1);
});

test('earlier account operations keep deletion from dispatching a voice hangup',async t=>{
  const f=setup(t);await seedTrackedVoiceCall(f);await admitAccountOperation(f.env,'owner');
  assert.equal((await f.run()).code,'waiting_for_operations');assert.equal(f.events.length,0);assert.equal(await f.count('users'),1);
});

test('one deletion attempt closes at most one tracked call before retrying remaining work',async t=>{
  const f=setup(t);await seedTrackedVoiceCall(f,{id:'first',sessionId:'first'});await seedTrackedVoiceCall(f,{id:'second',sessionId:'second'});
  assert.equal((await f.run()).code,'waiting_for_voice');assert.deepEqual(f.events,['voice-hangup']);assert.equal(await f.count('users'),1);
  assert.equal((await f.run()).status,'complete');assert.equal(f.events.filter(e=>e==='voice-hangup').length,2);
  assert.equal(await f.count('voice_provider_calls'),0);
});


test('inactivity rechecks returning-user activity before closing a tracked voice call',async t=>{
  const f=setup(t);await seedTrackedVoiceCall(f);await seedInactive(f);
  f.fixture.activity.lastRefreshAt=new Date().toISOString();
  assert.equal((await f.resume()).status,'withdrawn');assert.equal(f.fixture.exists,true);
  assert.equal(f.events.includes('voice-hangup'),false);
  assert.equal(await f.db.prepare("SELECT state FROM voice_provider_calls").first('state'),'active');
  assert.equal(await f.count('account_deletion_admissions'),0);
});

// Owner decision O9 (QA-F34) with the real processor: the unpaid invoice of a
// past due subscription is voided after the cancellation and before the sign
// in is removed; while a request is held it is only kept from being collected.
const unpaidInvoice=()=>({id:'in_owner',customer:'cus_owner',status:'open',currency:'usd',amount_remaining:1700,amount_paid:0,auto_advance:true,
  parent:{type:'subscription_details',subscription_details:{subscription:'sub_owner',metadata:{environment:'qa'}}}});
test('an unpaid invoice no longer holds an owner deletion: it is voided after the cancellation, then the sign in goes',async t=>{
  const f=setup(t);f.fixture.sub.status='past_due';f.fixture.invoices=[unpaidInvoice()];
  assert.equal((await f.run()).status,'complete');
  assert.equal(f.fixture.invoices[0].status,'void');
  const order=['stripe:DELETE:/v1/subscriptions/sub_owner','stripe:POST:/v1/invoices/in_owner/void','identity-delete'].map(e=>f.events.indexOf(e));
  assert.ok(order.every(i=>i>=0) && order[0]<order[1] && order[1]<order[2],'cancel, then void, then remove the sign in');
});
test('a held owner request keeps its unpaid invoice from being collected and voids nothing',async t=>{
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  f.fixture.sub.status='past_due';f.fixture.invoices=[unpaidInvoice()];
  assert.equal((await f.run()).code,'waiting_for_operations');
  assert.equal(await stopRenewalsForPendingDeletion(f.env,{uid:'owner'}),'stopped');
  assert.equal(f.fixture.invoices[0].auto_advance,false);assert.equal(f.fixture.invoices[0].status,'open');
  assert.ok(!f.events.some(e=>e.includes('/void')||e.startsWith('stripe:DELETE')||e==='identity-delete'));
});
test('a held request whose invoice pause cannot be confirmed says so, not that renewal is on, and billing events retry it',async t=>{
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  f.fixture.sub.status='past_due';f.fixture.invoices=[unpaidInvoice()];f.fixture.invoicePauseFails=true;
  assert.equal((await f.run()).code,'waiting_for_operations');
  assert.equal(await stopRenewalsForPendingDeletion(f.env,{uid:'owner'}),'collection_unconfirmed');
  assert.equal(f.fixture.sub.cancel_at_period_end,true,'renewal itself is stopped');
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:true,renewals:'collection_unconfirmed'});
  f.fixture.invoicePauseFails=false;
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:false,renewals:'stopped'});
  assert.equal(f.fixture.invoices[0].auto_advance,false);assert.equal(f.fixture.invoices[0].status,'open');
});
test('an invoice that cannot be proven does not stop billing events retrying the pause of an owned one',async t=>{
  // Review finding: the unverifiable outcome used to hide a retryable failure
  // next to it, so the event was acknowledged and collection stayed on.
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  const unstamped={...unpaidInvoice(),id:'in_unstamped',parent:{type:'subscription_details',subscription_details:{subscription:'sub_owner',metadata:{}}}};
  f.fixture.sub.status='past_due';f.fixture.invoices=[unpaidInvoice(),unstamped];f.fixture.invoicePauseFails=true;
  assert.equal((await f.run()).code,'waiting_for_operations');
  assert.equal(await stopRenewalsForPendingDeletion(f.env,{uid:'owner'}),'unverifiable','the owner is told what cannot be verified');
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:true,renewals:'unverifiable'},'and Stripe delivers again');
  f.fixture.invoicePauseFails=false;
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:false,renewals:'unverifiable'},'once paused, no endless redelivery');
  assert.equal(f.fixture.invoices[0].auto_advance,false);
  assert.equal(f.fixture.invoices[1].auto_advance,true,'the unproven invoice is never written');
});
test('an object that needs review does not stop billing events retrying a checkout that could not be closed',async t=>{
  const f=setup(t);await admitAccountOperation(f.env,'owner','billing');f.fixture.renewalStop=true;
  const unstamped={...unpaidInvoice(),id:'in_unstamped',parent:{type:'subscription_details',subscription_details:{subscription:'sub_owner',metadata:{}}}};
  f.fixture.invoices=[unstamped];f.fixture.expireFails=true;
  f.fixture.checkouts=[{id:'cs_test_open',customer:'cus_owner',status:'open',mode:'payment',payment_status:'unpaid',metadata:{firebaseUid:'owner',environment:'qa'}}];
  assert.equal((await f.run()).code,'waiting_for_operations');
  // The owner is still warned about the open checkout next to the review.
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:true,renewals:'unverifiable_checkout_open'});
  f.fixture.expireFails=false;
  assert.deepEqual(await reassertRenewalStopForWebhook(f.env,'owner'),{retry:false,renewals:'unverifiable'});
  assert.equal(f.fixture.checkouts[0].status,'expired');assert.equal(f.fixture.invoices[0].auto_advance,true);
});
test('the deletion preview endpoint answers the forgivable amount for the verified caller only, with reads only',async t=>{
  const f=setup(t);f.fixture.renewalStop=true;f.fixture.invoices=[unpaidInvoice()];
  const source=readFileSync(new URL('../../api/user/delete-preview.js',import.meta.url),'utf8');
  const billing=await import('../account-deletion-billing.js');
  const sandbox={Response,getDb:env=>env.DB,previewUnpaidInvoicesForDeletion:billing.previewUnpaidInvoicesForDeletion,
    getBearer:request=>request.headers.get('authorization'),
    verifyFirebaseIdToken:async token=>{if(token!=='valid')throw Error('private auth');return {uid:'owner',payload:{email:'owner@example.test'}};}};
  vm.createContext(sandbox);vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest;',sandbox);
  const run=(token,method='GET')=>sandbox.handler({env:f.env,request:new Request('https://qa.jobhackai.io/api/user/delete-preview?uid=other',{
    method,headers:token?{authorization:token}:{}})});
  assert.equal((await run(null)).status,401);assert.equal((await run('bad')).status,401);assert.equal((await run('valid','POST')).status,405);
  const answer=await run('valid');assert.equal(answer.status,200);
  const text=await answer.text();
  assert.deepEqual(JSON.parse(text),{ok:true,unpaid:{known:true,amounts:[{currency:'usd',amountDue:1700}]}});
  assert.ok(!/in_owner|cus_owner|sub_owner|owner@/.test(text),'amounts only, no identifiers');
  assert.ok(f.events.some(e=>e.startsWith('stripe:')));assert.deepEqual(stripeWrites(f),[],'reads only');
  assert.equal(f.fixture.invoices[0].status,'open');assert.equal(f.fixture.invoices[0].auto_advance,true);
  assert.equal(await f.count('account_deletion_admissions'),0,'a preview saves no request');
  f.fixture.renewalFails=true;
  assert.deepEqual(await (await run('valid')).json(),{ok:true,unpaid:{known:false}});
});
