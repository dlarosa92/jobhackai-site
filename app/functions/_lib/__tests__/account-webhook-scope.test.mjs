import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequest } from '../../api/stripe-webhook.js';
import { withWebhookAccountScope } from '../account-webhook-scope.js';
import { beginDeletionAdmission, assertDeletionQuiescent, admitAccountOperation, settleAccountOperation } from '../account-deletion-admission.js';
import { prepareDeletionRecovery, advanceDeletionRecovery, finishDeletionRecovery } from '../account-deletion-recovery.js';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { createFakeKV, makeEnv, makeEvent, makeSubscription, makeContext, signStripeEvent, stubStripeFetch } from './billing-test-helper.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function setup(t) {
  const db = sqliteD1(); t.after(() => db.close());
  const sql = name => readFileSync(new URL('../../../db/' + name, import.meta.url), 'utf8');
  db.exec(sql('schema.sql'));
  for (const name of ['002_add_feature_daily_usage','006_linkedin_runs','008_add_cookie_consents','009_role_templates',
    '022_billing_periods_and_audit','024_collected_payments','025_checkout_attribution','026_payment_campaign_links',
    '027_analytics_delivery','028_account_deletion_recovery']) db.exec(sql('migrations/' + name + '.sql'));
  const coverSource = readFileSync(new URL('../../api/cover-letter/generate.js', import.meta.url), 'utf8');
  db.exec(coverSource.match(/`(CREATE TABLE IF NOT EXISTS cover_letter_history[\s\S]+?)`/)[1]);
  db.exec("INSERT INTO users(id,auth_id,email,plan) VALUES(1,'owner','owner@example.test','monthly')");
  const kv = createFakeKV();
  const env = makeEnv({ DB:db, JOBHACKAI_KV:kv, ENVIRONMENT:'qa', STRIPE_SECRET_KEY:'sk_test_fixture', RESEND_API_KEY:'fixture' });
  const fixture = {
    customer: { id:'cus_owner', email:'owner@example.test', metadata:{firebaseUid:'owner'} },
    sub: makeSubscription({ id:'sub_owner', customer:'cus_owner', priceId:'price_weekly_test',
      metadata:{firebaseUid:'owner',environment:'qa'}, rootPeriodStart:1789800000, rootPeriodEnd:1790404800 }),
    session: { id:'cs_owner', customer:'cus_owner', mode:'payment', status:'complete', payment_status:'paid',
      payment_intent:'pi_owner', metadata:{firebaseUid:'owner',environment:'qa',plan:'pack'},
      line_items:{data:[{price:{id:'price_pack_test'}}]} },
    charge: { id:'ch_owner', customer:'cus_owner', payment_intent:'pi_owner', amount_captured:3900,
      currency:'usd',created:1789800000,status:'succeeded',paid:true,livemode:false },
    paymentIntent: { id:'pi_owner', object:'payment_intent', customer:'cus_owner', status:'succeeded', amount_received:3900, currency:'usd' },
    refunds: [], email: async () => ({ json:{id:'email_fixture'} }),
    // Sees every URL the code under test fetches, before the stub answers it.
    fetched: () => {}
  };
  const stub = stubStripeFetch([
    { match:url => { fixture.fetched(url); return false; } },
    { match:'/v1/customers/', reply:() => ({json:fixture.customer}) },
    { match:'/v1/customers?', reply:() => ({json:{data:[fixture.customer],has_more:false}}) },
    { match:'/v1/subscriptions?', reply:() => ({json:{data:fixture.listed || [],has_more:false}}) },
    { match:'/v1/subscriptions/', reply:(url,init) => {
      if (init.method === 'POST') {
        fixture.writes = (fixture.writes || 0) + 1;
        if (fixture.writeFails) return {status:503,json:{error:'private billing diagnostic'}};
        assert.equal(String(init.body),'cancel_at_period_end=true');
        fixture.sub.cancel_at_period_end = true;
      }
      return {json:fixture.sub};
    } },
    { match:'/v1/checkout/sessions?', reply:() => ({json:{data:[fixture.session],has_more:false}}) },
    { match:'/v1/checkout/sessions/', reply:() => ({json:fixture.session}) },
    { match:'/v1/charges/', reply:() => ({json:fixture.charge}) },
    { match:'/v1/refunds/', reply:url => {
      const refund=fixture.refunds.find(r => url.endsWith('/v1/refunds/'+r.id));
      return refund ? {json:refund} : {status:404,json:{error:{type:'invalid_request_error'}}};
    } },
    { match:'/v1/refunds?', reply:url => {
      const query=new URL(url).searchParams;
      const listed=fixture.refunds.filter(r => (!query.get('charge') || r.charge===query.get('charge')) &&
        (!query.get('payment_intent') || r.payment_intent===query.get('payment_intent')));
      return {json:{data:listed,has_more:false}};
    } },
    { match:'/v1/payment_intents/', reply:() => ({json:fixture.paymentIntent}) },
    // A payment completed after its owner asked for deletion is refunded (O10).
    { match:(url,init) => url.endsWith('/v1/refunds') && init.method === 'POST', reply:(url,init) => {
      const body=new URLSearchParams(String(init.body));
      assert.match(new Headers(init.headers).get('Idempotency-Key'),/^account-deletion-refund-pi_owner-\d+$/);
      assert.equal(body.get('reason'),'requested_by_customer');
      if (fixture.refundFails) return {status:500,json:{error:{message:'private billing diagnostic'}}};
      const refund={id:'re_late_'+fixture.refunds.length,object:'refund',payment_intent:body.get('payment_intent'),charge:'ch_owner',
        amount:Number(body.get('amount')),currency:'usd',status:'succeeded',created:1789802000,metadata:{purpose:body.get('metadata[purpose]')}};
      fixture.refunds.push(refund);
      return {json:refund};
    } },
    // Open invoices of a held deletion: the renewal stop turns their automatic
    // collection off and never voids them.
    { match:'/v1/invoices?', reply:() => ({json:{data:(fixture.invoices || []).filter(i => i.status==='open'),has_more:false}}) },
    { match:'/v1/invoices/', reply:(url,init) => {
      const invoice=(fixture.invoices || []).find(i => url.includes('/v1/invoices/'+i.id));
      if (!invoice) return {status:404,json:{error:{type:'invalid_request_error'}}};
      if (init.method === 'POST') {
        assert.ok(!url.includes('/void'),'a held deletion never voids');
        assert.equal(String(init.body),'auto_advance=false');
        invoice.auto_advance=false;
      }
      return {json:invoice};
    } },
    { match:'api.resend.com', reply:() => fixture.email() }
  ]);
  t.after(() => stub.restore());
  function start(type, { object: given, ...options } = {}) {
    const object = given ? given : type.startsWith('checkout.') ? fixture.session
      : type.startsWith('customer.subscription.') ? fixture.sub
        : type.startsWith('invoice.') ? { id:'in_owner',customer:'cus_owner',subscription:'sub_owner' }
          : fixture.charge;
    const event = makeEvent(type, object, {livemode:false,...options});
    const {raw,header} = signStripeEvent(env.STRIPE_WEBHOOK_SECRET,event);
    const request = new Request('https://qa.jobhackai.io/api/stripe-webhook', {
      method:'POST',headers:{'stripe-signature':header},body:raw
    });
    const {context,settle,waited} = makeContext(env,request);
    return {event,promise:onRequest(context),settle,waited};
  }
  return {db,env,kv,fixture,stub,start,
    state:() => db.prepare('SELECT state FROM account_operation_claims').first('state'),
    count:table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'),
    async send(type,options) { const run=start(type,options); const response=await run.promise; await run.settle(); return {response,event:run.event}; },
    async erase() {
      await beginDeletionAdmission(env,{origin:'user_request',uid:'owner'});
      const job=await prepareDeletionRecovery(env,{uid:'owner'});
      // Identity and billing confirmations are fixture inputs, not live calls.
      await advanceDeletionRecovery(env,job.id,'billing_verified');
      await advanceDeletionRecovery(env,job.id,'identity_removed');
      await finishDeletionRecovery(env,job.id);
    }
  };
}

