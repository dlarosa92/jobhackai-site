import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { withAccountOperation, queueAccountWork, accountOperationEnv } from '../account-operation-scope.js';
import { stripe } from '../billing-utils.js';
import { beginDeletionAdmission, assertDeletionQuiescent } from '../account-deletion-admission.js';
import { ensureUserIdentity } from '../db.js';
import { welcomeEmailWanted, queueWelcomeEmail } from '../welcome-email.js';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(t, path = '/api/stripe-checkout', token = 'valid', method = 'POST') {
  const db = sqliteD1(); t.after(() => db.close());
  db.exec(readFileSync(new URL('../../../db/migrations/028_account_deletion_recovery.sql', import.meta.url), 'utf8'));
  const waits = [];
  const context = {
    env: { JOBHACKAI_DB: db, FIREBASE_PROJECT_ID: 'fixture' }, data: {},
    request: new Request('https://qa.jobhackai.io' + path, { method,
      headers: token ? { Authorization: 'Bearer ' + token } : {} }),
    waitUntil(promise) { waits.push(promise); void promise.catch(() => {}); }
  };
  return { db, context, waits,
    state: () => db.prepare("SELECT state FROM account_operation_claims WHERE auth_id='owner' ORDER BY rowid DESC LIMIT 1").first('state'),
    count: () => db.prepare('SELECT COUNT(*) AS n FROM account_operation_claims').first('n'),
    flush: async () => { let i=0; while (i<waits.length) await Promise.allSettled(waits.slice(i, i=waits.length)); }
  };
}
function middleware(payload) {
  const source = readFileSync(new URL('../../api/_middleware.js', import.meta.url), 'utf8');
  const sandbox = { URL, Response, Set, JSON, String, console, withAccountOperation, ensureUserIdentity,
    welcomeEmailWanted, queueWelcomeEmail,
    getBearer: request => request.headers.get('Authorization')?.replace(/^Bearer /, ''),
    verifyFirebaseIdToken: async token => {
      if (token !== 'valid') throw Error('private token diagnostic');
      return payload ? { uid: 'owner', payload } : { uid: 'owner' };
    } };
  vm.createContext(sandbox);
  vm.runInContext(source.replace(/^import .*;\n/gm, '').replace('export async function', 'async function') + '\nglobalThis.handler=onRequest;', sandbox);
  return sandbox.handler;
}

