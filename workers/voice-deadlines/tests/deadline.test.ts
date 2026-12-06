import { env, exports } from 'cloudflare:workers';
import { applyD1Migrations, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { deliverDeletionNotifications } from '../../../app/functions/_lib/account-deletion-notifications.js';
import { voiceProviderKeyIdentity } from '../../../app/functions/_lib/voice-provider-calls.js';
import { openManagedInterview, activateManagedInterview, closeManagedInterview } from '../../../app/functions/_lib/voice-managed-interview.js';
import {calls as reconcileCalls,legacy as reconcileLegacy} from '../../../app/scripts/lib/voice-closure-reconcile-core.mjs';

let sessionId: string;
let stub: DurableObjectStub<import('../src/index').VoiceDeadline>;
let requests: string[];
let keySha: string;
const appEnv = {...env,VOICE_INTERVIEW_ENABLED:'true',VOICE_MANAGED_CALLS_ENABLED:'true'};
const check = (extra={}) => openManagedInterview(appEnv,{uid:'owner',sessionId,sdp:'v=0 offer',role:'Engineer',...extra});
const open = async (extra={}) => {
  const result = await check(extra);
  if (!result.requiresAudioCheck) return result;
  const active = await activateManagedInterview(appEnv,{uid:'owner',sessionId,role:'Engineer',audioReady:true,attemptId:result.attemptId});
  return {...result,...active};
};
const control = () => env.DB.prepare('SELECT * FROM voice_interview_controls WHERE session_id=?').bind(sessionId).first();
const call = () => env.DB.prepare("SELECT * FROM voice_provider_calls WHERE session_id=? ORDER BY rowid DESC LIMIT 1").bind(sessionId).first();
const arm = async (request: Parameters<typeof stub.arm>[0]) => await stub.arm(request);
const deferred = () => {let resolve!: () => void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
const state = () => runInDurableObject(stub,async(_instance,ctx)=>({saved:await ctx.storage.get('deadline'),alarm:await ctx.storage.getAlarm()}));
const due = async () => {
  await env.DB.prepare("UPDATE voice_interview_controls SET deadline_at=datetime('now','-1 second') WHERE session_id=?").bind(sessionId).run();
  return runInDurableObject(stub,async(_instance,ctx)=>{
  const saved=await ctx.storage.get<{sessionId:string;deadlineMs:number;status:string}>('deadline');
  if(!saved) throw Error('fixture missing alarm');
  await ctx.storage.put('deadline',{...saved,deadlineMs:Date.now()-1});
  // runDurableObjectAlarm executes the actual handler without a 20-minute wait.
  });
};
async function reconcile(old=false) {
  const core=old?reconcileLegacy:reconcileCalls,current=await call(),id=old?sessionId:String(current!.id);
  const row=await env.DB.prepare(core.inspectionSql(id)).first();
  const now=Date.now()+1000,at=new Date(now).toISOString();
  const report=core.inspectReport('qa',row,now);
  report.resolution=old?'legacy_drained':'closed';
  report.evidence={operatorRef:'fixture/operator',
    invocation:{status:'terminated',executionToken:old?sessionId:row!.execution_token || row!.id,observedAt:at,reference:'fixture/invocation'},
    providers:{status:report.resolution,pendingRequests:false,environment:'qa',projectRef:'fixture/project',observedAt:at,reference:'fixture/provider',
      ...(old?{scope:'environment_legacy_calls',issuersDisabled:true,credentialsDrained:true,allInvocationsTerminal:true}:
        {scope:'one_create_attempt',attemptId:id,providerKeySha256:row!.provider_key_sha256,providerCallId:row!.provider_call_id})}};
  const plan=core.planReconciliation(report,row,'qa',now);await env.DB.prepare(plan.sql).run();return plan;
}
beforeAll(async()=>{
  await applyD1Migrations(env.DB,env.TEST_MIGRATIONS);
  keySha=await voiceProviderKeyIdentity(env);
});
beforeEach(async()=>{
  await env.DB.prepare("DELETE FROM voice_interview_controls WHERE auth_id='owner'").run();
  sessionId=crypto.randomUUID();stub=env.VOICE_DEADLINES.getByName(sessionId);requests=[];
  await env.DB.prepare("INSERT INTO users(auth_id,email) VALUES('owner','owner@example.test') ON CONFLICT(auth_id) DO UPDATE SET free_session_used=0,voice_sessions_remaining=0").run();
  vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{
    // Construct a native Workers request before returning the network fixture.
    // A plain fetch spy hid unsupported redirect settings during live cutover.
    const request=new Request(input,init);
    expect(request.redirect).toBe('manual');
    const url=request.url;requests.push(url);
    if(url.endsWith('/hangup'))return new Response(null,{status:200});
    if(url==='https://api.openai.com/v1/realtime/calls')return new Response('v=0 answer',{status:201,headers:{Location:'/v1/realtime/calls/rtc_'+crypto.randomUUID()}});
    throw Error('Unexpected external request: '+url);
  });
});
afterEach(async()=>{
  vi.restoreAllMocks();
  await runInDurableObject(stub,async(_instance,ctx)=>{await ctx.storage.deleteAlarm();await ctx.storage.deleteAll();});
  await env.DB.prepare("DELETE FROM account_deletion_admissions WHERE auth_id='owner'").run();
});

describe('durable interview deadlines in the actual Workers runtime',()=>{
  it('opens only after a real RPC persists the original alarm, then closes without browser End',async()=>{
    const result=await open();
    const armed=await state();expect(armed.alarm).toBe(Date.parse(result.deadlineAt.replace(' ','T')+'Z'));
    expect(armed.saved).toEqual({sessionId,deadlineMs:armed.alarm,status:'armed'});
    expect(JSON.stringify(armed)).not.toContain('sk_');expect(JSON.stringify(armed)).not.toContain('owner');
    await due();expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await call())?.state).toBe('closed');expect((await control())?.closed_at).toBeTruthy();
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
    expect(await state()).toEqual({saved:undefined,alarm:null});
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
  it('does not follow a provider create redirect or reserve a session',async()=>{
    vi.mocked(fetch).mockImplementation(async(input,init)=>{
      const request=new Request(input,init);expect(request.redirect).toBe('manual');requests.push(request.url);
      return new Response(null,{status:307,headers:{Location:'https://example.invalid/redirect'}});
    });
    await expect(open()).rejects.toThrow('voice_call_create_unconfirmed');
    expect(requests).toEqual(['https://api.openai.com/v1/realtime/calls']);
    expect(await call()).toMatchObject({state:'uncertain',last_error_code:'create_http_307',provider_call_id:null});
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM voice_sessions WHERE id=?').bind(sessionId).first())?.n).toBe(0);
  });
  it('does not follow a hangup redirect or record a false closure',async()=>{
    await open();
    vi.mocked(fetch).mockImplementation(async(input,init)=>{
      const request=new Request(input,init);expect(request.redirect).toBe('manual');requests.push(request.url);
      return new Response(null,{status:302,headers:{Location:'https://example.invalid/redirect'}});
    });
    await closeManagedInterview(appEnv,{uid:'owner',sessionId}).catch(()=>{});
    expect(requests).toHaveLength(2);expect(requests[1]).toMatch(/\/hangup$/);
    expect(await call()).toMatchObject({state:'uncertain',last_error_code:'close_http_302',closed_at:null});
  });
  it('a reconnect preserves the original alarm and deadline and only the replacement closes at expiry',async()=>{
    const first=await open(),initial=await state();
    const second=await open({replacesAttemptId:first.attemptId});expect(second.deadlineAt).toBe(first.deadlineAt);
    expect(await state()).toEqual(initial);await due();await runDurableObjectAlarm(stub);
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(2);
    expect((await env.DB.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first())?.free_session_used).toBe(1);
  });
  it('early alarm delivery re-arms the same time without contacting the provider',async()=>{
    await open();const first=await state();await runDurableObjectAlarm(stub);
    expect((await state()).alarm).toBe(first.alarm);expect(requests).toHaveLength(1);expect((await control())?.closed_at).toBeNull();
  });
  it('browser End and the later alarm do not send duplicate hangups',async()=>{
    await open();await closeManagedInterview(appEnv,{uid:'owner',sessionId});await due();await runDurableObjectAlarm(stub);
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);expect((await state()).saved).toBeUndefined();
  });
  it('a provider 404 retains uncertainty and alarm redelivery cannot repeat hangup',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));return new Response(null,{status:404});});
    await due();await runDurableObjectAlarm(stub);
    expect(await call()).toMatchObject({state:'uncertain',closed_at:null,
      last_error_code:'close_http_404:empty:none:none:unclassified'});
    expect((await state()).saved).toMatchObject({status:'review'});expect((await state()).alarm).toBeGreaterThan(Date.now());
    await runInDurableObject(stub,(instance)=>instance.alarm());expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
    expect((await call())?.last_error_code).toBe('close_http_404:empty:none:none:unclassified');
  });
  it('the exact provider call absence response closes at deadline and removes the alarm',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input,init)=>{
      const request=new Request(input,init);expect(request.redirect).toBe('manual');requests.push(request.url);
      return Response.json({error:{code:'call_id_not_found',type:'invalid_request_error'}},{status:404});
    });
    await due();await runDurableObjectAlarm(stub);
    expect(await call()).toMatchObject({state:'closed',last_error_code:'close_call_id_not_found',execution_token:null});
    expect((await control())?.closed_at).toBeTruthy();
    expect(await state()).toEqual({saved:undefined,alarm:null});
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
  it('a provider timeout is retained for review without automatic retry',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));throw Error('private provider body');});
    await due();await runDurableObjectAlarm(stub);expect((await call())?.state).toBe('uncertain');
    expect((await state()).saved).toMatchObject({status:'review'});expect(JSON.stringify(await state())).not.toContain('private');
  });
  it('review alarms observe a verified closure receipt and clean up without another provider request',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));return new Response(null,{status:404});});
    await due();await runDurableObjectAlarm(stub);expect((await state()).saved).toMatchObject({status:'review'});
    await runDurableObjectAlarm(stub);expect((await state()).saved).toMatchObject({status:'review'});
    const count=requests.length;await reconcile();await runDurableObjectAlarm(stub);
    expect(requests).toHaveLength(count);expect(await state()).toEqual({saved:undefined,alarm:null});
    await expect(open()).rejects.toThrow('voice_connection_ended');expect(requests).toHaveLength(count);
  });
  it('a call receipt cannot clear a separate legacy hold or its alarm until that hold is reviewed',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));throw Error('fixture lost hangup');});
    await env.DB.prepare('UPDATE voice_interview_controls SET legacy_unverified=1 WHERE session_id=?').bind(sessionId).run();
    await due();await runDurableObjectAlarm(stub);await reconcile();await runDurableObjectAlarm(stub);
    expect((await state()).saved).toMatchObject({status:'review'});expect((await control())?.legacy_unverified).toBe(1);
    const count=requests.length;await reconcile(true);await runDurableObjectAlarm(stub);
    expect(requests).toHaveLength(count);expect(await state()).toEqual({saved:undefined,alarm:null});
  });
  it('review cleanup still works after account cleanup removes the closed call and control rows',async()=>{
    await open();vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));throw Error('fixture lost hangup');});
    await due();await runDurableObjectAlarm(stub);await reconcile();
    await env.DB.prepare('DELETE FROM voice_provider_calls WHERE session_id=?').bind(sessionId).run();
    await env.DB.prepare('DELETE FROM voice_interview_controls WHERE session_id=?').bind(sessionId).run();
    const count=requests.length;await runDurableObjectAlarm(stub);expect(await state()).toEqual({saved:undefined,alarm:null});
    await expect(open()).rejects.toThrow('voice_connection_ended');expect(requests).toHaveLength(count);
  });
  it('disabling new schedules does not disable an already armed hangup',async()=>{
    await open();await due();
    await runInDurableObject(stub,async(instance)=>{
      // Changing the object environment emulates a rollback deployment.
      const original=env.VOICE_DEADLINES_ENABLED;env.VOICE_DEADLINES_ENABLED='false';
      try {
        await expect(instance.arm({uid:'owner',sessionId,providerKeySha256:keySha})).rejects.toThrow('voice_deadline_disabled');
        await instance.alarm();
      } finally {env.VOICE_DEADLINES_ENABLED=original;}
    });
    expect((await call())?.state).toBe('closed');
  });
  it('rejects another owner, namespace, key or altered deadline before changing the alarm',async()=>{
    await open();const initial=await state();
    await expect(arm({uid:'other',sessionId,providerKeySha256:keySha})).rejects.toThrow();
    await expect(arm({uid:'owner',sessionId:crypto.randomUUID(),providerKeySha256:keySha})).rejects.toThrow();
    await expect(arm({uid:'owner',sessionId,providerKeySha256:'0'.repeat(64)})).rejects.toThrow();
    await env.DB.prepare("UPDATE voice_interview_controls SET deadline_at=datetime(deadline_at,'-1 second') WHERE session_id=?").bind(sessionId).run();
    await expect(arm({uid:'owner',sessionId,providerKeySha256:keySha})).rejects.toThrow();
    expect(await state()).toEqual(initial);expect(requests).toHaveLength(1);
  });
  it('refuses to re-arm a closed interview',async()=>{
    await open();await closeManagedInterview(appEnv,{uid:'owner',sessionId});
    await expect(arm({uid:'owner',sessionId,providerKeySha256:keySha})).rejects.toThrow();
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
  });
  it('waits for an in-flight creation, then closes its recorded late call',async()=>{
    await open();const current=await call();
    await env.DB.prepare("UPDATE voice_provider_calls SET state='creating',execution_token='fixture_inflight' WHERE id=?").bind(current!.id).run();
    await due();await runDurableObjectAlarm(stub);expect((await state()).saved).toMatchObject({status:'waiting'});
    expect((await state()).alarm).toBeGreaterThan(Date.now());expect(requests).toHaveLength(1);
    await env.DB.prepare("UPDATE voice_provider_calls SET state='active',execution_token=NULL WHERE id=?").bind(current!.id).run();
    await runDurableObjectAlarm(stub);expect((await call())?.state).toBe('closed');
  });
  it('expiry during actual delayed creation withholds the answer and never spends the free interview',async()=>{
    const entered=deferred(),release=deferred();
    vi.mocked(fetch).mockImplementation(async(input)=>{
      const url=String(input);requests.push(url);
      if(url.endsWith('/hangup'))return new Response(null,{status:200});
      entered.resolve();await release.promise;
      return new Response('v=0 late answer',{status:201,headers:{Location:'/v1/realtime/calls/rtc_late_alarm'}});
    });
    const starting=open();await entered.promise;
    try {
      await due();await runDurableObjectAlarm(stub);
      expect((await state()).saved).toMatchObject({status:'waiting'});expect((await control())?.closed_at).toBeTruthy();
    } finally {release.resolve();}
    await expect(starting).rejects.toThrow('voice_connection_ended');
    expect((await call())?.state).toBe('closed');
    expect((await env.DB.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first())?.free_session_used).toBe(0);
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
    await runDurableObjectAlarm(stub);expect((await state()).saved).toBeUndefined();
  });
  it('alarm overlapping browser End observes the exclusive closing claim without sending another hangup',async()=>{
    await open();const entered=deferred(),release=deferred();
    vi.mocked(fetch).mockImplementation(async(input)=>{
      requests.push(String(input));entered.resolve();await release.promise;return new Response(null,{status:200});
    });
    const ending=closeManagedInterview(appEnv,{uid:'owner',sessionId});await entered.promise;
    try {
      await due();await runDurableObjectAlarm(stub);
      expect((await state()).saved).toMatchObject({status:'waiting'});
      expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
    } finally {release.resolve();}
    expect(await ending).toEqual({closed:true});await runDurableObjectAlarm(stub);
    expect((await state()).saved).toBeUndefined();
  });
  it('key mismatch cannot dispatch hangup; restoring the issuing key identity permits the existing alarm to close',async()=>{
    await open();const current=await call();
    await env.DB.prepare("UPDATE voice_provider_calls SET provider_key_sha256=? WHERE id=?").bind('0'.repeat(64),current!.id).run();
    await due();await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('active');expect(requests).toHaveLength(1);expect((await state()).alarm).toBeGreaterThan(Date.now());
    await env.DB.prepare("UPDATE voice_provider_calls SET provider_key_sha256=? WHERE id=?").bind(keySha,current!.id).run();
    await runDurableObjectAlarm(stub);expect((await call())?.state).toBe('closed');
  });
  it('a deletion admission prevents new scheduling without changing an existing alarm',async()=>{
    await open();const initial=await state();
    await env.DB.prepare("INSERT INTO account_deletion_admissions(id,auth_id,origin) VALUES(?,'owner','user_request')").bind(crypto.randomUUID()).run();
    await expect(arm({uid:'owner',sessionId,providerKeySha256:keySha})).rejects.toThrow();
    expect(await state()).toEqual(initial);await due();await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('closed');
  });
  it('keeps a retry alarm across D1 failure without marking the call closed',async()=>{
    await open();await due();
    await env.DB.prepare("CREATE TRIGGER fixture_d1_failure BEFORE UPDATE ON voice_interview_controls BEGIN SELECT RAISE(ABORT,'fixture write failure'); END").run();
    try {
      await runDurableObjectAlarm(stub);expect((await state()).alarm).toBeGreaterThan(Date.now());
      expect((await call())?.state).toBe('active');expect(requests).toHaveLength(1);
    } finally {await env.DB.prepare('DROP TRIGGER fixture_d1_failure').run();}
    await runDurableObjectAlarm(stub);expect((await call())?.state).toBe('closed');
  });
  it('provides no public scheduling or inspection endpoint',async()=>{
    expect((await exports.default.fetch('https://fixture.test/arm',{method:'POST',body:'{}'})).status).toBe(404);
  });
});