test('every entitlement/dunning handler skips existing-account writes after deletion intent', async t => {
  const f=setup(t); await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  f.fixture.sub.status='past_due';
  for (const type of ['checkout.session.completed','checkout.session.async_payment_succeeded',
    'customer.subscription.created','customer.subscription.updated','customer.subscription.deleted','invoice.payment_failed']) {
    const {response,event}=await f.send(type);
    assert.equal(response.status,200,type);
    assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(event.id).first('status'),'processed');
  }
  assert.equal(await f.count('account_operation_claims'),0);
  assert.deepEqual(await f.db.prepare('SELECT plan,voice_sessions_remaining FROM users WHERE auth_id=?').bind('owner').first(),
    {plan:'monthly',voice_sessions_remaining:0});
  assert.equal(f.stub.calls.filter(call => call.url.includes('api.resend.com')).length,0);
  // The pack paid after the request is refunded in full, once, across both
  // checkout events (owner decision O10).
  assert.deepEqual(f.fixture.refunds.map(r => [r.payment_intent,r.amount]),[['pi_owner',3900]]);
});

test('a payment completed after the deletion request is refunded once; an earlier one is not; what cannot be proven fails visibly', async t => {
  const f=setup(t); await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  const ledger=id => f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(id).first('status');
  const plan=() => f.db.prepare('SELECT plan,voice_sessions_remaining FROM users WHERE auth_id=?').bind('owner').first();
  // Completed an hour before the request: an earlier valid purchase.
  const earlier=await f.send('checkout.session.completed',{created:Math.floor(Date.now()/1000)-3600});
  assert.equal(earlier.response.status,200);assert.deepEqual(f.fixture.refunds,[]);
  // A payment that cannot be proven to be the owner's: nothing refunded, the
  // event fails so it stays visible in Stripe for an operator.
  f.fixture.paymentIntent.customer='cus_other';
  const review=await f.send('checkout.session.completed');
  assert.equal(review.response.status,500);assert.equal(await ledger(review.event.id),'failed');
  assert.deepEqual(f.fixture.refunds,[]);
  // A refund that cannot be confirmed yet: Stripe delivers the event again.
  f.fixture.paymentIntent.customer='cus_owner';f.fixture.refundFails=true;
  const retry=await f.send('checkout.session.completed',{id:review.event.id});
  assert.equal(retry.response.status,503);assert.equal(await ledger(review.event.id),'failed');
  f.fixture.refundFails=false;
  const settled=await f.send('checkout.session.completed',{id:review.event.id});
  assert.equal(settled.response.status,200);assert.equal(await ledger(review.event.id),'processed');
  assert.deepEqual(f.fixture.refunds.map(r => [r.payment_intent,r.amount]),[['pi_owner',3900]]);
  // Nothing was granted on any path, and no claim was left.
  assert.deepEqual(await plan(),{plan:'monthly',voice_sessions_remaining:0});
  assert.equal(await f.count('account_operation_claims'),0);
  assert.equal(f.stub.calls.filter(call => call.url.includes('api.resend.com')).length,0);
});

