import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { assertStripeKeyMatchesEnvironment, isForeignEnvironmentStamp, canonicalEnvironmentName, canonicalizeEnvironmentStamp } from '../stripe-environment.js';
const source = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const strip = code => code.replace(/^import .*;\n/gm, '').replaceAll('export async function', 'async function').replaceAll('export function', 'function');
const customer = (id, owner='owner') => ({id, metadata:owner ? {firebaseUid:owner}: {}});
const sub = (id, customer='cus_1', status='active') => ({id, customer, status, metadata:{environment:'qa'}});
const checkout = (id='cs_1', customer='cus_1') => ({id,customer,status:'open',payment_status:'unpaid',mode:'payment',metadata:{firebaseUid:'owner',environment:'qa'}});
const payment = (id='pi_1', status='succeeded', customer='cus_1') => ({id,status,customer,metadata:{}});
// An invoice of a subscription carries the subscription's environment stamp
// (basil shape). `sub:null` is a one-off invoice, which carries no stamp.
const invoice = (id, status='open', {customer='cus_1', sub='sub_1', stamp='qa', ...extra}={}) => ({id, customer, status, currency:'usd',
  amount_remaining:status==='paid'||status==='void'?0:1700, amount_paid:0, auto_advance:!['paid','void','uncollectible'].includes(status),
  parent:sub?{type:'subscription_details',subscription_details:{subscription:sub,metadata:stamp?{environment:stamp}:{}}}:null, ...extra});
const invoicePayment = (id, invoiceId, intent, status='open') => ({id, invoice:invoiceId, status, is_default:true, payment:{type:'payment_intent',payment_intent:intent}});
function setup({ customers=[customer('cus_1')], subscriptions=[sub('sub_1')], sessions=[], payments=[], invoices=[], invoicePayments=[], schedules=[], mapped='cus_1', override, conflict=false, kvFailure=false }={}) {
  const calls=[];
  const ctx={URL, Set, Map, encodeURIComponent, assertStripeKeyMatchesEnvironment, isForeignEnvironmentStamp, canonicalEnvironmentName, canonicalizeEnvironmentStamp,
    kvCusKey:uid=>'cusByUid:'+uid,
    assertNoCrossUserStripeIds:async()=>({ok:!conflict}),
    stripe:async(_env,path,init={})=>{
      calls.push({path,method:init.method||'GET',body:init.body?String(init.body):undefined,version:new Headers(init.headers||{}).get('Stripe-Version')});
      const custom=await override?.(path,init,calls);
      if(custom) return custom;
      const url=new URL('https://stripe.test'+path);
      const invoiceMatch=url.pathname.match(/^\/invoices\/([^/]+)(\/void)?$/);
      if(invoiceMatch) {
        const found=invoices.find(i=>i.id===invoiceMatch[1]);
        if(!found) return Response.json({error:{type:'invalid_request_error',code:'resource_missing'}},{status:404});
        if(init.method==='DELETE') {
          if(found.status!=='draft'||found.parent) return Response.json({error:{message:'cannot delete'}},{status:400});
          invoices.splice(invoices.indexOf(found),1);return Response.json({id:found.id,object:'invoice',deleted:true});
        }
        if(init.method==='POST'&&invoiceMatch[2]) {
          if(!['open','uncollectible'].includes(found.status)) return Response.json({error:{message:'cannot void'}},{status:400});
          // Stripe refuses to void an invoice with an open payment other than its default one.
          if(invoicePayments.some(r=>r.invoice===found.id&&r.status==='open'&&r.is_default!==true)) return Response.json({error:{message:'open payments'}},{status:400});
          found.status='void';found.amount_remaining=0;found.auto_advance=false;
          for(const row of invoicePayments.filter(r=>r.invoice===found.id&&r.status==='open')) {
            row.status='canceled';const p=payments.find(p=>p.id===row.payment.payment_intent);if(p)p.status='canceled';
          }
          return Response.json(found);
        }
        if(init.method==='POST') {
          if(String(init.body)!=='auto_advance=false'||!['draft','open'].includes(found.status)) return Response.json({error:{message:'refused'}},{status:400});
          found.auto_advance=false;return Response.json(found);
        }
        return Response.json(found);
      }
      if(init.method==='DELETE') {
        const s=subscriptions.find(s=>path.endsWith('/'+s.id));s.status='canceled';
        // As Stripe does: canceling turns automatic collection off on the subscription's open and draft invoices.
        for(const i of invoices.filter(i=>i.parent?.subscription_details?.subscription===s.id&&['draft','open'].includes(i.status)))i.auto_advance=false;
        return Response.json(s);
      }
      if(init.method==='POST'&&url.pathname.endsWith('/expire')) {
        const s=sessions.find(s=>url.pathname===`/checkout/sessions/${s.id}/expire`);s.status='expired';
        const p=payments.find(p=>p.id===s.payment_intent);if(p)p.status='canceled';
        return Response.json(s);
      }
      if(url.pathname==='/customers') return Response.json({data:customers,has_more:false});
      if(url.pathname==='/subscriptions') return Response.json({data:subscriptions.filter(s=>s.customer===url.searchParams.get('customer')),has_more:false});
      if(url.pathname==='/checkout/sessions') return Response.json({data:sessions.filter(s=>s.customer===url.searchParams.get('customer')),has_more:false});
      if(url.pathname==='/payment_intents') return Response.json({data:payments.filter(p=>p.customer===url.searchParams.get('customer')),has_more:false});
      if(url.pathname==='/invoices') return Response.json({data:invoices.filter(p=>p.customer===url.searchParams.get('customer')&&(!url.searchParams.get('status')||p.status===url.searchParams.get('status'))),has_more:false});
      if(url.pathname==='/invoice_payments') return Response.json({data:invoicePayments.filter(r=>r.invoice===url.searchParams.get('invoice')),has_more:false});
      if(url.pathname==='/subscription_schedules') return Response.json({data:schedules.filter(p=>p.customer===url.searchParams.get('customer')),has_more:false});
      return Response.json(customers.find(c=>path.endsWith('/'+c.id))||{}, {status:customers.some(c=>path.endsWith('/'+c.id))?200:404});
    }
  };
  vm.createContext(ctx);vm.runInContext(strip(source('../account-deletion-billing.js'))+'\nglobalThis.guard=cancelBillingBeforeDeletion;globalThis.inactiveGuard=assertInactiveBillingClear;globalThis.stopRenewals=stopRenewalsWhileDeletionPending;globalThis.preview=typeof previewUnpaidInvoicesForDeletion==="function"?previewUnpaidInvoicesForDeletion:null;',ctx);
  const env={STRIPE_SECRET_KEY:'sk_test_fixture_only',ENVIRONMENT:'qa',JOBHACKAI_KV:{get:async()=>{if(kvFailure)throw Error('cache unavailable');return null;}}};
  const input={uid:'owner',email:'owner@example.test',user:{stripe_customer_id:mapped,email:'owner@example.test'}};
  return {calls,ctx,env,input,run:()=>ctx.guard(env,input),runInactive:()=>ctx.inactiveGuard(env,input),
    stop:()=>ctx.stopRenewals(env,input),preview:()=>ctx.preview(env,input),
    writes:()=>calls.filter(c=>c.method!=='GET')};
}