// The completion outbox uses the same Workers fetch runtime and must not fail
// before dispatch either. These fixtures never send real email.
for (const status of [200,307]) it(`completion email handles native request and provider status ${status}`,async()=>{
  const jobId=crypto.randomUUID(),uid='notification-'+jobId;
  await env.DB.prepare("INSERT INTO account_deletion_jobs(id,auth_id,phase,kv_keys_json) VALUES(?,?,'complete','[]')").bind(jobId,uid).run();
  await env.DB.prepare("INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES(?,?,'user_request','complete')").bind(jobId,uid).run();
  await env.DB.prepare('INSERT INTO account_deletion_notifications(job_id,email) VALUES(?,?)').bind(jobId,'owner@example.test').run();
  vi.mocked(fetch).mockImplementation(async(input,init)=>{
    const request=new Request(input,init);expect(request.redirect).toBe('manual');requests.push(request.url);
    return status===200?Response.json({id:'fixture_mail_receipt'}):new Response(null,{status,headers:{Location:'https://example.invalid/redirect'}});
  });
  const settings={...env,ENVIRONMENT:'qa',INACTIVITY_MODE:'execute',INACTIVITY_TEST_UID:uid,DELETION_NOTICE_SENDING:'enabled',
    FRONTEND_URL:'https://qa.jobhackai.io',RESEND_API_KEY:'fixture_only'};
  const result=await deliverDeletionNotifications(settings);
  expect(requests).toEqual(['https://api.resend.com/emails']);
  const row=await env.DB.prepare('SELECT state,email,execution_token FROM account_deletion_notifications WHERE job_id=?').bind(jobId).first();
  if(status===200){expect(result.accepted).toBe(1);expect(row).toMatchObject({state:'sent',email:null,execution_token:null});}
  else {expect(result.uncertain).toBe(1);expect(row?.state).toBe('needs_review');expect(row?.execution_token).toBeTruthy();}
});