test('a refund made after a deletion request that later fails is shown to an operator', async t => {
  const f=setup(t),errors=[],original=console.error;
  console.error=(...parts) => { errors.push(parts.join(' ')); };
  t.after(() => { console.error=original; });
  const refund={id:'re_late',object:'refund',payment_intent:'pi_owner',charge:'ch_owner',amount:3900,currency:'usd',
    status:'failed',created:1789802000,metadata:{purpose:'account_deletion_after_request'}};
  const flagged=() => errors.filter(line => line.includes('did not go through; operator review needed'));
  await f.send('refund.failed',{object:refund});
  assert.equal(flagged().length,1);
  // Another refund that fails, one of ours that went through, or one the
  // other environment made raises nothing here.
  await f.send('refund.updated',{object:{...refund,id:'re_other',metadata:{}}});
  await f.send('refund.updated',{object:{...refund,id:'re_done',status:'succeeded'}});
  await f.send('refund.failed',{object:{...refund,id:'re_dev',metadata:{...refund.metadata,environment:'dev'}}});
  assert.equal(flagged().length,1);
  assert.ok(flagged().every(line => !line.includes('re_late') && !line.includes('pi_owner')),'no identifier in the log');
});

test('an account with no deletion request is never refunded by a checkout', async t => {
  const f=setup(t);
  const {response}=await f.send('checkout.session.completed');
  assert.equal(response.status,200);
  assert.deepEqual(f.fixture.refunds,[]);
  assert.equal(f.stub.calls.filter(call => call.url.includes('/v1/refunds') || call.url.includes('/v1/payment_intents/')).length,0);
});

test('a billing event for an account with a held deletion reasserts the renewal stop and is redelivered until confirmed', async t => {
  const f=setup(t); await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  // A subscription that appeared after the deletion was requested, for
  // example from a checkout that was already open.
  f.fixture.listed=[f.fixture.sub]; f.fixture.writeFails=true;
  const failed=await f.send('customer.subscription.created');
  assert.equal(failed.response.status,503,'an unconfirmed stop asks Stripe to deliver again');
  assert.ok(!(await failed.response.text()).includes('private'));
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(failed.event.id).first('status'),'failed');
  assert.notEqual(f.fixture.sub.cancel_at_period_end,true);
  f.fixture.writeFails=false;
  const {response,event}=await f.send('customer.subscription.updated');
  assert.equal(response.status,200);assert.equal(f.fixture.sub.cancel_at_period_end,true,'the late subscription is set not to renew');
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(event.id).first('status'),'processed');
  const writes=f.fixture.writes;
  assert.equal((await f.send('invoice.payment_failed')).response.status,200);assert.equal(f.fixture.writes,writes,'a confirmed stop is not written again');
  assert.equal(f.stub.calls.filter(call => call.init?.method==='DELETE').length,0,'nothing is cancelled');
  assert.equal(await f.count('account_operation_claims'),0,'the account stays fenced: no claim is admitted');
  assert.deepEqual(await f.db.prepare('SELECT plan,voice_sessions_remaining FROM users WHERE auth_id=?').bind('owner').first(),
    {plan:'monthly',voice_sessions_remaining:0});
  assert.equal(await f.count('account_deletion_admissions'),1);assert.equal(await f.count('account_deletion_jobs'),0);
});

test('a billing event for a held deletion turns off collection of an open invoice and voids nothing', async t => {
  const f=setup(t); await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  f.fixture.sub.status='past_due';f.fixture.sub.cancel_at_period_end=true;f.fixture.listed=[f.fixture.sub];
  f.fixture.invoices=[{id:'in_owner_open',object:'invoice',customer:'cus_owner',status:'open',auto_advance:true,amount_remaining:1299,
    currency:'usd',parent:{subscription_details:{subscription:'sub_owner',metadata:{environment:'qa'}}}}];
  const {response,event}=await f.send('invoice.payment_failed');
  assert.equal(response.status,200);
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(event.id).first('status'),'processed');
  assert.equal(f.fixture.invoices[0].auto_advance,false,'automatic collection of the open invoice is off');
  assert.equal(f.fixture.invoices[0].status,'open','the invoice stays open: only a confirmed deletion voids it');
  const writes=f.stub.calls.filter(call => call.init?.method==='POST' || call.init?.method==='DELETE').map(call => new URL(call.url).pathname);
  assert.deepEqual(writes,['/v1/invoices/in_owner_open']);
  // A later event finds collection already off and writes nothing.
  const before=f.stub.calls.length;
  assert.equal((await f.send('customer.subscription.updated')).response.status,200);
  assert.equal(f.stub.calls.slice(before).filter(call => call.init?.method==='POST').length,0);
  // An invoice of another environment is never touched.
  f.fixture.invoices.push({id:'in_owner_dev',object:'invoice',customer:'cus_owner',status:'open',auto_advance:true,amount_remaining:500,
    currency:'usd',parent:{subscription_details:{subscription:'sub_dev',metadata:{environment:'dev'}}}});
  const mark=f.stub.calls.length;
  assert.equal((await f.send('customer.subscription.updated')).response.status,200);
  assert.equal(f.fixture.invoices[1].auto_advance,true);
  assert.equal(f.stub.calls.slice(mark).filter(call => call.init?.method==='POST').length,0);
});