for (const status of ['active','trialing','past_due','unpaid','paused','incomplete']) {
  test(`inactivity cannot cancel a ${status} subscription`,async()=>{
    const subscriptions=[sub('sub_1','cus_1',status)];
    const h=setup({subscriptions});
    await assert.rejects(h.runInactive(),/Subscription prevents inactivity deletion/);
    assert.equal(subscriptions[0].status,status);
    assert.ok(h.calls.every(call=>call.method==='GET'));
  });
}
test('inactivity leaves an open checkout and its pending payment untouched',async()=>{
  const sessions=[{...checkout(),payment_intent:'pi_1'}];
  const payments=[payment('pi_1','requires_payment_method')];
  const h=setup({subscriptions:[],sessions,payments});
  await assert.rejects(h.runInactive(),/Checkout remains open/);
  assert.equal(sessions[0].status,'open');
  assert.equal(payments[0].status,'requires_payment_method');
  assert.ok(h.calls.every(call=>call.method==='GET'));
});
test('inactivity permits settled history without changing provider records',async()=>{
  const h=setup({subscriptions:[sub('sub_old','cus_1','canceled'),sub('sub_expired','cus_1','incomplete_expired')],
    sessions:[{...checkout(),status:'complete',payment_status:'paid'}],payments:[payment()],
    invoices:[{id:'in_paid',customer:'cus_1',status:'paid'}],
    schedules:[{id:'sched_old',customer:'cus_1',status:'completed'}]});
  assert.equal((await h.runInactive()).checkedCustomers,1);
  assert.ok(h.calls.every(call=>call.method==='GET'));
});
test('inactivity checks later customer pages and cannot miss another paid subscription',async()=>{
  const h=setup({subscriptions:[sub('sub_paid','cus_2')],override:path=>{
    const u=new URL('https://x.test'+path);
    if(u.pathname==='/customers') return Response.json({data:[customer(u.searchParams.has('starting_after')?'cus_2':'cus_1')],has_more:!u.searchParams.has('starting_after')});
  }});
  await assert.rejects(h.runInactive(),/Subscription prevents inactivity deletion/);
  assert.ok(h.calls.some(call=>call.path.includes('starting_after=cus_1')));
  assert.ok(h.calls.every(call=>call.method==='GET'));
});
test('inactivity fails closed on obligations, configuration, ownership, or unavailable evidence',async()=>{
  const scenarios=[
    {payments:[payment('pi_pending','processing')]},
    {invoices:[{id:'in_open',customer:'cus_1',status:'open'}]},
    {schedules:[{id:'sched_future',customer:'cus_1',status:'not_started'}]},
    {customers:[customer('cus_1','other')]},
    {conflict:true},
    {kvFailure:true},
    {override:path=>path.startsWith('/subscriptions?')?new Response('',{status:503}):null},
  ];
  for (const options of scenarios) {
    const h=setup({subscriptions:[],...options});
    await assert.rejects(h.runInactive());
    assert.ok(h.calls.every(call=>call.method==='GET'));
  }
  for (const key of [undefined,'sk_live_fixture']) {
    const h=setup({subscriptions:[]});h.env.STRIPE_SECRET_KEY=key;
    await assert.rejects(h.runInactive());assert.equal(h.calls.length,0);
  }
});
test('inactivity can clear an account with no customer only after a successful lookup',async()=>{
  const h=setup({customers:[],subscriptions:[],mapped:null});
  assert.equal((await h.runInactive()).checkedCustomers,0);
  assert.ok(h.calls.some(call=>call.path.startsWith('/customers?')));
  assert.ok(h.calls.every(call=>call.method==='GET'));
});
test('all owned duplicate customers and nonterminal statuses are canceled', async()=>{
  const statuses=['active','trialing','past_due','unpaid','paused','incomplete','canceled','incomplete_expired'];
  const subscriptions=statuses.map((status,i)=>sub('sub_'+i,i%2?'cus_2':'cus_1',status));
  const h=setup({customers:[customer('cus_1'),customer('cus_2')],subscriptions});
  assert.equal((await h.run()).canceledSubscriptions,6);
  assert.equal(h.calls.filter(c=>c.method==='DELETE').length,6);
});
test('customer and subscription pagination both include later pages', async()=>{
  const subscriptions=[sub('sub_1'),sub('sub_2'),sub('sub_3','cus_2')];
  const h=setup({subscriptions,override:path=>{
    const u=new URL('https://x.test'+path);
    if(u.pathname==='/customers') return Response.json({data:[customer(u.searchParams.has('starting_after')?'cus_2':'cus_1')],has_more:!u.searchParams.has('starting_after')});
    if(u.pathname==='/subscriptions'&&u.searchParams.get('customer')==='cus_1')return Response.json({data:[subscriptions[u.searchParams.has('starting_after')?1:0]],has_more:!u.searchParams.has('starting_after')});
  }});
  assert.equal((await h.run()).canceledSubscriptions,3);
  assert.ok(h.calls.some(c=>c.path.includes('starting_after=cus_1')));
  assert.ok(h.calls.some(c=>c.path.includes('starting_after=sub_1')));
});
for(const [name,options] of [
  ['customer lookup fails',{override:path=>path.startsWith('/customers/')?new Response('',{status:503}):null}],
  ['subscription lookup fails',{override:path=>path.startsWith('/subscriptions?')?new Response('',{status:503}):null}],
  ['mapped customer belongs to another user',{customers:[customer('cus_1','other')]}],
  ['email-only active customer has no ownership',{customers:[customer('cus_1',null)],mapped:null}],
  ['database ownership conflicts',{conflict:true}],
  ['cache lookup fails',{kvFailure:true}],
  ['subscription ownership conflicts',{subscriptions:[{...sub('sub_1'),metadata:{firebaseUid:'other',environment:'qa'}}]}],
  ['unknown subscription state',{subscriptions:[sub('sub_1','cus_1','new_unknown_state')]}],
  ['malformed pagination',{override:path=>path.startsWith('/customers?')?Response.json({data:[],has_more:true}):null}],
])test(name+' leaves every subscription untouched',async()=>{
  const h=setup(options);await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
});
test('different explicitly owned email match is never canceled', async()=>{
  const h=setup({customers:[customer('cus_1'),customer('cus_other','other')],subscriptions:[sub('sub_1'),sub('sub_other','cus_other')]});
  assert.equal((await h.run()).canceledSubscriptions,1);assert.ok(!h.calls.some(c=>c.path.includes('cus_other')||c.path.includes('sub_other')));
});
test('a cancellation HTTP failure or success without canceled status cannot pass', async()=>{
  for(const response of [new Response('',{status:500}),Response.json(sub('sub_1'))]) {
    const h=setup({override:(_path,init)=>init.method==='DELETE'?response:null});await assert.rejects(h.run());
  }
});
test('no billing credential fails before a lookup',async()=>{const h=setup();delete h.env.STRIPE_SECRET_KEY;await assert.rejects(h.run());assert.equal(h.calls.length,0);});

