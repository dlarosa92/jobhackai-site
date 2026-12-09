// Run against an actual `wrangler pages functions build` output. This verifies
// Pages routing, middleware order, shared context.data and real JWT verification.
// All provider requests are intercepted; no credentials or live services used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deadlineBinding } from './voice-deadline-fixture.mjs';
import { pathToFileURL } from 'node:url';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { beginDeletionAdmission } from '../account-deletion-admission.js';

if (!globalThis.crypto) globalThis.crypto=webcrypto;
const bundle=process.env.JOBHACKAI_FUNCTIONS_BUNDLE;
if (!bundle) throw Error('Set JOBHACKAI_FUNCTIONS_BUNDLE to the freshly compiled Pages Worker');
const worker=(await import(pathToFileURL(bundle).href)).default;
const pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.subtle.exportKey('jwk',pair.publicKey),kid:'local-fixture',alg:'RS256',use:'sig'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000);
const unsigned=encode({alg:'RS256',kid:jwk.kid})+'.'+encode({sub:'owner',user_id:'owner',aud:'fixture',iss:'https://securetoken.google.com/fixture',iat:now,exp:now+600});
const signature=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(unsigned));
const token=unsigned+'.'+Buffer.from(signature).toString('base64url');

test('compiled Pages Worker enforces admission before real checkout handlers and preserves security headers',async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const calls=[];
  globalThis.fetch=async input=>{
    const url=String(input instanceof Request?input.url:input);calls.push(url);
    assert.equal(url,'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com','no live provider requests allowed');
    return Response.json({keys:[jwk]});
  };
  const db=sqliteD1();t.after(()=>db.close());
  db.exec(readFileSync(new URL('../../../db/migrations/028_account_deletion_recovery.sql',import.meta.url),'utf8'));
  const env={JOBHACKAI_DB:db,FIREBASE_PROJECT_ID:'fixture',ENVIRONMENT:'qa',STRIPE_SECRET_KEY:'sk_test_fixture',FRONTEND_URL:'https://qa.jobhackai.io',ASSETS:{fetch:async()=>new Response('fixture asset')}};
  const waits=[];
  const context={waitUntil(p){waits.push(p);},passThroughOnException(){throw Error('fail open forbidden');}};
  const run=(path,bearer=token,method='POST')=>worker.fetch(new Request('https://qa.jobhackai.io'+path,{method,headers:{Authorization:'Bearer '+bearer},...(method==='POST'?{body:'{}'}:{})}),env,context);
  const before=await run('/api/stripe-checkout');
  assert.equal(before.status,422,await before.clone().text());
  assert.equal(await db.prepare("SELECT state FROM account_operation_claims WHERE auth_id='owner'").first('state'),'finished');
  await beginDeletionAdmission(env,{origin:'user_request',uid:'owner'});
  for (const [path,method] of [['/api/stripe-checkout','POST'],['/api/upgrade-plan','POST'],['/api/plan/me','GET']]) {
    const result=await run(path,token,method);
    assert.equal(result.status,409);assert.equal((await result.json()).error,'account_deletion_pending');
    assert.equal(result.headers.get('x-qa-mw'),'hit');
    assert.match(result.headers.get('cache-control'),/no-store/);
    assert.equal(result.headers.get('x-content-type-options'),'nosniff');
  }
  assert.equal((await run('/api/upgrade-plan','invalid')).status,401);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM account_operation_claims').first('n'),1);
  assert.equal(calls.length,1,'real verifier uses one fixture JWKS fetch and no Stripe request');
  await Promise.all(waits);
});