test('a completed deletion leaves billing events as plain no-ops with no billing call', async t => {
  const f=setup(t); await f.erase(); f.fixture.listed=[f.fixture.sub];
  const before=f.stub.calls.length;
  assert.equal((await f.send('customer.subscription.updated')).response.status,200);
  assert.equal(f.stub.calls.slice(before).filter(call => call.init?.method==='POST').length,0);
  assert.notEqual(f.fixture.sub.cancel_at_period_end,true);
});

test('legacy D1 tombstone also protects an existing row and completes its harmless claim', async t => {
  const f=setup(t); f.db.exec("INSERT INTO deleted_auth_ids(auth_id) VALUES('owner')");
  assert.equal((await f.send('customer.subscription.updated')).response.status,200);
  assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'monthly');
  assert.equal(await f.state(),'finished');
});

test('legacy KV tombstone is respected even when the account row still exists', async t => {
  const f=setup(t); await f.kv.put('deleted:owner','1');
  assert.equal((await f.send('customer.subscription.deleted')).response.status,200);
  assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'monthly');
  assert.equal(await f.state(),'finished');
});

test('an earlier webhook holds deletion through its actual atomic grant and ledger commit', async t => {
  const f=setup(t),entered=deferred(),release=deferred(),batch=f.db.batch.bind(f.db);
  f.env.DB={...f.db,async batch(statements) {entered.resolve();await release.promise;return batch(statements);}};
  const run=f.start('checkout.session.completed'); await entered.promise;
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  assert.equal(await f.state(),'active'); release.resolve();
  assert.equal((await run.promise).status,200);await run.settle();
  assert.equal(await f.db.prepare('SELECT voice_sessions_remaining FROM users').first('voice_sessions_remaining'),5);
  assert.equal(await f.state(),'finished'); assert.ok(await assertDeletionQuiescent(f.env,'owner'));
  assert.equal(await f.db.prepare('SELECT webhook_event_id FROM account_operation_claims').first('webhook_event_id'),run.event.id);
});

test('post-commit cache work keeps the webhook claim active', async t => {
  const f=setup(t),entered=deferred(),release=deferred(),remove=f.kv.delete;
  f.kv.delete=async key => {if(key==='planByUid:owner'){entered.resolve();await release.promise;}return remove(key);};
  const run=f.start('customer.subscription.updated');await entered.promise;
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger').first('status'),'processed');
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  release.resolve();assert.equal((await run.promise).status,200);await run.settle();
  assert.equal(await f.state(),'finished');
});

test('a queued cancellation email holds admission after the HTTP response', async t => {
  const f=setup(t),entered=deferred(),release=deferred();
  f.fixture.email=async()=>{entered.resolve();await release.promise;return {json:{id:'fixture_email'}};};
  const run=f.start('customer.subscription.deleted');
  assert.equal((await run.promise).status,200);await entered.promise;
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  assert.equal(await f.state(),'active');
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
  release.resolve();await run.settle();assert.equal(await f.state(),'finished');
});

test('failed critical write preserves durable uncertainty and rolls back the plan and ledger batch', async t => {
  const f=setup(t);
  f.db.exec("CREATE TRIGGER deny_plan BEFORE UPDATE OF plan ON users BEGIN SELECT RAISE(ABORT,'fixture interruption'); END;");
  assert.equal((await f.send('customer.subscription.updated')).response.status,503);
  assert.equal(await f.state(),'uncertain');
  assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'monthly');
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger').first('status'),'failed');
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
});

test('failed post-commit cache work cannot be hidden by the acknowledged webhook', async t => {
  const f=setup(t),remove=f.kv.delete;
  f.kv.delete=async key=>{if(key==='planByUid:owner')throw Error('fixture cache failure');return remove(key);};
  assert.equal((await f.send('customer.subscription.updated')).response.status,200);
  assert.equal(await f.state(),'uncertain');
});

test('missing admission schema fails closed before any entitlement mutation', async t => {
  const f=setup(t);f.db.exec('DROP TABLE account_deletion_admissions');
  assert.equal((await f.send('customer.subscription.updated')).response.status,503);
  assert.equal(await f.count('account_operation_claims'),0);
  assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'monthly');
});

test('maintenance causes a retryable signed webhook failure rather than acknowledging a skipped purchase',async t=>{
  const f=setup(t),claim=await admitAccountOperation(f.env,'owner','maintenance');
  const first=await f.send('checkout.session.completed',{id:'evt_maintenance_checkout'});
  assert.equal(first.response.status,503);
  assert.notEqual(await f.db.prepare('SELECT status FROM stripe_event_ledger WHERE event_id=?').bind(first.event.id).first('status'),'processed');
  assert.equal(await f.db.prepare('SELECT voice_sessions_remaining FROM users').first('voice_sessions_remaining'),0);
  await settleAccountOperation(f.env,claim,'finished');
  const retry=await f.send('checkout.session.completed',{id:first.event.id});
  assert.equal(retry.response.status,200);
  assert.equal(await f.db.prepare('SELECT voice_sessions_remaining FROM users').first('voice_sessions_remaining'),5);
  await f.send('checkout.session.completed',{id:first.event.id});
  assert.equal(await f.db.prepare('SELECT voice_sessions_remaining FROM users').first('voice_sessions_remaining'),5);
});