test('actual API middleware prevents both checkout routes and signed-in GET writers after deletion intent', async t => {
  for (const [path, method] of [['/api/stripe-checkout','POST'], ['/api/upgrade-plan','POST'], ['/api/plan/me','GET']]) {
    const f = setup(t, path, 'valid', method);
    await beginDeletionAdmission(f.context.env, {origin:'user_request', uid:'owner' });
    let called = false; f.context.next = async () => { called = true; return new Response('unsafe'); };
    const result = await middleware()(f.context);
    assert.equal(result.status, 409); assert.equal(called, false); assert.equal(await f.count(), 0);
  }
});
test('an admitted foreground writer holds deletion until its handler actually finishes', async t => {
  const f = setup(t), entered = deferred(), release = deferred();
  f.context.next = async () => { entered.resolve(); await release.promise; return new Response('ok'); };
  const request = middleware()(f.context); await entered.promise;
  await beginDeletionAdmission(f.context.env, {origin:'user_request', uid:'owner' });
  await assert.rejects(assertDeletionQuiescent(f.context.env,'owner'), /operations_pending/);
  release.resolve(); assert.equal((await request).status,200);
  assert.equal(await f.state(),'finished'); assert.ok(await assertDeletionQuiescent(f.context.env,'owner'));
});
test('child Pages context background work holds the claim beyond HTTP response completion', async t => {
  const f = setup(t), release = deferred();
  f.context.next = async () => {
    const child = { ...f.context, data:f.context.data };
    queueAccountWork(child, () => release.promise);
    return Response.json({ status:'completed' });
  };
  assert.equal((await middleware()(f.context)).status,200);
  await beginDeletionAdmission(f.context.env,{origin:'user_request',uid:'owner'});
  assert.equal(await f.state(),'active');
  await assert.rejects(assertDeletionQuiescent(f.context.env,'owner'), /operations_pending/);
  release.resolve(); await f.flush();
  assert.equal(await f.state(),'finished'); assert.ok(await assertDeletionQuiescent(f.context.env,'owner'));
});
test('nested background work is drained before a claim can finish', async t => {
  const f = setup(t), first = deferred(), second = deferred();
  await withAccountOperation(f.context,'owner',async () => {
    queueAccountWork(f.context,async () => { await first.promise; queueAccountWork(f.context,() => second.promise); });
    return new Response('ok');
  });
  first.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(await f.state(),'active'); second.resolve(); await f.flush();
  assert.equal(await f.state(),'finished');
});
test('failed background work leaves durable uncertainty even after a successful HTTP response', async t => {
  const f = setup(t), release = deferred();
  await withAccountOperation(f.context,'owner',async () => {
    queueAccountWork(f.context, () => release.promise); return new Response('ok');
  });
  release.reject(Error('private provider detail')); await f.flush();
  assert.equal(await f.state(),'uncertain');
  await beginDeletionAdmission(f.context.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.context.env,'owner'), /operations_pending/);
});
test('server failures and thrown handlers never become finished claims or leak diagnostics', async t => {
  for (const handler of [async()=>new Response('failed',{status:502}), async()=>{throw Error('private customer credential');}]) {
    const f=setup(t); f.context.next=handler;
    const result=await middleware()(f.context);
    assert.ok(result.status>=500); assert.equal(await f.state(),'uncertain');
    assert.ok(!(await result.text()).includes('private customer credential'));
  }
});
test('work cannot start after settlement, including a synchronous factory side effect', async t => {
  const f=setup(t); await withAccountOperation(f.context,'owner',async()=>new Response('ok'));
  let started=false;
  assert.throws(()=>queueAccountWork(f.context,()=>{started=true;}), /operation_closed/);
  assert.equal(started,false);
});
test('invalid identity and missing schema stop protected handlers before writes', async t => {
  const bad=setup(t,'/api/upgrade-plan','invalid'); bad.context.next=()=>{throw Error('must not run');};
  const response=await middleware()(bad.context); assert.equal(response.status,401); assert.equal(await bad.count(),0);
  assert.ok(!(await response.text()).includes('private token'));
  const missing=setup(t); missing.db.exec('DROP TABLE account_operation_claims');
  missing.context.next=()=>{throw Error('must not run');};
  const unavailable=await middleware()(missing.context);
  assert.equal(unavailable.status,503); assert.ok(!(await unavailable.text()).includes('SQL'));
});
test('deletion retries, public callbacks and OPTIONS retain their own admission/authentication paths', async t => {
  for (const [path, token, method] of [['/api/user/delete/','valid','POST'], ['/api/stripe-webhook',null,'POST'], ['/api/stripe-checkout',null,'OPTIONS']]) {
    const f=setup(t,path,token,method); f.context.next=async()=>new Response('own auth');
    assert.equal((await middleware()(f.context)).status,200); assert.equal(await f.count(),0);
  }
});
// QA-F37: an account whose address is not verified deletes itself from the
// verify email page. The middleware checks the token, never the address
// state; the deletion request passes it untouched, and the unpaid balance
// preview runs as an ordinary admitted operation that creates a missing
// account record first. Nothing here sends email (WELCOME_EMAIL_ENABLED unset).
test('an unverified sign in reaches the deletion request and its preview; a missing record is created', async t => {
  const unverified = { email: 'owner@example.test', email_verified: false, firebase: { sign_in_provider: 'password' } };
  const schema = readFileSync(new URL('../../../db/schema.sql', import.meta.url), 'utf8');
  const preview = setup(t, '/api/user/delete-preview', 'valid', 'GET'); preview.context.env.JOBHACKAI_DB.exec(schema);
  let reached = 0; preview.context.next = async () => { reached++; return Response.json({ ok: true }); };
  assert.equal((await middleware(unverified)(preview.context)).status, 200); await preview.flush();
  assert.equal(reached, 1); assert.equal(await preview.state(), 'finished');
  assert.equal(await preview.context.env.JOBHACKAI_DB.prepare("SELECT email FROM users WHERE auth_id='owner'").first('email'), 'owner@example.test');
  // A request that is not signed in is refused before any handler or write.
  const refused = setup(t, '/api/user/delete-preview', 'invalid', 'GET'); refused.context.next = async () => { throw Error('handler reached'); };
  assert.equal((await middleware(unverified)(refused.context)).status, 401); assert.equal(await refused.count(), 0);
  // The deletion request keeps its own admission: no claim, no record written here.
  const removal = setup(t, '/api/user/delete', 'valid', 'POST'); removal.context.env.JOBHACKAI_DB.exec(schema);
  removal.context.next = async () => new Response('own auth');
  assert.equal(await (await middleware(unverified)(removal.context)).text(), 'own auth');
  assert.equal(await removal.count(), 0);
  assert.equal(await removal.context.env.JOBHACKAI_DB.prepare('SELECT COUNT(*) AS n FROM users').first('n'), 0);
});