// One deletion request through the compiled Pages Worker, signed in as owner
// with the given token claims; every provider request is a fixture. `live` is
// what Firebase's account lookup returns for the owner. `refused`: the
// status the request is expected to be refused with, saving nothing.
async function compiledDeletion(t,{claims,migrations=[],live={},refused=null}) {
  const db=sqliteD1();t.after(()=>db.close());
  const sql=name=>readFileSync(new URL('../../../db/'+name,import.meta.url),'utf8');
  db.exec(sql('schema.sql'));
  for(const name of ['002_add_feature_daily_usage','006_linkedin_runs','008_add_cookie_consents','009_role_templates',
    '024_collected_payments','025_checkout_attribution','026_payment_campaign_links','027_analytics_delivery','028_account_deletion_recovery',
    ...migrations]) {
    db.exec(sql('migrations/'+name+'.sql'));
  }
  const head=encode({alg:'RS256',kid:jwk.kid})+'.'+encode({sub:'owner',user_id:'owner',aud:'fixture',
    iss:'https://securetoken.google.com/fixture',iat:now,exp:now+600,...claims});
  const owner=head+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(head))).toString('base64url');
  const cover=readFileSync(new URL('../../api/cover-letter/generate.js',import.meta.url),'utf8');
  db.exec(cover.match(/`(CREATE TABLE IF NOT EXISTS cover_letter_history[\s\S]+?)`/)[1]);
  db.exec("INSERT INTO users(id,auth_id,email) VALUES(1,'owner','owner@example.test')");
  const pem='-----BEGIN PRIVATE KEY-----\n'+Buffer.from(await crypto.subtle.exportKey('pkcs8',pair.privateKey)).toString('base64')+'\n-----END PRIVATE KEY-----';
  let exists=true;const calls=[],originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  globalThis.fetch=async(input,init={})=>{
    const url=String(input instanceof Request?input.url:input);calls.push(url);
    if(url==='https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')return Response.json({keys:[jwk]});
    if(url.startsWith('https://api.stripe.com/v1/customers?'))return Response.json({data:[],has_more:false});
    if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture-admin-token'});
    if(url==='https://identitytoolkit.googleapis.com/v1/projects/fixture/accounts:lookup') {
      assert.deepEqual(JSON.parse(init.body),{localId:['owner']});return Response.json(exists?{users:[{localId:'owner',...live}]}:{});
    }
    if(url==='https://identitytoolkit.googleapis.com/v1/projects/fixture/accounts:delete') {
      assert.deepEqual(JSON.parse(init.body),{localId:'owner'});
      assert.equal(await db.prepare('SELECT phase FROM account_deletion_jobs').first('phase'),'billing_verified');
      exists=false;return Response.json({});
    }
    throw Error('Unexpected fixture request: '+url);
  };
  const env={DB:db,JOBHACKAI_KV:{get:async()=>null,delete:async()=>{}},FIREBASE_PROJECT_ID:'fixture',
    FIREBASE_SERVICE_ACCOUNT_JSON:JSON.stringify({project_id:'fixture',client_email:'fixture@fixture.iam.gserviceaccount.com',private_key:pem}),
    ENVIRONMENT:'qa',STRIPE_SECRET_KEY:'sk_test_fixture',FRONTEND_URL:'https://qa.jobhackai.io',ASSETS:{fetch:async()=>new Response('fixture asset')}};
  // Deletion work must be finished before the answer: the endpoint may only
  // register a hold that is already released when the response is returned.
  const holds=[];let held=0;
  const context={waitUntil(p){held++;holds.push(Promise.resolve(p).then(()=>{held--;}));},passThroughOnException(){throw Error('fail open forbidden');}};
  const response=await worker.fetch(new Request('https://qa.jobhackai.io/api/user/delete',{
    method:'POST',headers:{Authorization:'Bearer '+owner},body:JSON.stringify({uid:'other'})
  }),env,context);
  if(refused) {
    assert.equal(response.status,refused,await response.clone().text());
    for(const table of ['account_deletion_admissions','account_deletion_jobs','account_deletion_notifications','deleted_auth_ids']) {
      assert.equal(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n'),0,table);
    }
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM users').first('n'),1);assert.equal(exists,true);
    assert.deepEqual(calls.filter(url=>!/securetoken|oauth2|accounts:lookup/.test(url)),[],'only the token check and the account lookup');
    globalThis.fetch=originalFetch;
    return db;
  }
  await Promise.resolve();assert.equal(holds.length,1);assert.equal(held,0,'Deletion must persist before answering');
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM users').first('n'),0,'erased before the answer');
  assert.equal(response.status,200,await response.clone().text());assert.equal((await response.json()).status,'complete');
  assert.equal(response.headers.get('x-qa-mw'),'hit');assert.match(response.headers.get('cache-control'),/no-store/);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM users').first('n'),0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM account_operation_claims').first('n'),0);
  assert.equal(calls.filter(url=>url.endsWith('accounts:delete')).length,1);
  globalThis.fetch=originalFetch;
  return db;
}