it('an abandoned audio check is closed by the real alarm without using the free interview',async()=>{
  const result=await check();expect(result.requiresAudioCheck).toBe(true);
  expect((await control())?.reserved_at).toBeNull();
  expect((await state()).alarm).toBeLessThanOrEqual(Date.now()+120000);
  await due();await runDurableObjectAlarm(stub);
  expect((await call())?.state).toBe('closed');expect((await control())?.closed_at).toBeTruthy();
  expect((await env.DB.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first())?.free_session_used).toBe(0);
  expect(await env.DB.prepare('SELECT 1 FROM voice_sessions WHERE id=?').bind(sessionId).first()).toBeNull();
});

it('readiness replaces the setup alarm once and a stale setup alarm cannot close the interview',async()=>{
  const result=await check();const original=await state();
  const active=await activateManagedInterview(appEnv,{uid:'owner',sessionId,attemptId:result.attemptId,role:'Engineer',audioReady:true});
  const activated=await state();expect(activated.alarm).toBeGreaterThan(original.alarm!);
  const setupAt=Date.parse(String((await control())?.audio_check_deadline_at).replace(' ','T')+'Z');
  // Emulate an original alarm already delivered while activation updates D1.
  await runInDurableObject(stub,async(_instance,ctx)=>{await ctx.storage.put('deadline',original.saved);});
  vi.spyOn(Date,'now').mockReturnValue(setupAt+1);
  await runDurableObjectAlarm(stub);
  expect((await state()).alarm).toBe(activated.alarm);expect((await call())?.state).toBe('active');
  expect((await control())?.closed_at).toBeNull();
  const again=await activateManagedInterview(appEnv,{uid:'owner',sessionId,attemptId:result.attemptId,role:'Engineer',audioReady:true});
  expect(again.deadlineAt).toBe(active.deadlineAt);expect((await state()).alarm).toBe(activated.alarm);
  expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(0);
});