test('missing or unusable cache cannot be treated as an empty billing history',async()=>{
  for(const cache of [undefined,null,{}, {get:null}]) {
    const h=setup({customers:[],subscriptions:[],mapped:null});
    h.env.JOBHACKAI_KV=cache;
    await assert.rejects(h.run(),/Billing cache unavailable/);
    assert.equal(h.calls.length,0);
  }
});

// Request/recovery behavior now runs against the actual processor and SQLite
// in account-deletion-process.test.mjs, replacing the legacy best-effort route mocks.

test('partial cancellation failure stops before further cancellation and can be retried',async()=>{
  let failedOnce=false;
  const subscriptions=[sub('sub_1'),sub('sub_2')];
  const h=setup({subscriptions,override:(path,init)=>{
    if(init.method==='DELETE'&&path.endsWith('sub_1')) subscriptions[0].status='canceled';
    if(init.method==='DELETE'&&path.endsWith('sub_2')&&!failedOnce){failedOnce=true;return new Response('',{status:503});}
  }});
  await assert.rejects(h.run());assert.equal((await h.run()).canceledSubscriptions,1);
  assert.equal(h.calls.filter(c=>c.method==='DELETE'&&c.path.endsWith('sub_1')).length,1);
});
test('later ambiguous customer aborts before canceling an earlier owned customer',async()=>{
  const h=setup({customers:[customer('cus_1'),customer('cus_2',null)],subscriptions:[sub('sub_1'),sub('sub_2','cus_2')]});
  await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
});