test('unreadable legacy tombstones fail closed even for an existing account', async t => {
  const f=setup(t);f.db.exec('DROP TABLE deleted_auth_ids');
  assert.equal((await f.send('customer.subscription.updated')).response.status,503);
  assert.equal(await f.state(),'uncertain');
  assert.equal(await f.db.prepare('SELECT plan FROM users').first('plan'),'monthly');
});

test('failure to settle an otherwise successful webhook leaves its durable claim active', async t => {
  const f=setup(t);
  f.db.exec("CREATE TRIGGER deny_settlement BEFORE UPDATE ON account_operation_claims BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END;");
  await assert.rejects(f.send('customer.subscription.updated'),/fixture settlement failure/);
  assert.equal(await f.state(),'active');
  assert.equal(await f.db.prepare('SELECT status FROM stripe_event_ledger').first('status'),'processed');
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
});

test('owner conflict never receives admission and wrong-mode events never write even a ledger row', async t => {
  const f=setup(t);f.fixture.customer.metadata.firebaseUid='other';
  assert.equal((await f.send('customer.subscription.updated')).response.status,500);
  assert.equal(await f.count('account_operation_claims'),0);
  const before=await f.count('stripe_event_ledger');
  assert.equal((await f.send('customer.subscription.updated',{livemode:true})).response.status,200);
  assert.equal(await f.count('stripe_event_ledger'),before);
});

test('late refunds retain money history after actual recovery erases account and campaign links', async t => {
  const f=setup(t);
  f.db.exec(`INSERT INTO cookie_consents(user_id,client_id,consent_json) VALUES(1,'client','{"version":1,"analytics":true}');
    INSERT INTO checkout_attributions(checkout_session_id,user_id,client_id,stripe_customer_id,environment,captured_at,expires_at)
    VALUES('cs_owner',1,'client','cus_owner','qa',1,9999999999999);`);
  assert.equal((await f.send('charge.succeeded')).response.status,200);
  assert.equal(await f.count('stripe_payment_attributions'),1);
  await f.erase();
  f.fixture.refunds=[{id:'re_owner',charge:'ch_owner',payment_intent:'pi_owner',amount:500,currency:'usd',created:1789801000,status:'succeeded'}];
  assert.equal((await f.send('charge.refunded')).response.status,200);
  assert.equal(await f.db.prepare('SELECT net_collected FROM stripe_collected_payment_totals').first('net_collected'),3400);
  for(const table of ['users','checkout_attributions','stripe_payment_attributions','analytics_delivery','account_operation_claims']) {
    assert.equal(await f.count(table),0,table);
  }
  assert.equal((await f.send('checkout.session.completed')).response.status,200);
  assert.equal(await f.count('users'),0);
  // A checkout completed after the request: what is left of its payment is
  // refunded, counting the earlier partial refund (owner decision O10).
  assert.deepEqual(f.fixture.refunds.map(r => r.amount),[500,3400]);
  assert.deepEqual((await f.db.prepare('PRAGMA foreign_key_check').all()).results,[]);
});

test('financial event staged before erasure cannot restore campaign links when it commits afterward', async t => {
  const f=setup(t),entered=deferred(),release=deferred(),batch=f.db.batch.bind(f.db);
  f.db.exec(`INSERT INTO cookie_consents(user_id,client_id,consent_json) VALUES(1,'client','{"version":1,"analytics":true}');
    INSERT INTO checkout_attributions(checkout_session_id,user_id,client_id,stripe_customer_id,environment,captured_at,expires_at)
    VALUES('cs_owner',1,'client','cus_owner','qa',1,9999999999999);`);
  let paused=false;
  f.env.DB={...f.db,async batch(statements){
    if(!paused && statements.some(statement=>statement.sql.includes('INSERT INTO stripe_collected_payments'))) {
      paused=true;entered.resolve();await release.promise;
    }
    return batch(statements);
  }};
  const run=f.start('charge.succeeded');await entered.promise;await f.erase();release.resolve();
  assert.equal((await run.promise).status,200);await run.settle();
  assert.equal(await f.count('users'),0);assert.equal(await f.count('stripe_collected_payments'),1);
  assert.equal(await f.count('stripe_payment_attributions'),0);assert.equal(await f.count('analytics_delivery'),0);
});

test('scope drains nested background work and refuses late work or a different owner', async t => {
  const f=setup(t),first=deferred(),second=deferred(),waited=[];
  const context={env:f.env,waitUntil:promise=>waited.push(promise)};
  let saved;
  await withWebhookAccountScope(context,async scope=>{
    saved=scope;assert.equal(await scope.admit('owner'),true);
    await assert.rejects(scope.admit('other'),/owner_changed/);
    scope.background(async()=>{await first.promise;scope.background(()=>second.promise);});
    return new Response('ok');
  }, { eventId:'evt_nested_fixture' });
  first.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await f.state(),'active');second.resolve();await Promise.all(waited);
  assert.equal(await f.state(),'finished');let started=false;
  assert.throws(()=>saved.background(()=>{started=true;}),/scope_closed/);assert.equal(started,false);
});

test('rejected queued work preserves uncertainty after a successful response', async t => {
  const f=setup(t),waited=[];
  const context={env:f.env,waitUntil:promise=>waited.push(Promise.resolve(promise).catch(()=>{}))};
  const response=await withWebhookAccountScope(context,async scope=>{
    await scope.admit('owner');scope.background(async()=>{throw Error('fixture background failure');});
    return new Response('ok');
  }, { eventId:'evt_rejected_fixture' });
  assert.equal(response.status,200);await Promise.all(waited);assert.equal(await f.state(),'uncertain');
  await beginDeletionAdmission(f.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.env,'owner'),/operations_pending/);
});