test('compiled deletion route verifies JWT and runs durable cleanup without admitting itself as account work',async t=>{
  // A verified address gets the completion notice, with or without the
  // unverified address mark (migration 039).
  for (const migrations of [[],['039_deletion_unverified_address']]) {
    const db=await compiledDeletion(t,{claims:{email:'owner@example.test',email_verified:true},migrations});
    assert.equal(await db.prepare('SELECT state FROM account_deletion_notifications').first('state'),'pending');
  }
});

// A token that says unverified is checked against the live account; it is
// marked only when that account is still the same unverified password account.
const unverifiedClaims={email:'owner@example.test',email_verified:false,auth_time:now,firebase:{sign_in_provider:'password'}};
const unverifiedAccount={email:'owner@example.test',providerUserInfo:[{providerId:'password'}],validSince:String(now-60)};
test('compiled deletion route deletes an unverified account and sends no email to its address',async t=>{
  const db=await compiledDeletion(t,{claims:unverifiedClaims,live:unverifiedAccount,migrations:['039_deletion_unverified_address']});
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM account_deletion_notifications').first('n'),0);
  assert.equal(await db.prepare("SELECT email_unverified FROM account_deletion_admissions WHERE origin='user_request'").first('email_unverified'),1);
  // No trial, payment or customer: the uid tombstone keeps no address hash.
  assert.equal(await db.prepare("SELECT email FROM deleted_auth_ids WHERE auth_id='owner'").first('email'),null);
});

test('compiled deletion route refuses an unverified token whose account was verified or taken over since, saving nothing',async t=>{
  for(const live of [{...unverifiedAccount,emailVerified:true},{...unverifiedAccount,emailVerified:true,providerUserInfo:[{providerId:'google.com'}]}]) {
    await compiledDeletion(t,{claims:unverifiedClaims,live,migrations:['039_deletion_unverified_address'],refused:401});
  }
});