test('wrong or unknown Stripe mode never performs a billing request',async()=>{
  for(const [environment,key] of [['qa','sk_live_fixture'],['dev','rk_live_fixture'],['production','sk_test_fixture'],['','sk_test_fixture'],['unknown','sk_test_fixture']]){
    const h=setup();h.env.ENVIRONMENT=environment;h.env.STRIPE_SECRET_KEY=key;
    await assert.rejects(h.run());assert.equal(h.calls.length,0);
  }
});
test('foreign or unstamped nonproduction subscriptions abort all cancellation',async()=>{
  for(const stamp of ['dev','production','unknown',null]){
    const h=setup({subscriptions:[sub('sub_1'),{...sub('sub_2'),metadata:stamp?{environment:stamp}:{}}]});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
  }
});
test('production retains legacy unstamped support with a matching live key',async()=>{
  const h=setup({subscriptions:[{...sub('sub_1'),metadata:{}}]});
  h.env.ENVIRONMENT='PROD';h.env.STRIPE_SECRET_KEY='rk_live_fixture_only';
  assert.equal((await h.run()).canceledSubscriptions,1);
});

test('owned open checkout expires and its payment settles before subscription cancellation',async()=>{
  const h=setup({sessions:[{...checkout(),payment_intent:'pi_1'}],payments:[payment('pi_1','requires_payment_method')]});
  const result=await h.run();assert.equal(result.expiredCheckouts,1);assert.equal(result.canceledSubscriptions,1);
  const expire=h.calls.findIndex(c=>c.method==='POST'),cancel=h.calls.findIndex(c=>c.method==='DELETE');
  assert.ok(expire<cancel);assert.ok(h.calls.slice(expire+1,cancel).some(c=>c.path.startsWith('/payment_intents?')));
});
for(const [name,session] of [
  ['foreign environment',{...checkout(),metadata:{firebaseUid:'owner',environment:'dev'}}],
  ['missing environment',{...checkout(),metadata:{firebaseUid:'owner'}}],
  ['foreign UID',{...checkout(),metadata:{firebaseUid:'other',environment:'qa'}}],
  ['missing UID',{...checkout(),metadata:{environment:'qa'}}],
  ['foreign client reference',{...checkout(),client_reference_id:'other'}],
  ['setup mode',{...checkout(),mode:'setup'}],
  ['unknown status',{...checkout(),status:'unknown'}],
  ['unknown payment status',{...checkout(),payment_status:'unknown'}],
  ['completed unpaid',{...checkout(),status:'complete'}],
])test(`${name} checkout stops every billing mutation`,async()=>{
  const h=setup({sessions:[session]});await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
});
test('email-only customer with open checkout cannot be silently skipped',async()=>{
  const h=setup({customers:[customer('cus_1',null)],mapped:null,subscriptions:[],sessions:[checkout()]});
  await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
});
for(const status of ['requires_payment_method','requires_confirmation','requires_action','processing','requires_capture','unknown']) {
  test(`${status} unattached payment blocks identity eligibility without canceling a charge`,async()=>{
    const h=setup({payments:[payment('pi_1',status)]});await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
  });
}
test('historical paid and expired checkout sessions and settled payments do not block deletion',async()=>{
  const h=setup({sessions:[{...checkout('cs_old'),status:'complete',payment_status:'paid',metadata:{}},{...checkout('cs_expired'),status:'expired',metadata:{}}],payments:[payment(),payment('pi_canceled','canceled')]});
  assert.equal((await h.run()).expiredCheckouts,0);
});
test('later customer ambiguity is discovered before expiring an earlier checkout',async()=>{
  const h=setup({customers:[customer('cus_1'),customer('cus_2')],sessions:[checkout(),{...checkout('cs_2','cus_2'),metadata:{firebaseUid:'owner',environment:'dev'}}]});
  await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
});
test('an expiration HTTP error, timeout or mismatched success never reaches cancellation',async()=>{
  for(const outcome of ['http','timeout','mismatch','open']) {
    const h=setup({sessions:[checkout()],override:(_path,init)=>{
      if(init.method!=='POST')return;
      if(outcome==='timeout')throw Error('timeout');
      if(outcome==='http')return new Response('',{status:409});
      return Response.json({...checkout(outcome==='mismatch'?'cs_other':'cs_1'),status:outcome==='open'?'open':'expired'});
    }});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
  }
});
test('expiration response alone cannot hide a still-open session or unsettled payment',async()=>{
  for(const lingering of ['session','payment']) {
    const sessions=[{...checkout(),payment_intent:'pi_1'}],payments=[payment('pi_1','requires_payment_method')];
    const h=setup({sessions,payments,override:(_path,init)=>{
      if(init.method==='POST') {
        if(lingering==='payment')sessions[0].status='expired';
        return Response.json({...sessions[0],status:'expired'});
      }
    }});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method==='DELETE').length,0);
  }
});
test('subscription appearing during checkout expiration is rescanned and canceled',async()=>{
  const subscriptions=[],sessions=[checkout()];
  const h=setup({subscriptions,sessions,override:(_path,init)=>{
    if(init.method==='POST')subscriptions.push(sub('sub_raced'));
  }});
  assert.equal((await h.run()).canceledSubscriptions,1);assert.equal(subscriptions[0].status,'canceled');
});
test('final billing rescan rejects a new pending payment after subscription cancellation',async()=>{
  const payments=[];
  const h=setup({payments,override:(_path,init)=>{if(init.method==='DELETE')payments.push(payment('pi_late','processing'));}});
  await assert.rejects(h.run(),/Payment remains unsettled/);assert.equal(h.calls.filter(c=>c.method==='DELETE').length,1);
});
test('checkout and payment pagination inspect later-page pending resources',async()=>{
  for(const endpoint of ['/checkout/sessions','/payment_intents']) {
    const h=setup({override:path=>{
      const u=new URL('https://x.test'+path);if(u.pathname!==endpoint)return;
      const later=u.searchParams.has('starting_after');
      return Response.json({data:endpoint==='/checkout/sessions'?[{...checkout(later?'cs_pending':'cs_paid'),status:'complete',payment_status:later?'unpaid':'paid'}]:[payment(later?'pi_pending':'pi_paid',later?'processing':'succeeded')],has_more:!later});
    }});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);assert.ok(h.calls.some(c=>c.path.includes('starting_after=')));
  }
});