test('failure to record settlement leaves an active claim for recovery', async t => {
  const f=setup(t);
  f.db.exec("CREATE TRIGGER deny_claim_settlement BEFORE UPDATE ON account_operation_claims BEGIN SELECT RAISE(ABORT,'private storage outage'); END;");
  f.context.next=async()=>new Response('ok');
  const result=await middleware()(f.context); assert.equal(result.status,503); assert.equal(await f.state(),'active');
  assert.ok(!(await result.text()).includes('private storage'));
});
test('one account deletion does not block another verified account', async t => {
  const f=setup(t); await beginDeletionAdmission(f.context.env,{origin:'user_request',uid:'other'});
  assert.equal((await withAccountOperation(f.context,'owner',async()=>new Response('ok'))).status,200);
  assert.equal(await f.state(),'finished');
});

test('actual Stripe adapter preserves uncertainty when a handler swallows a timeout or maps provider 5xx to 400', async t => {
  const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
  for (const status of ['timeout',503,429]) {
    const f=setup(t); f.context.env.STRIPE_SECRET_KEY='sk_test_fixture';
    globalThis.fetch=async()=>{if(status==='timeout')throw Error('private provider timeout');return new Response('',{status});};
    await withAccountOperation(f.context,'owner',async()=>{
      const env=accountOperationEnv(f.context);
      try { await stripe(env,'/checkout/sessions',{method:'POST'}); } catch (_) { /* existing endpoint catch */ }
      return new Response('masked failure',{status:status===503?400:200});
    },'billing');
    await f.flush(); assert.equal(await f.state(),'uncertain');
    await beginDeletionAdmission(f.context.env,{origin:'user_request',uid:'owner'});
    await assert.rejects(assertDeletionQuiescent(f.context.env,'owner'),/operations_pending/);
  }
});
test('successful and definitively rejected Stripe writes settle; observers never mutate shared env', async t => {
  const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
  for (const status of [200,400]) {
    const f=setup(t); f.context.env.STRIPE_SECRET_KEY='sk_test_fixture';
    const keys=Reflect.ownKeys(f.context.env);
    globalThis.fetch=async()=>new Response('',{status});
    let observed;
    await withAccountOperation(f.context,'owner',async()=>{
      observed=accountOperationEnv(f.context);
      await stripe(observed,'/subscriptions/sub_fixture',{method:'DELETE'});
      return new Response('done',{status});
    },'billing');
    await f.flush(); assert.equal(await f.state(),'finished');
    assert.deepEqual(Reflect.ownKeys(f.context.env),keys); assert.notEqual(observed,f.context.env);
    let called=false; globalThis.fetch=async()=>{called=true; return new Response('unsafe');};
    assert.throws(()=>stripe(observed,'/customers',{method:'POST'}),/operation_closed/);
    assert.equal(called,false);
  }
});
test('actual voice completion cannot release admission before the delayed scorecard write', async t => {
  const f=setup(t,'/api/voice/session/own/complete');
  f.db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,auth_id TEXT); INSERT INTO users VALUES(1,'owner')");
  for (const name of ['020_add_voice_entitlements.sql','021_add_voice_end_reason.sql','029_voice_usage_evidence.sql']) {
    f.db.exec(readFileSync(new URL('../../../db/migrations/'+name,import.meta.url),'utf8'));
  }
  f.db.exec("INSERT INTO voice_sessions(id,user_id,status,entitlement_mode) VALUES('own',1,'active','free')");
  const release=deferred();
  const source=readFileSync(new URL('../../api/voice/session/[id]/complete.js',import.meta.url),'utf8');
  const sandbox={queueAccountWork,Response,console:{log(){},warn(){},error(){}},
    getBearer:()=> 'valid', verifyFirebaseIdToken:async()=>({uid:'owner'}),
    getDb:()=>f.db,getOrCreateUserByAuthId:async()=>({id:1}),voiceFeatureEnabled:()=>true,restoreEarlyEndCredit:async()=>false,
    generateRequestId:()=> 'fixture',normalizeEndReason:()=> 'user_ended',shouldGenerateScorecard:()=>true,
    normalizeVoiceUsage:()=>null,responseTokenTotals:()=>({input:null,output:null}),
    successResponse:(body,status)=>Response.json(body,{status}),errorResponse:(error,status)=>Response.json({error},{status}),
    generateAndStoreScorecard:async()=>{await release.promise;await f.db.prepare("UPDATE voice_sessions SET scorecard_json='fixture report' WHERE id='own'").run();}
  };
  vm.createContext(sandbox);
  vm.runInContext(source.replace(/^import .*;\n/gm,'').replace('export async function','async function')+'\nglobalThis.handler=onRequest',sandbox);
  f.context.request=new Request(f.context.request.url,{method:'POST',headers:{Authorization:'Bearer valid'},body:JSON.stringify({transcript:[]})});
  f.context.next=()=>sandbox.handler({...f.context,params:{id:'own'}});
  assert.equal((await middleware()(f.context)).status,200);
  assert.equal(await f.db.prepare("SELECT status FROM voice_sessions WHERE id='own'").first('status'),'completed');
  assert.equal(await f.state(),'active');
  await beginDeletionAdmission(f.context.env,{origin:'user_request',uid:'owner'});
  await assert.rejects(assertDeletionQuiescent(f.context.env,'owner'),/operations_pending/);
  release.resolve(); await f.flush();
  assert.equal(await f.db.prepare("SELECT scorecard_json FROM voice_sessions WHERE id='own'").first('scorecard_json'),'fixture report');
  assert.equal(await f.state(),'finished');
});