// A caller that disconnects makes Cloudflare cancel the request's tasks unless
// waitUntil holds the invocation, and a webhook caller can disconnect too, for
// example when Stripe stops waiting for a slow delivery. These pin the hold that
// lets a cancelled webhook still settle its billing claim instead of stranding
// it active.
const tick = () => new Promise(resolve => setImmediate(resolve));
const billingState = f => f.db.prepare("SELECT state FROM account_operation_claims WHERE kind='billing'").first('state');
const billingClaims = f => f.db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE kind='billing'").first('n');
// D1 answers after a network round trip, while the local SQLite helper commits
// each statement inside the call. Let every statement the code under test sends
// wait one macrotask, so a hold released before its settlement write commits
// shows the claim still active. Assertions keep reading the database directly.
// `before` sees each statement first and may delay it.
function withStorageLatency(f, before = () => {}) {
  const wrap = statement => ({
    sql: statement.sql, args: statement.args,
    bind: (...args) => wrap(statement.bind(...args)),
    all: async () => { await before(statement.sql); await tick(); return statement.all(); },
    first: async column => { await before(statement.sql); await tick(); return statement.first(column); },
    run: async () => { await before(statement.sql); await tick(); return statement.run(); }
  });
  f.env.DB = {
    prepare: sql => wrap(f.db.prepare(sql)),
    batch: async statements => { await tick(); return f.db.batch(statements); },
    exec: script => f.db.exec(script)
  };
  return f;
}
// A Pages context whose waitUntil records every promise it is asked to hold.
// handler() records how many were held when the scope started the handler, and
// hold() returns the one promise the scope registered before that moment.
function holdContext(f) {
  const h = { waits: [], atEntry: null };
  h.context = { env: f.env, waitUntil(promise) { h.waits.push(promise); void Promise.resolve(promise).catch(() => {}); } };
  h.handler = run => scope => { h.atEntry = h.waits.length; return run(scope); };
  h.hold = () => { assert.equal(h.atEntry, 1, 'one hold registered before the handler ran'); return h.waits[0]; };
  return h;
}
// Record when a hold is released and the billing claim state at that moment.
// A promise settles only once, so a hold cannot be released twice; what the
// tests pin is that it is still pending at every earlier checkpoint.
function watchHold(f, promise) {
  const hold = { released: false, stateAtRelease: undefined };
  hold.done = promise.then(async () => { hold.released = true; hold.stateAtRelease = await billingState(f); });
  return hold;
}
// A leaked hold would keep the invocation until Cloudflare's limit. Report it
// as a failure instead of hanging the suite.
async function settlesSoon(promises, ticks = 100) {
  const done = promises.map(() => false);
  promises.forEach((promise, i) => Promise.resolve(promise).then(() => { done[i] = true; }, () => { done[i] = true; }));
  for (let i = 0; i < ticks && done.includes(false); i++) await tick();
  return !done.includes(false);
}
// Wait for a watched hold, failing instead of hanging when it never releases.
async function released(hold) {
  assert.equal(await settlesSoon([hold.done]), true, 'hold released');
}
async function until(predicate, ticks = 100) {
  for (let i = 0; i < ticks; i++) { if (predicate()) return; await tick(); }
  assert.fail('expected condition was never reached');
}
// A safety net: a scope that never finishes fails the test instead of the run.
const HOLD_TEST = { timeout: 30000 };

test('the invocation is held from before admission until the billing claim is settled', HOLD_TEST, async t => {
  const f = setup(t), h = holdContext(f), entered = deferred(), release = deferred();
  let heldAtAdmission = null;
  withStorageLatency(f, sql => { if (sql.includes('INSERT INTO account_operation_claims')) heldAtAdmission = h.waits.length; });
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    assert.equal(await scope.admit('owner'), true);
    entered.resolve(); await release.promise; return new Response('ok');
  }), { eventId: 'evt_hold_fixture' });
  const hold = watchHold(f, h.hold());
  await entered.promise; await tick();
  assert.equal(heldAtAdmission, 1, 'hold registered before the admission write');
  assert.equal(hold.released, false); assert.equal(await billingState(f), 'active');
  release.resolve(); assert.equal((await operation).status, 200);
  await released(hold); assert.equal(hold.stateAtRelease, 'finished');
});

test('the actual Stripe webhook holds its invocation from before admission until its claim settles', HOLD_TEST, async t => {
  const f = setup(t), entered = deferred(), release = deferred(), prepare = f.db.prepare, batch = f.db.batch.bind(f.db);
  let waited = null, heldAtFirstRead = null, readBeforeAdmission = null;
  // The handler reads the Checkout Session from Stripe before it can resolve
  // and admit the owner. A hold taken at admission rather than at the start
  // of the scope is not registered yet at that first read.
  f.fixture.fetched = url => { if (url.includes('api.stripe.com')) heldAtFirstRead ??= waited.length; };
  f.env.DB = { ...f.db,
    prepare(sql) { if (sql.includes('INSERT INTO account_operation_claims')) readBeforeAdmission ??= heldAtFirstRead !== null; return prepare(sql); },
    async batch(statements) { entered.resolve(); await release.promise; return batch(statements); } };
  const run = f.start('checkout.session.completed'); waited = run.waited;
  await entered.promise;
  assert.equal(readBeforeAdmission, true, 'the first Stripe read comes before the admission write');
  assert.equal(heldAtFirstRead, 1, 'the hold is the one registration when the first Stripe read starts');
  let held = true, stateAtRelease = null;
  const hold = waited[0].then(async () => { held = false; stateAtRelease = await f.state(); });
  await tick(); assert.equal(held, true); assert.equal(await f.state(), 'active');
  release.resolve(); assert.equal((await run.promise).status, 200);
  assert.equal(await settlesSoon([hold]), true, 'hold released'); await run.settle();
  assert.equal(held, false); assert.equal(stateAtRelease, 'finished');
});