test('unstamped or unknown-state invoices in QA block deletion before every mutation',async()=>{
  for(const status of ['draft','open','uncollectible','unknown']) {
    const h=setup({sessions:[checkout()],invoices:[{id:'in_1',customer:'cus_1',status}]});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
  }
});
test('future or active schedules block deletion even without a live subscription',async()=>{
  for(const status of ['not_started','active','unknown']) {
    const h=setup({subscriptions:[],schedules:[{id:'sub_sched_1',customer:'cus_1',status}]});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
  }
});
test('settled invoice/schedule history permits cancellation without financial-history mutation',async()=>{
  const h=setup({invoices:['paid','void'].map((status,i)=>({id:'in_'+i,customer:'cus_1',status})),schedules:['completed','released','canceled'].map((status,i)=>({id:'sub_sched_'+i,customer:'cus_1',status}))});
  assert.equal((await h.run()).canceledSubscriptions,1);
  assert.deepEqual(h.calls.filter(c=>c.method!=='GET').map(c=>c.path),['/subscriptions/sub_1']);
});
test('later-page invoices and schedules are not skipped',async()=>{
  for(const endpoint of ['/invoices','/subscription_schedules']) {
    const h=setup({override:path=>{
      const u=new URL('https://x.test'+path);if(u.pathname!==endpoint)return;
      const later=u.searchParams.has('starting_after');
      return Response.json({data:[{id:later?'later':'first',customer:'cus_1',status:endpoint==='/invoices'?(later?'open':'paid'):(later?'not_started':'canceled')}],has_more:!later});
    }});
    await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
    assert.ok(h.calls.some(c=>c.path.includes('starting_after=first')));
  }
});
test('invoice or schedule API failure and foreign customer responses fail closed',async()=>{
  for(const endpoint of ['/invoices','/subscription_schedules']) {
    for(const mode of ['unavailable','wrong_customer','malformed']) {
      const h=setup({override:path=>{
        if(!path.startsWith(endpoint+'?'))return;
        if(mode==='unavailable')return new Response('',{status:503});
        if(mode==='malformed')return Response.json({data:[]});
        return Response.json({data:[{id:'wrong',customer:'other',status:endpoint==='/invoices'?'paid':'canceled'}],has_more:false});
      }});
      await assert.rejects(h.run());assert.equal(h.calls.filter(c=>c.method!=='GET').length,0);
    }
  }
});
test('late invoice or schedule after cancellation still prevents identity eligibility',async()=>{
  for(const kind of ['invoice','schedule']) {
    const invoices=[],schedules=[];
    const h=setup({invoices,schedules,override:(_path,init)=>{
      if(init.method!=='DELETE')return;
      if(kind==='invoice')invoices.push({id:'in_late',customer:'cus_1',status:'draft'});
      else schedules.push({id:'sub_sched_late',customer:'cus_1',status:'not_started'});
    }});
    // A one-off invoice is not proven to be this environment's in QA.
    await assert.rejects(h.run(),/requires reconciliation|ownership unverified/);assert.equal(h.calls.filter(c=>c.method==='DELETE').length,1);
  }
});

// ── Owner decision O9 (QA-F34): a deletion the owner asked for forgives the
// unpaid invoices of customers proven to be theirs, after its subscriptions
// are canceled. Everything not proven, and any payment still moving money,
// holds the deletion with no write at all.
const pastDue = () => ({subscriptions:[sub('sub_1','cus_1','past_due')],invoices:[invoice('in_1','open')],
  invoicePayments:[invoicePayment('inpay_1','in_1','pi_inv')],payments:[payment('pi_inv','requires_payment_method')]});