test('compiled managed voice route keeps its cutover gate, verifies JWT ownership and closes the recorded provider call',async t=>{
  const db=sqliteD1();t.after(()=>db.close());
  for(const name of ['schema.sql','migrations/028_account_deletion_recovery.sql','migrations/035_voice_audio_readiness.sql']) db.exec(readFileSync(new URL('../../../db/'+name,import.meta.url),'utf8'));
  db.exec("INSERT INTO users(id,auth_id,email) VALUES(1,'owner','owner@example.test')");
  const env={DB:db,FIREBASE_PROJECT_ID:'fixture',ENVIRONMENT:'qa',VOICE_INTERVIEW_ENABLED:'true',OPENAI_API_KEY:'sk_fixture_only',
    FRONTEND_URL:'https://qa.jobhackai.io',ASSETS:{fetch:async()=>new Response('fixture asset')}};
  env.VOICE_DEADLINES=deadlineBinding(db);
  const waits=[],calls=[],originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const context={waitUntil(p){waits.push(p);void p.catch(()=>{});},passThroughOnException(){throw Error('fail open forbidden');}};
  const flush=async()=>{let offset=0;while(offset<waits.length){const pending=waits.slice(offset);offset=waits.length;await Promise.all(pending);}};
  globalThis.fetch=async(input,init={})=>{
    const url=String(input instanceof Request?input.url:input);
    if(url==='https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')return Response.json({keys:[jwk]});
    calls.push(url);assert.ok(waits.length>0,'provider work registered before dispatch');
    if(url==='https://api.openai.com/v1/realtime/calls') {
      assert.equal((await db.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first()).free_session_used,0);
      assert.equal(init.body.get('sdp'),'v=0 offer');
      return new Response('v=0 answer',{status:201,headers:{Location:'/v1/realtime/calls/rtc_compiled'}});
    }
    assert.equal(url,'https://api.openai.com/v1/realtime/calls/rtc_compiled/hangup');return new Response(null,{status:200});
  };
  const sessionId='11111111-1111-4111-8111-111111111111';
  const run=body=>worker.fetch(new Request('https://qa.jobhackai.io/api/voice/connection',{
    method:'POST',headers:{Authorization:'Bearer '+token,Origin:'https://qa.jobhackai.io','Content-Type':'application/json'},body:JSON.stringify({sessionId,...body})
  }),env,context);
  assert.equal((await run({action:'open',sdp:'v=0 offer',role:'Engineer'})).status,404);await flush();assert.equal(calls.length,0);
  env.VOICE_MANAGED_CALLS_ENABLED='true';
  delete env.VOICE_DEADLINES;
  const unavailable=await run({action:'open',sdp:'v=0 offer',role:'Engineer',audioCheck:true});await flush();
  assert.equal(unavailable.status,409);assert.equal((await unavailable.json()).reason,'voice_connection_deadline_unavailable');
  assert.equal(calls.length,0,'missing scheduler must not create a provider call');
  assert.equal((await db.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first()).free_session_used,0);
  env.VOICE_DEADLINES=deadlineBinding(db);
  const oldIssuer=await worker.fetch(new Request('https://qa.jobhackai.io/api/voice/session',{
    method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({role:'Engineer',startRequestId:sessionId})
  }),env,context);
  assert.equal(oldIssuer.status,409);assert.equal((await oldIssuer.json()).reason,'voice_transport_updated');await flush();
  assert.equal(calls.length,0,'cutover must stop the old reusable-credential issuer');
  const opened=await run({action:'open',sdp:'v=0 offer',role:'Engineer',uid:'other',audioCheck:true});
  assert.equal(opened.status,200,await opened.clone().text());const payload=await opened.json();await flush();
  assert.equal(payload.sdp,'v=0 answer');assert.equal(payload.clientSecret,undefined);assert.equal(payload.providerCallId,undefined);
  assert.equal(opened.headers.get('x-qa-mw'),'hit');assert.match(opened.headers.get('cache-control'),/no-store/);
  assert.equal(await db.prepare('SELECT auth_id FROM voice_provider_calls').first('auth_id'),'owner');
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE state<>'finished'").first('n'),0);
  assert.equal(payload.requiresAudioCheck,true);
  assert.equal(await db.prepare('SELECT free_session_used FROM users').first('free_session_used'),0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM voice_sessions').first('n'),0);
  const activation={action:'activate',attemptId:payload.attemptId,audioReady:true,role:'Engineer',uid:'other'};
  const active=await run(activation);await flush();
  assert.equal(active.status,200,await active.clone().text());assert.equal((await active.json()).activated,true);
  const duplicate=await run(activation);await flush();assert.equal(duplicate.status,200);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM voice_sessions WHERE user_id=1').first('n'),1);
  assert.equal(await db.prepare('SELECT free_session_used FROM users').first('free_session_used'),1);
  const closed=await run({action:'close'});assert.equal(closed.status,200,await closed.clone().text());assert.equal((await closed.json()).connectionClosed,true);await flush();
  assert.equal(await db.prepare('SELECT state FROM voice_provider_calls').first('state'),'closed');
  assert.equal(await db.prepare('SELECT free_session_used FROM users').first('free_session_used'),1);
  assert.equal(calls.length,2);
  const completed=await worker.fetch(new Request('https://qa.jobhackai.io/api/voice/session/'+sessionId+'/complete',{
    method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({reason:'ended_for_safety',transcript:[{speaker:'user',text:'Fixture answer'}]})
  }),env,context);
  assert.equal(completed.status,200,await completed.clone().text());const saved=await completed.json();await flush();
  assert.equal(saved.saved,true);assert.equal(saved.connectionClosed,true);assert.equal(calls.length,2,'completed closure does not dispatch another hangup');
  assert.equal(await db.prepare('SELECT status FROM voice_sessions').first('status'),'completed');
  const plan=await worker.fetch(new Request('https://qa.jobhackai.io/api/plan/me',{
    headers:{Authorization:'Bearer '+token}
  }),env,context);
  assert.equal(plan.status,200,await plan.clone().text());const planData=await plan.json();await flush();
  assert.equal(planData.voice.transport,'managed');assert.equal(planData.voice.freeSessionUsed,true);
});

test('compiled middleware creates the app record with the Firebase email at the first verified request, recording no activity',async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  globalThis.fetch=async input=>{
    const url=String(input instanceof Request?input.url:input);
    assert.equal(url,'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com','no live provider requests allowed');
    return Response.json({keys:[jwk]});
  };
  const db=sqliteD1();t.after(()=>db.close());
  for(const name of ['schema.sql','migrations/019_add_terms_acceptance.sql','migrations/028_account_deletion_recovery.sql']) {
    db.exec(readFileSync(new URL('../../../db/'+name,import.meta.url),'utf8'));
  }
  const env={JOBHACKAI_DB:db,FIREBASE_PROJECT_ID:'fixture',ENVIRONMENT:'qa',ASSETS:{fetch:async()=>new Response('fixture asset')}};
  const waits=[];
  const context={waitUntil(p){waits.push(p);},passThroughOnException(){throw Error('fail open forbidden');}};
  // A Google registrant's token, as on the first /api/plan/me after sign in.
  const head=encode({alg:'RS256',kid:jwk.kid})+'.'+encode({sub:'registrant',user_id:'registrant',email:'Registrant@Example.test',
    email_verified:true,aud:'fixture',iss:'https://securetoken.google.com/fixture',iat:now,exp:now+600});
  const registrant=head+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(head))).toString('base64url');
  for(let request=0;request<2;request++) {
    const response=await worker.fetch(new Request('https://qa.jobhackai.io/api/plan/me',{headers:{Authorization:'Bearer '+registrant}}),env,context);
    assert.equal(response.status,200,await response.clone().text());
  }
  await Promise.all(waits);
  assert.deepEqual((await db.prepare('SELECT auth_id,email,last_login_at,last_activity_at,terms_accepted_at FROM users').all()).results,
    [{auth_id:'registrant',email:'Registrant@Example.test',last_login_at:null,last_activity_at:null,terms_accepted_at:null}]);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM account_operation_claims WHERE auth_id='registrant' AND state='finished'").first('n'),2);
});