test('a slow settlement keeps the hold pending, also after the HTTP response', HOLD_TEST, async t => {
  for (const queued of [false, true]) {
    const f = setup(t), h = holdContext(f), gate = deferred();
    let settling = false;
    withStorageLatency(f, async sql => {
      if (sql.startsWith('UPDATE account_operation_claims')) { settling = true; await gate.promise; }
    });
    const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
      await scope.admit('owner'); if (queued) scope.background(async () => {}); return new Response('ok');
    }), { eventId: 'evt_slow_settlement_fixture' });
    const hold = watchHold(f, h.hold());
    if (queued) assert.equal((await operation).status, 200, 'the response does not wait for queued work');
    await until(() => settling); for (let i = 0; i < 5; i++) await tick();
    assert.equal(hold.released, false, `queued=${queued}`); assert.equal(await billingState(f), 'active');
    gate.resolve(); assert.equal((await operation).status, 200);
    await released(hold); assert.equal(hold.stateAtRelease, 'finished', `queued=${queued}`);
  }
});

test('a handler that throws settles uncertain before the hold is released', HOLD_TEST, async t => {
  const f = withStorageLatency(setup(t)), h = holdContext(f);
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    await scope.admit('owner'); throw Error('fixture handler failure');
  }), { eventId: 'evt_throw_fixture' });
  const hold = watchHold(f, h.hold());
  await assert.rejects(operation, /fixture handler failure/);
  await released(hold); assert.equal(hold.stateAtRelease, 'uncertain');
});

test('an owner change error settles the admitted claim uncertain before the hold is released', HOLD_TEST, async t => {
  const f = withStorageLatency(setup(t)), h = holdContext(f);
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    assert.equal(await scope.admit('owner'), true); await scope.admit('other'); return new Response('unsafe');
  }), { eventId: 'evt_owner_change_fixture' });
  const hold = watchHold(f, h.hold());
  await assert.rejects(operation, /webhook_account_owner_changed/);
  await released(hold); assert.equal(hold.stateAtRelease, 'uncertain'); assert.equal(await billingClaims(f), 1);
});

// An admission nobody awaits can commit its claim after the handler is done.
// The scope waits for it, so that claim is settled rather than stranded.
for (const [label, start] of [
  ['the handler does not await', (scope, admit) => admit()],
  ['that queued work starts during the drain', (scope, admit) => scope.background(async () => { await tick(); admit(); })]
]) {
  test(`an admission ${label} is settled before the hold is released`, HOLD_TEST, async t => {
    const f = withStorageLatency(setup(t)), h = holdContext(f);
    let admission;
    const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
      start(scope, () => { admission = scope.admit('owner'); }); return new Response('ok');
    }), { eventId: 'evt_unawaited_admission_fixture' });
    const hold = watchHold(f, h.hold());
    assert.equal((await operation).status, 200);
    await released(hold); assert.equal(hold.stateAtRelease, 'finished');
    assert.equal(await admission, true); assert.equal(await billingState(f), 'finished');
  });
}

test('an owner change while the first admission is in flight settles that claim uncertain before the hold is released', HOLD_TEST, async t => {
  const f = withStorageLatency(setup(t)), h = holdContext(f);
  let first;
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    first = scope.admit('owner'); await scope.admit('other'); return new Response('unsafe');
  }), { eventId: 'evt_owner_race_fixture' });
  const hold = watchHold(f, h.hold());
  await assert.rejects(operation, /webhook_account_owner_changed/);
  await released(hold); assert.equal(hold.stateAtRelease, 'uncertain');
  assert.equal(await first, true); assert.equal(await billingClaims(f), 1);
});

test('refused admission keeps the hold until the handler is done and writes no claim', HOLD_TEST, async t => {
  const f = setup(t), h = holdContext(f), refused = deferred(), release = deferred();
  await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'owner' });
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    assert.equal(await scope.admit('owner'), false);
    refused.resolve(); await release.promise; return new Response('skipped');
  }), { eventId: 'evt_refused_fixture' });
  const hold = watchHold(f, h.hold());
  await refused.promise; await tick();
  assert.equal(hold.released, false, 'the handler still runs after the refusal');
  release.resolve(); assert.equal((await operation).status, 200);
  await released(hold); assert.equal(await billingClaims(f), 0);
});

// With no claim to settle, a throw must still end the scope: drain its queued
// work, close it and only then release the hold.
for (const refused of [false, true]) {
  test(`a handler that throws ${refused ? 'after a refused admission' : 'before any admission'} releases the hold only after its queued work`, HOLD_TEST, async t => {
    const f = setup(t), h = holdContext(f), gate = deferred();
    if (refused) await beginDeletionAdmission(f.env, { origin: 'user_request', uid: 'owner' });
    let saved;
    const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
      saved = scope;
      if (refused) assert.equal(await scope.admit('owner'), false);
      scope.background(() => gate.promise);
      throw Error('fixture handler failure');
    }), { eventId: 'evt_throw_unadmitted_fixture' });
    void operation.catch(() => {});
    const hold = watchHold(f, h.hold());
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(hold.released, false, 'the queued work is still running');
    gate.resolve(); await assert.rejects(operation, /fixture handler failure/);
    await released(hold);
    assert.throws(() => saved.background(() => {}), /scope_closed/, 'the scope closed');
    assert.equal(await billingClaims(f), 0);
  });
}