test('an owned open invoice is voided after its subscription is canceled, and its waiting payment ends',async()=>{
  const o=pastDue();const h=setup(o);
  const result=await h.run();
  assert.equal(result.canceledSubscriptions,1);assert.equal(result.voidedInvoices,1);
  assert.equal(o.invoices[0].status,'void');assert.equal(o.payments[0].status,'canceled');
  const writes=h.writes().map(c=>c.method+' '+c.path);
  assert.deepEqual(writes,['DELETE /subscriptions/sub_1','POST /invoices/in_1/void'],'cancel first, then void, nothing else');
  for(const call of h.calls.filter(c=>/^\/invoice(s|_payments)/.test(c.path))) assert.equal(call.version,'2025-03-31.basil');
});
test('an uncollectible invoice is voided too, and the amounts forgiven are only those of owned invoices',async()=>{
  const invoices=[invoice('in_1','uncollectible'),invoice('in_paid','paid'),invoice('in_void','void')];
  const h=setup({invoices});
  assert.equal((await h.run()).voidedInvoices,1);
  assert.deepEqual(invoices.map(i=>i.status),['void','paid','void']);
  assert.deepEqual(h.writes().map(c=>c.path),['/subscriptions/sub_1','/invoices/in_1/void']);
});
test('a subscription draft is inert once canceled; an older draft with collection still on gets it turned off',async()=>{
  const invoices=[invoice('in_draft','draft'),invoice('in_old','draft',{sub:'sub_old'}),invoice('in_inert','draft',{auto_advance:false})];
  const h=setup({subscriptions:[sub('sub_1'),sub('sub_old','cus_1','canceled')],invoices});
  assert.equal((await h.run()).pausedInvoices,1);
  assert.deepEqual(invoices.map(i=>i.status+':'+i.auto_advance),['draft:false','draft:false','draft:false']);
  assert.deepEqual(h.writes().map(c=>c.method+' '+c.path+(c.body?' '+c.body:'')),['DELETE /subscriptions/sub_1','POST /invoices/in_old auto_advance=false']);
});
test('in production a one-off draft is deleted and a one-off open invoice voided',async()=>{
  const invoices=[invoice('in_draft','draft',{sub:null}),invoice('in_open','open',{sub:null})];
  const h=setup({subscriptions:[{...sub('sub_1'),metadata:{}}],invoices});
  h.env.ENVIRONMENT='PROD';h.env.STRIPE_SECRET_KEY='rk_live_fixture_only';
  const result=await h.run();assert.equal(result.deletedInvoices,1);assert.equal(result.voidedInvoices,1);
  assert.deepEqual(invoices.map(i=>i.id+':'+i.status),['in_open:void']);
});
for(const status of ['processing','requires_capture']) {
  test(`a ${status} invoice payment holds the deletion with no write`,async()=>{
    const o=pastDue();o.payments[0].status=status;const h=setup(o);
    await assert.rejects(h.run(),/Payment remains unsettled/);
    assert.equal(h.writes().length,0);assert.equal(o.invoices[0].status,'open');assert.equal(o.subscriptions[0].status,'past_due');
  });
}
for(const status of ['requires_payment_method','requires_confirmation','requires_action']) {
  test(`a waiting (${status}) payment of a voidable invoice does not hold the deletion`,async()=>{
    const o=pastDue();o.payments[0].status=status;const h=setup(o);
    assert.equal((await h.run()).voidedInvoices,1);assert.equal(o.payments[0].status,'canceled');
  });
}
test('a payment that only claims to be the waiting one, but belongs to another account or environment, still holds',async()=>{
  for(const metadata of [{firebaseUid:'other'},{environment:'dev'}]) {
    const o=pastDue();o.payments[0].metadata=metadata;const h=setup(o);
    await assert.rejects(h.run());assert.equal(h.writes().length,0);
  }
});
test('a payment that started after the first scan is found again before any void',async()=>{
  const o=pastDue();const h=setup({...o,override:(path,init)=>{if(init.method==='DELETE'&&path.startsWith('/subscriptions/'))o.payments[0].status='processing';}});
  await assert.rejects(h.run(),/Payment remains unsettled/);
  assert.deepEqual(h.writes().map(c=>c.path),['/subscriptions/sub_1'],'canceled, but nothing voided');assert.equal(o.invoices[0].status,'open');
});
test('a partly paid invoice holds the deletion with no write',async()=>{
  for(const variant of ['amount','payment']) {
    const o=pastDue();
    if(variant==='amount')o.invoices[0].amount_paid=500;else o.invoicePayments.push(invoicePayment('inpay_2','in_1','pi_paid','paid'));
    const h=setup(o);await assert.rejects(h.run(),/partially paid/);assert.equal(h.writes().length,0);
  }
});
test('an open invoice payment that is not a PaymentIntent, or an unknown payment state, holds with no write',async()=>{
  for(const row of [{id:'inpay_x',invoice:'in_1',status:'open',payment:{type:'out_of_band_payment'}},{...invoicePayment('inpay_x','in_1','pi_x'),status:'mystery'},{...invoicePayment('inpay_x','in_other','pi_x')}]) {
    const h=setup({invoices:[invoice('in_1','open')],override:path=>path.startsWith('/invoice_payments?')?Response.json({data:[row],has_more:false}):null});
    await assert.rejects(h.run());assert.equal(h.writes().length,0);
  }
});
test('an invoice of another environment, or unstamped in QA, holds with no write',async()=>{
  for(const stamp of ['dev','production',null]) {
    const invoices=[invoice('in_1','open',{stamp})];const h=setup({invoices});
    await assert.rejects(h.run(),/ownership unverified/);assert.equal(h.writes().length,0);assert.equal(invoices[0].status,'open');
  }
});
test('an ownerless customer sharing the address keeps its invoice and holds the deletion',async()=>{
  const invoices=[invoice('in_theirs','open',{customer:'cus_2',sub:null})];
  const h=setup({customers:[customer('cus_1'),customer('cus_2',null)],invoices});
  await assert.rejects(h.run(),/requires reconciliation/);assert.equal(h.writes().length,0);assert.equal(invoices[0].status,'open');
});
test('another account\'s customer sharing the address is never read for invoices or written',async()=>{
  const invoices=[invoice('in_theirs','open',{customer:'cus_other'})];
  const h=setup({customers:[customer('cus_1'),customer('cus_other','other')],invoices});
  assert.equal((await h.run()).voidedInvoices,0);assert.equal(invoices[0].status,'open');
  assert.ok(!h.calls.some(c=>c.path.includes('cus_other')||c.path.includes('in_theirs')));
});
test('a refused or unanswered void holds the deletion; a lost answer counts only when a fresh read shows void',async()=>{
  for(const outcome of ['refused','timeout','lost']) {
    const o=pastDue();
    const h=setup({...o,override:(path,init)=>{
      if(!(init.method==='POST'&&path.endsWith('/void')))return;
      if(outcome==='refused')return new Response('',{status:400});
      if(outcome==='lost'){o.invoices[0].status='void';o.payments[0].status='canceled';}
      throw Error('timeout');
    }});
    if(outcome==='lost') assert.equal((await h.run()).voidedInvoices,1);
    else { await assert.rejects(h.run(),/settlement unconfirmed/);assert.equal(o.invoices[0].status,'open'); }
  }
});
test('a void answered as success while the invoice stays open does not pass the final scan',async()=>{
  const o=pastDue();
  const h=setup({...o,override:(path,init)=>init.method==='POST'&&path.endsWith('/void')?Response.json({...o.invoices[0],status:'void'}):null});
  // The waiting payment was never canceled: the final payment rescan holds first.
  await assert.rejects(h.run(),/Payment remains unsettled/);
});
test('a void answered with success but not void is confirmed by a fresh read, and holds when it is still open',async()=>{
  const o=pastDue();
  const h=setup({...o,override:(path,init)=>init.method==='POST'&&path.endsWith('/void')?Response.json({...o.invoices[0]}):null});
  await assert.rejects(h.run(),/Invoice settlement unconfirmed/);
  assert.deepEqual(h.writes().map(c=>c.path),['/subscriptions/sub_1','/invoices/in_1/void'],'nothing after the unconfirmed void');
});
test('a payment that starts after the void is caught by the final payment rescan',async()=>{
  const o=pastDue();
  const h=setup({...o,override:(path,init)=>{if(init.method==='POST'&&path.endsWith('/void'))o.payments.push(payment('pi_new','processing'));}});
  await assert.rejects(h.run(),/Payment remains unsettled/);
  assert.equal(o.invoices[0].status,'void');
});
test('an open invoice payment that is not the default one holds before any write',async()=>{
  const o=pastDue();o.invoicePayments.push({...invoicePayment('inpay_2','in_1','pi_extra'),is_default:false});o.payments.push(payment('pi_extra','requires_payment_method'));
  const h=setup(o);
  await assert.rejects(h.run(),/requires reconciliation/);
  assert.equal(h.writes().length,0);assert.equal(o.invoices[0].status,'open');assert.equal(o.subscriptions[0].status,'past_due');
});
test('nothing is forgiven on one customer while another owned customer holds the deletion',async()=>{
  const o={customers:[customer('cus_1'),customer('cus_2')],subscriptions:[sub('sub_1','cus_1','past_due'),sub('sub_2','cus_2','past_due')],
    invoices:[invoice('in_1','open'),invoice('in_2','open',{customer:'cus_2',sub:'sub_2'})],
    invoicePayments:[invoicePayment('inpay_1','in_1','pi_1'),invoicePayment('inpay_2','in_2','pi_2')],
    payments:[payment('pi_1','requires_payment_method'),payment('pi_2','requires_payment_method','cus_2')]};
  const h=setup({...o,override:(path,init)=>{if(init.method==='DELETE'&&path==='/subscriptions/sub_2')o.payments[1].status='processing';}});
  await assert.rejects(h.run(),/Payment remains unsettled/);
  assert.ok(!h.writes().some(c=>c.path.includes('/invoices/')),'no invoice of either customer is voided');
  assert.deepEqual(o.invoices.map(i=>i.status),['open','open']);
});
test('an invoice stamped for another account holds the deletion, is never paused, and makes the preview unknown',async()=>{
  const theirs=()=>({...invoice('in_1','open'),parent:{type:'subscription_details',subscription_details:{subscription:'sub_x',metadata:{environment:'qa',firebaseUid:'other'}}}});
  const h=setup({invoices:[theirs()]});
  await assert.rejects(h.run(),/Invoice ownership conflict/);assert.equal(h.writes().length,0);
  const held=setup({subscriptions:[],invoices:[theirs()]});
  const result=await held.stop();assert.equal(result.unprovable,1);assert.equal(result.pausedInvoices,0);assert.equal(held.writes().length,0);
  assert.equal(await setup({invoices:[theirs()]}).preview(),null);
});
test('an invoice whose paid amount is missing or malformed holds with no write',async()=>{
  for(const amount_paid of [undefined,'0',-1,1.5]) {
    const o=pastDue();o.invoices[0].amount_paid=amount_paid;const h=setup(o);
    await assert.rejects(h.run(),/Invalid billing invoice/);assert.equal(h.writes().length,0);
  }
});
test('an invoice that appears after the void is held, never settled by a later write in the same run',async()=>{
  const o=pastDue();
  const h=setup({...o,override:(path,init)=>{if(init.method==='POST'&&path.endsWith('/void'))o.invoices.push(invoice('in_late','open'));}});
  await assert.rejects(h.run(),/requires reconciliation/);
  assert.deepEqual(h.writes().map(c=>c.path),['/subscriptions/sub_1','/invoices/in_1/void']);
});
test('a repeated request settles nothing twice',async()=>{
  const o=pastDue();const h=setup(o);
  await h.run();const before=h.writes().length;
  const again=await h.run();
  assert.equal(again.voidedInvoices,0);assert.equal(again.canceledSubscriptions,0);assert.equal(h.writes().length,before);
});
test('a retry after a refused void voids exactly once',async()=>{
  const o=pastDue();let refuse=true;
  const h=setup({...o,override:(path,init)=>{if(init.method==='POST'&&path.endsWith('/void')&&refuse){refuse=false;return new Response('',{status:503});}}});
  await assert.rejects(h.run());assert.equal(o.invoices[0].status,'open');
  assert.equal((await h.run()).voidedInvoices,1);
  assert.equal(h.calls.filter(c=>c.method==='POST'&&c.path.endsWith('/void')).length,2,'the refused try and one real void');
  assert.equal(h.calls.filter(c=>c.method==='DELETE').length,1,'the subscription is canceled once');
});
test('inactivity never settles an invoice: an owned unpaid invoice holds with reads only',async()=>{
  for(const status of ['draft','open','uncollectible']) {
    const h=setup({subscriptions:[],invoices:[invoice('in_1',status)]});
    await assert.rejects(h.runInactive(),/requires reconciliation/);assert.equal(h.writes().length,0);
  }
});