const watchState = () => runInDurableObject(stub,async(_instance,ctx)=>ctx.storage.get<{attemptId:string;expiresAt:number;status:string}>('connection'));
const expireConnection = () => runInDurableObject(stub,async(_instance,ctx)=>{
  const watch=await ctx.storage.get<Record<string,unknown>>('connection');
  if (!watch) throw Error('fixture missing connection watch');
  return ctx.storage.put('connection',{...watch,expiresAt:Date.now()-1});
});
describe('durable connection monitoring',()=>{
  it('persists the owned watch before SDP, refreshes without changing time or credit, and does not close healthy calls',async()=>{
    const result=await check({connectionWatch:true});
    expect(result.connectionWatch).toBe(true);
    const initial=await state(),watch=await watchState();
    expect(watch).toMatchObject({attemptId:result.attemptId,status:'watching'});
    expect(initial.alarm).toBe(watch!.expiresAt);
    expect(watch!.expiresAt).toBeLessThanOrEqual(Date.now()+35000);
    expect(await stub.pulseConnection({uid:'owner',sessionId,attemptId:result.attemptId})).toEqual({alive:true});
    expect((await state()).saved).toEqual(initial.saved);
    expect((await watchState())!.expiresAt).toBeLessThanOrEqual(Date.now()+25000);
    await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('active');expect(requests).toHaveLength(1);
    expect((await control())?.reserved_at).toBeNull();
    expect((await env.DB.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first())?.free_session_used).toBe(0);
  });
  it('closes a lost connection before the interview deadline, then admits one replacement with the original time and credit',async()=>{
    const first=await open({connectionWatch:true}),initial=await control();
    await expireConnection();await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('closed');expect(await watchState()).toBeUndefined();
    expect(await control()).toEqual(initial);
    expect((await state()).alarm).toBe(Date.parse(first.deadlineAt.replace(' ','T')+'Z'));
    const next=await open({connectionWatch:true,replacesAttemptId:first.attemptId});
    expect(next.attemptId).not.toBe(first.attemptId);expect(next.deadlineAt).toBe(first.deadlineAt);
    expect((await watchState())?.attemptId).toBe(next.attemptId);
    expect(await stub.pulseConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({alive:false});
    expect(await stub.watchConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({watching:false});
    expect((await watchState())?.attemptId).toBe(next.attemptId);
    expect((await env.DB.prepare("SELECT free_session_used FROM users WHERE auth_id='owner'").first())?.free_session_used).toBe(1);
    expect((await env.DB.prepare('SELECT COUNT(*) n FROM voice_sessions WHERE id=?').bind(sessionId).first())?.n).toBe(1);
    await closeManagedInterview(appEnv,{uid:'owner',sessionId});
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(2);
  });
  it('rejects foreign owners, foreign object names, stale attempts and deletion without extending the lease',async()=>{
    const first=await check({connectionWatch:true}),initial=await watchState();
    for (const request of [
      {uid:'other',sessionId,attemptId:first.attemptId},
      {uid:'owner',sessionId:crypto.randomUUID(),attemptId:first.attemptId},
      {uid:'owner',sessionId,attemptId:crypto.randomUUID()}
    ]) {
      expect(await stub.pulseConnection(request)).toEqual({alive:false});
      expect(await stub.watchConnection(request)).toEqual({watching:false});
    }
    expect(await watchState()).toEqual(initial);
    await env.DB.prepare("INSERT INTO account_deletion_admissions(id,auth_id,origin,state) VALUES(?,'owner','user_request','complete')").bind(crypto.randomUUID()).run();
    expect(await stub.pulseConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({alive:false});
    expect(await watchState()).toEqual(initial);
  });
  it('duplicate arm/watch and activation cannot reset a connection lease',async()=>{
    const first=await check({connectionWatch:true}),watch=await watchState();
    expect(await stub.watchConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({watching:true});
    await activateManagedInterview(appEnv,{uid:'owner',sessionId,attemptId:first.attemptId,role:'Engineer',audioReady:true});
    expect(await watchState()).toEqual(watch);expect((await state()).alarm).toBe(watch!.expiresAt);
  });
  it('a persisted closing claim cannot be revived by a heartbeat or duplicate watch',async()=>{
    const first=await open({connectionWatch:true});
    await runInDurableObject(stub,async(_instance,ctx)=>{
      const watch=await ctx.storage.get<Record<string,unknown>>('connection');
      await ctx.storage.put('connection',{...watch,status:'closing'});
    });
    expect(await stub.pulseConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({alive:false});
    expect(await stub.watchConnection({uid:'owner',sessionId,attemptId:first.attemptId})).toEqual({watching:false});
    await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('closed');expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
  });
  it('ambiguous closure remains held, and alarm redelivery cannot retry hangup or create a replacement',async()=>{
    const first=await open({connectionWatch:true});
    vi.mocked(fetch).mockImplementation(async(input)=>{requests.push(String(input));return new Response(null,{status:404});});
    await expireConnection();await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('uncertain');expect((await control())?.closed_at).toBeNull();
    await runDurableObjectAlarm(stub);await runDurableObjectAlarm(stub);
    expect(await watchState()).toBeUndefined();
    await expect(open({connectionWatch:true,replacesAttemptId:first.attemptId})).rejects.toThrow();
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);expect(requests).toHaveLength(2);
  });
  it('a persisted closing claim resumes without needing browser traffic',async()=>{
    await check({connectionWatch:true});
    await runInDurableObject(stub,async(_instance,ctx)=>{
      const watch=await ctx.storage.get<Record<string,unknown>>('connection');
      await ctx.storage.put('connection',{...watch,status:'closing'});
    });
    await runDurableObjectAlarm(stub);
    expect((await call())?.state).toBe('closed');expect((await control())?.reserved_at).toBeNull();
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
  });
  it('cleans up an admitted provider call if the connection-watch receipt is lost, without exposing SDP or charging',async()=>{
    const binding=appEnv.VOICE_DEADLINES;
    const settings={...appEnv,VOICE_DEADLINES:{getByName(id:string){const actual=binding.getByName(id);return {
      arm:(request:Parameters<typeof actual.arm>[0])=>actual.arm(request),
      async watchConnection(request:Parameters<typeof actual.watchConnection>[0]) {await actual.watchConnection(request);throw Error('private binding diagnostic');}
    };}}};
    await expect(openManagedInterview(settings,{uid:'owner',sessionId,sdp:'v=0 offer',role:'Engineer',connectionWatch:true})).rejects.toThrow('voice_connection_deadline_unavailable');
    expect((await call())?.state).toBe('closed');expect((await control())?.reserved_at).toBeNull();
    await expireConnection();await runDurableObjectAlarm(stub);
    expect(requests.filter(x=>x.endsWith('/hangup'))).toHaveLength(1);
  });
});