test('without an admitted claim the hold is released once the handler and its queued work are done', HOLD_TEST, async t => {
  const f = setup(t), h = holdContext(f), release = deferred();
  const response = await withWebhookAccountScope(h.context, h.handler(async scope => {
    scope.background(() => release.promise); return new Response('ok');
  }), { eventId: 'evt_financial_fixture' });
  const hold = watchHold(f, h.hold());
  await tick(); assert.equal(response.status, 200); assert.equal(hold.released, false);
  release.resolve(); await released(hold);
  assert.equal(await billingClaims(f), 0);
});

test('an admission error the handler absorbs releases the hold with no billing claim', HOLD_TEST, async t => {
  const f = setup(t), h = holdContext(f), maintenance = await admitAccountOperation(f.env, 'owner', 'maintenance');
  const response = await withWebhookAccountScope(h.context, h.handler(async scope => {
    await assert.rejects(scope.admit('owner'), /account_operation_busy/);
    return new Response('retry', { status: 503 });
  }), { eventId: 'evt_busy_fixture' });
  const hold = watchHold(f, h.hold());
  assert.equal(response.status, 503); await released(hold);
  assert.equal(h.waits.length, 1); assert.equal(await billingClaims(f), 0);
  await settleAccountOperation(f.env, maintenance, 'finished');
});

test('queued background work keeps the hold until the claim settles after it', HOLD_TEST, async t => {
  const f = withStorageLatency(setup(t)), h = holdContext(f), first = deferred(), second = deferred();
  const response = await withWebhookAccountScope(h.context, h.handler(async scope => {
    await scope.admit('owner');
    scope.background(async () => { await first.promise; scope.background(() => second.promise); });
    return new Response('ok');
  }), { eventId: 'evt_background_fixture' });
  const hold = watchHold(f, h.hold());
  assert.equal(response.status, 200);
  first.resolve(); for (let i = 0; i < 5; i++) await tick();
  assert.equal(hold.released, false); assert.equal(await billingState(f), 'active');
  second.resolve(); await released(hold); assert.equal(hold.stateAtRelease, 'finished');
});

test('a settlement write failure still releases the hold and leaves the claim active for recovery', HOLD_TEST, async t => {
  const f = setup(t), h = holdContext(f);
  f.db.exec("CREATE TRIGGER deny_settlement BEFORE UPDATE ON account_operation_claims BEGIN SELECT RAISE(ABORT,'fixture settlement failure'); END;");
  await assert.rejects(withWebhookAccountScope(h.context, h.handler(async scope => {
    await scope.admit('owner'); return new Response('ok');
  }), { eventId: 'evt_settlement_failure_fixture' }), /fixture settlement failure/);
  const hold = watchHold(f, h.hold());
  await released(hold); assert.equal(hold.stateAtRelease, 'active'); assert.equal(h.waits.length, 1);
});

test('each scope holds its own invocation once and never leaks or re-registers the hold', HOLD_TEST, async t => {
  const f = setup(t), a = holdContext(f), b = holdContext(f), entered = deferred(), release = deferred();
  let saved;
  const first = withWebhookAccountScope(a.context, a.handler(async scope => {
    saved = scope; await scope.admit('owner'); return new Response('ok');
  }), { eventId: 'evt_first_scope_fixture' });
  const second = withWebhookAccountScope(b.context, b.handler(async () => {
    entered.resolve(); await release.promise; return new Response('ok');
  }), { eventId: 'evt_second_scope_fixture' });
  const holdA = watchHold(f, a.hold()), holdB = watchHold(f, b.hold());
  assert.equal((await first).status, 200); await entered.promise;
  await released(holdA); assert.equal(holdA.stateAtRelease, 'finished');
  assert.equal(holdB.released, false, 'finishing one scope never releases another');
  // A closed scope accepts no late work, so it cannot hold the invocation again.
  assert.throws(() => saved.background(() => {}), /scope_closed/);
  await assert.rejects(saved.admit('owner'), /scope_closed/);
  assert.equal(a.waits.length, 1);
  release.resolve(); assert.equal((await second).status, 200);
  await released(holdB); assert.equal(b.waits.length, 1);
});

test('a second path that ends the scope shares the one settlement and release', HOLD_TEST, async t => {
  let settlements = 0, refuse = false;
  const f = withStorageLatency(setup(t), sql => { if (sql.startsWith('UPDATE account_operation_claims')) settlements++; });
  const h = holdContext(f), record = h.context.waitUntil;
  // Registering the settlement task throws, so the error path ends the scope
  // while the first finish is still draining the queued task.
  h.context.waitUntil = promise => { if (refuse) throw Error('fixture registration refusal'); record(promise); };
  const operation = withWebhookAccountScope(h.context, h.handler(async scope => {
    await scope.admit('owner'); scope.background(async () => {}); refuse = true; return new Response('ok');
  }), { eventId: 'evt_second_path_fixture' });
  const hold = watchHold(f, h.hold());
  await assert.rejects(operation, /fixture registration refusal/);
  await released(hold); assert.equal(hold.stateAtRelease, 'uncertain');
  assert.equal(settlements, 1);
});