// While a held deletion waits, its owned open invoices are not collected:
// automatic collection is turned off; nothing is voided.
test('the held deletion stop turns automatic collection off on owned open invoices only',async()=>{
  const invoices=[invoice('in_1','open'),invoice('in_off','open',{auto_advance:false}),invoice('in_dev','open',{stamp:'dev'}),
    invoice('in_unstamped','open',{sub:null}),invoice('in_paid','paid'),invoice('in_theirs','open',{customer:'cus_other'})];
  // Renewal itself is covered with the processor in account-deletion-process.test.mjs.
  const h=setup({customers:[customer('cus_1'),customer('cus_other','other')],subscriptions:[],invoices});
  const result=await h.stop();
  // The unstamped one cannot be proven to be QA's: reported, never written.
  assert.equal(result.pausedInvoices,1);assert.equal(result.unconfirmed,0);assert.equal(result.unprovable,1);
  assert.equal(result.collectionUnconfirmed,0);
  assert.deepEqual(h.writes().map(c=>c.path+' '+(c.body||'')),['/invoices/in_1 auto_advance=false']);
  assert.ok(invoices.every(i=>i.status!=='void'),'nothing is voided while the deletion waits');
});
test('a failed collection pause is reported unconfirmed, and a read that shows it off counts',async()=>{
  for(const outcome of ['refused','already_off']) {
    const invoices=[invoice('in_1','open')];
    const h=setup({subscriptions:[],invoices,override:(path,init)=>{
      if(!(init.method==='POST'&&path==='/invoices/in_1'))return;
      if(outcome==='already_off')invoices[0].auto_advance=false;
      return new Response('',{status:503});
    }});
    const result=await h.stop();
    assert.equal(result.pausedInvoices,outcome==='already_off'?1:0);assert.equal(result.collectionUnconfirmed,outcome==='already_off'?0:1);
    assert.equal(result.unconfirmed,0,'renewal is not misreported');
  }
  // An invoice lookup that fails is reported apart from renewal as well.
  const h=setup({subscriptions:[],override:path=>path.startsWith('/invoices?')?new Response('',{status:503}):null});
  const result=await h.stop();assert.equal(result.collectionUnconfirmed,1);assert.equal(result.unconfirmed,0);
});