test('compiled KV diagnostic routing blocks production and private keys before storage access', async t => {
  const db = sqliteD1();
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../../../db/migrations/028_account_deletion_recovery.sql', import.meta.url), 'utf8'));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const providerCalls = [], reads = [], writes = [];
  globalThis.fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);
    providerCalls.push(url);
    assert.equal(url, 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
    return Response.json({ keys: [jwk] });
  };
  const env = {
    DB: db, FIREBASE_PROJECT_ID: 'fixture', ENVIRONMENT: 'production',
    JOBHACKAI_KV: {
      get: async key => {
        reads.push(key);
        return JSON.stringify(key === 'config:ats' ? { enabled: true } : { uid: 'other', text: 'PRIVATE_RESUME_FIXTURE' });
      },
      put: async (...args) => { writes.push(args); }
    },
    ASSETS: { fetch: async () => new Response('fixture asset') }
  };
  const waits = [];
  const context = { waitUntil(p) { waits.push(p); }, passThroughOnException() { throw Error('fail open forbidden'); } };
  const run = (path, bearer = token, method = 'GET') => worker.fetch(new Request('https://app.jobhackai.io' + path, {
    method, headers: { Authorization: 'Bearer ' + bearer }
  }), env, context);
  for (const environment of ['production', 'prod', '', 'prd']) {
    env.ENVIRONMENT = environment;
    for (const path of ['/api/kv-test', '/api/kv-test/', '/api/kv-test?key=resume:other:123']) {
      for (const method of ['GET', 'OPTIONS']) {
        const response = await run(path, token, method);
        assert.equal(response.status, 404, `${environment} ${method} ${path}`);
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      }
    }
  }
  assert.deepEqual(providerCalls, []);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM account_operation_claims').first('n'), 0);

  env.ENVIRONMENT = 'qa';
  assert.equal((await run('/api/kv-test', 'invalid')).status, 401);
  for (const key of ['resume:other:123', 'user:other:lastResume', 'test:arbitrary']) {
    const response = await run('/api/kv-test?key=' + encodeURIComponent(key));
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /PRIVATE_RESUME_FIXTURE/);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
  for (const path of ['/api/kv-test', '/api/kv-test?key=config%3Aats']) {
    const response = await run(path);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).kvValueParsed, { enabled: true });
  }
  assert.deepEqual(reads, ['config:ats', 'config:ats']);
  assert.deepEqual(writes, []);
  await Promise.all(waits);
});