// A client disconnect makes Cloudflare cancel the request's tasks unless
// waitUntil holds the invocation. These pin the hold that lets a cancelled
// request still settle its claim instead of stranding it active.
const tick = () => new Promise(resolve => setImmediate(resolve));
// D1 answers after a network round trip, while the local SQLite helper commits
// each statement inside the call. Let every statement the code under test sends
// wait one macrotask, so a hold released before its settlement write commits
// shows the claim still active. Assertions keep reading the database directly.
function withStorageLatency(f) {
  const later = () => new Promise(resolve => setImmediate(resolve));
  const wrap = statement => ({
    sql: statement.sql, args: statement.args,
    bind: (...args) => wrap(statement.bind(...args)),
    all: async () => { await later(); return statement.all(); },
    first: async column => { await later(); return statement.first(column); },
    run: async () => { await later(); return statement.run(); }
  });
  f.context.env.JOBHACKAI_DB = {
    prepare: sql => wrap(f.db.prepare(sql)),
    batch: async statements => { await later(); return f.db.batch(statements); },
    exec: script => f.db.exec(script)
  };
  return f;
}
test('the invocation is held from before admission until the claim is settled', async t => {
  const f = withStorageLatency(setup(t)), entered = deferred(), release = deferred();
  let released = false, stateAtRelease = null;
  const operation = withAccountOperation(f.context, 'owner', async () => {
    entered.resolve(); await release.promise; return new Response('ok');
  });
  assert.equal(f.waits.length, 1, 'hold registered before admission is awaited');
  const hold = f.waits[0].then(async () => { released = true; stateAtRelease = await f.state(); });
  await entered.promise; await tick();
  assert.equal(released, false); assert.equal(await f.state(), 'active');
  release.resolve(); assert.equal((await operation).status, 200);
  await hold; assert.equal(stateAtRelease, 'finished');
});
test('the actual middleware holds the Pages invocation until its claim settles', async t => {
  const f = setup(t, '/api/plan/me', 'valid', 'GET'), entered = deferred(), release = deferred();
  f.context.next = async () => { entered.resolve(); await release.promise; return new Response('ok'); };
  const request = middleware()(f.context);
  await entered.promise;
  let released = false; f.waits[0].then(() => { released = true; });
  await tick(); assert.equal(released, false); assert.equal(await f.state(), 'active');
  release.resolve(); assert.equal((await request).status, 200); await f.flush();
  assert.equal(released, true); assert.equal(await f.state(), 'finished');
});
test('refused admission releases the hold and writes no claim', async t => {
  const f = setup(t);
  await beginDeletionAdmission(f.context.env, { origin: 'user_request', uid: 'owner' });
  await assert.rejects(withAccountOperation(f.context, 'owner', async () => new Response('unsafe')), /account_deletion_pending/);
  let released = false; await f.waits[0].then(() => { released = true; });
  assert.equal(released, true); assert.equal(await f.count(), 0);
});
test('a failing handler settles uncertain before the hold is released', async t => {
  const f = withStorageLatency(setup(t));
  let stateAtRelease = null;
  const operation = withAccountOperation(f.context, 'owner', async () => { throw Error('private handler failure'); });
  const hold = f.waits[0].then(async () => { stateAtRelease = await f.state(); });
  await assert.rejects(operation, /private handler failure/);
  await hold; assert.equal(stateAtRelease, 'uncertain');
});
test('a throwing handler returns at once but holds its claim until its queued work settles', async t => {
  const f = withStorageLatency(setup(t)), release = deferred();
  const deletion = { JOBHACKAI_DB: f.db };
  let released = false, stateAtRelease = null, failed = false;
  const operation = withAccountOperation(f.context, 'owner', async () => {
    queueAccountWork(f.context, () => release.promise); throw Error('private handler failure');
  });
  const hold = f.waits[0].then(async () => { released = true; stateAtRelease = await f.state(); });
  void operation.catch(() => { failed = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(failed, true, 'the error reaches the caller while the work still runs');
    await assert.rejects(operation, /private handler failure/);
    assert.equal(released, false); assert.equal(await f.state(), 'active');
    await beginDeletionAdmission(deletion, { origin: 'user_request', uid: 'owner' });
    await assert.rejects(assertDeletionQuiescent(deletion, 'owner'), /operations_pending/);
    assert.equal(released, false, 'deletion does not release the claim');
  } finally {
    release.resolve(); await f.flush(); await hold;
  }
  assert.equal(released, true); assert.equal(stateAtRelease, 'uncertain');
  await assert.rejects(assertDeletionQuiescent(deletion, 'owner'), /operations_pending/, 'an uncertain claim still holds deletion');
});
test('queued background work keeps the hold until the claim settles after it', async t => {
  const f = withStorageLatency(setup(t)), release = deferred();
  let released = false, stateAtRelease = null;
  const response = await withAccountOperation(f.context, 'owner', async () => {
    queueAccountWork(f.context, () => release.promise); return new Response('ok');
  });
  const hold = f.waits[0].then(async () => { released = true; stateAtRelease = await f.state(); });
  await tick();
  assert.equal(response.status, 200); assert.equal(released, false); assert.equal(await f.state(), 'active');
  release.resolve(); await f.flush(); await hold;
  assert.equal(released, true); assert.equal(stateAtRelease, 'finished'); assert.equal(await f.state(), 'finished');
});
test('a settlement write failure still releases the hold and leaves the claim active for recovery', async t => {
  const f = setup(t);
  f.db.exec("CREATE TRIGGER deny_claim_settlement BEFORE UPDATE ON account_operation_claims BEGIN SELECT RAISE(ABORT,'private storage outage'); END;");
  await assert.rejects(withAccountOperation(f.context, 'owner', async () => new Response('ok')), /private storage outage/);
  let released = false; await f.waits[0].then(() => { released = true; });
  assert.equal(released, true); assert.equal(await f.state(), 'active');
});