// The dialog's amount: read only, owned and provable invoices only.
test('the deletion preview sums what the deletion would forgive, by currency, with reads only',async()=>{
  const invoices=[invoice('in_1','open'),invoice('in_2','uncollectible',{amount_remaining:300}),invoice('in_eur','open',{currency:'eur',amount_remaining:900}),
    invoice('in_paid','paid'),invoice('in_draft','draft'),invoice('in_dev','open',{stamp:'dev'}),invoice('in_theirs','open',{customer:'cus_other'}),
    invoice('in_ownerless','open',{customer:'cus_2'})];
  const h=setup({customers:[customer('cus_1'),customer('cus_other','other'),customer('cus_2',null)],invoices});
  assert.deepEqual(JSON.parse(JSON.stringify(await h.preview())),[{currency:'usd',amountDue:2000},{currency:'eur',amountDue:900}]);
  assert.equal(h.writes().length,0);
});
test('the deletion preview is empty with nothing unpaid and unknown when anything cannot be read',async()=>{
  assert.deepEqual(JSON.parse(JSON.stringify(await setup().preview())),[]);
  for(const options of [{kvFailure:true},{override:path=>path.startsWith('/invoices?')?new Response('',{status:503}):null},
    {invoices:[invoice('in_1','open',{amount_remaining:-5})]},{invoices:[invoice('in_1','open',{currency:'bad currency'})]}]) {
    const h=setup(options);assert.equal(await h.preview(),null);assert.equal(h.writes().length,0);
  }
  const h=setup();h.env.STRIPE_SECRET_KEY='sk_live_fixture';assert.equal(await h.preview(),null);assert.equal(h.calls.length,0);
});
