import {monthlyReportStatus} from './monthly-report-status.js';
import { businessHoursElapsed, monthlyReportPeriod } from './operating-policy.js';
import {notificationsEnabled,urgentStatements,notificationStatus,flushOwnerNotifications} from './owner-notifications.js';
// Receipts and deadlines are separate from source freshness and external release authority.
const policies = {preparation:'prepare', reconciliation:'reconcile', coordination:'coordinate'};
const reconciliationSources = ['marblism','campaign','gmail','directory','github'];
const openStates = ['pending','claimed','blocked'];
const defaultScheduleLabels = {preparation:'Legacy interval; verify configured coordinator cadence',reconciliation:'Legacy checker; verify configured coordinator mode',coordination:'Daily huddle within the coordinator'};
// Deployment configuration changes monitoring expectations, never receipts or execution authority.
export function workflowPolicyOverrides(raw) {
  if(raw===undefined||raw==='')return {};
  let value;try{value=JSON.parse(raw);}catch{fail('Invalid workflow policy configuration.',500);}
  if(!value||typeof value!=='object'||Array.isArray(value))fail('Invalid workflow policy configuration.',500);
  for(const [id,p] of Object.entries(value)){
    if(!Object.hasOwn(policies,id)||!p||typeof p!=='object'||Array.isArray(p)||
      Object.keys(p).some(k=>!['mode','reason','maxAgeMinutes','scheduleLabel','dailySlots','graceMinutes'].includes(k))||
      !['active','paused','retired'].includes(p.mode)||typeof p.reason!=='string'||!p.reason.trim()||p.reason.length>1000||
      (p.maxAgeMinutes!==undefined&&(!Number.isInteger(p.maxAgeMinutes)||p.maxAgeMinutes<15||p.maxAgeMinutes>10080))||
      (p.scheduleLabel!==undefined&&(typeof p.scheduleLabel!=='string'||!p.scheduleLabel.trim()||p.scheduleLabel.length>200)))fail('Invalid workflow policy configuration.',500);
    if(p.maxAgeMinutes!==undefined&&!p.scheduleLabel)fail('Changed workflow interval requires its schedule label.',500);
    if(p.dailySlots!==undefined){
      if(!Array.isArray(p.dailySlots)||!p.dailySlots.length||p.dailySlots.length>24||new Set(p.dailySlots).size!==p.dailySlots.length||
        !p.dailySlots.every(s=>typeof s==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s))||
        !Number.isInteger(p.graceMinutes)||p.graceMinutes<0||p.graceMinutes>120||!p.scheduleLabel)fail('Invalid Eastern workflow slots or grace.',500);
      const minutes=p.dailySlots.map(s=>Number(s.slice(0,2))*60+Number(s.slice(3))).sort((a,b)=>a-b);
      if(minutes.some((m,i)=>i&&m-minutes[i-1]<60)||1440-minutes.at(-1)+minutes[0]<60)fail('Workflow slots must be at least one hour apart.',500);
      if(id==='coordination'&&p.dailySlots.length!==1)fail('Daily coordination requires exactly one daily slot.',500);
    }else if(p.graceMinutes!==undefined)fail('Workflow grace requires daily slots.',500);
  }
  return value;
}
const easternParts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function localParts(date){return Object.fromEntries(easternParts.formatToParts(date).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));}
export function expectedWorkflowSlot(policy,now){
  if(!policy?.dailySlots)return null;
  const local=localParts(now),midnight=Date.UTC(Number(local.year),Number(local.month)-1,Number(local.day)),slots=[];
  // Match possible Eastern UTC offsets against Intl, rather than assuming a 24-hour day.
  // Repeated fall-back local slots run once (earliest occurrence); nonexistent spring slots are skipped.
  for(let day=-2;day<=1;day++){
    const date=new Date(midnight+day*86400000),ymd=date.toISOString().slice(0,10);
    for(const slot of policy.dailySlots){
      const candidates=[4,5].map(offset=>new Date(Date.parse(`${ymd}T${slot}:00Z`)+offset*3600000)).filter(candidate=>{
        const p=localParts(candidate);return `${p.year}-${p.month}-${p.day}`===ymd&&`${p.hour}:${p.minute}`===slot;
      });
      if(candidates.length)slots.push(candidates[0].getTime());
    }
  }
  slots.sort((a,b)=>a-b);
  const grace=policy.graceMinutes*60000,due=slots.filter(time=>time+grace<=now.getTime()).at(-1),next=slots.find(time=>time+grace>now.getTime());
  return {timeZone:'America/New_York',graceMinutes:policy.graceMinutes,expectedSlotAt:due===undefined?null:new Date(due).toISOString(),nextExpectedSlotAt:next===undefined?null:new Date(next).toISOString()};
}
const parse = value => value ? JSON.parse(value) : null;
function fail(message, status=400) { throw Object.assign(new Error(message), {status}); }
function text(value,max=4000) { if(typeof value!=='string'||!value.trim()||value.length>max)fail('A bounded, nonempty explanation is required.');return value; }
function key(value) { if(typeof value!=='string'||!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value))fail('Invalid reference.');return value; }
// Cycle identities share the operating API format, including bootstrap's UTC T/Z markers.
function cycleKey(value) { if(typeof value!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_:.-]{0,159}$/.test(value))fail('Invalid operating cycle reference.');return value; }
function future(value,now) { const time=Date.parse(value);if(!Number.isFinite(time)||time<=Date.parse(now)||time>Date.parse(now)+7*86400000)fail('A next checkpoint within seven days is required.');return new Date(time).toISOString(); }
function evidence(input) {
  if(!Array.isArray(input)||!input.length||input.length>30)fail('Independent source evidence is required.');
  return input.map(e=>{let valid=false;try{valid=new URL(e.url).protocol==='https:';}catch{}if(!valid)fail('Use an HTTPS evidence URL.');return {url:e.url,fact:text(e.fact)};});
}
async function readBody(request) {
  const reader=request.body?.getReader();if(!reader)fail('Missing JSON.');
  const chunks=[];let size=0;
  while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>196608){await reader.cancel();fail('Request too large.',413);}chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  try{return JSON.parse(new TextDecoder().decode(bytes));}catch{fail('Invalid JSON.');}
}
const actor = identity => identity.id || (identity.role==='owner'?'owner':'unknown');
function canRun(identity,workflow) { return Object.hasOwn(policies,workflow)&&(identity.role==='owner'||identity.capabilities?.includes(policies[workflow])); }
function preparationWork(board) {
  return board.items.filter(i=>{
    if(!i.workId||i.unfinishedDependencies?.length||['sent','published','closed','scheduled'].includes(i.nativeState))return false;
    if(i.productionReview?.status==='declined')return false;
    // Accepted QA has a separate preparation task; old draft approval is not production readiness.
    if(['needs_packet','source_changed','changes_requested'].includes(i.productionReview?.status))
      return !i.productionReview.productionRecorded&&!i.blocker?.trim();
    return ['up_next','in_progress','ready','blocked'].includes(i.preparation)&&
      !(i.preparation==='blocked'&&i.blocker?.trim())&&i.boardLane!=='ready'&&!i.handoff&&!['approve','decline'].includes(i.decision?.action);
  });
}
function preparationQueue(board) {
  const items=preparationWork(board);
  return {eligibleCount:items.length,items:items.slice(0,20).map(i=>({id:i.id,title:i.title,department:i.department,nextAction:i.nextAction})),
    awaitingOwner:board.items.filter(i=>i.boardLane==='ready'&&!['gmail','directory'].includes(i.source)).map(i=>i.id)};
}
async function baseline(db) {
  const [items,sources,handoffs,runs]=await Promise.all([
    db.prepare('SELECT id,version,document,snapshot_revision,checked_at,native_state FROM work_items').all(),
    db.prepare('SELECT source,version,checked_at FROM source_health').all(),
    db.prepare("SELECT decision_id,version,status FROM work_handoffs WHERE status IN ('pending','claimed','blocked')").all(),
    db.prepare('SELECT id FROM coordination_runs ORDER BY created_at DESC LIMIT 20').all(),
  ]);
  return {items:items.results,sources:sources.results,handoffs:handoffs.results,coordination:runs.results.map(r=>r.id)};
}
export function periodFor(workflow,now,policy) {
  if (workflow!=='coordination' && policy?.dailySlots) return `slot:${expectedWorkflowSlot({...policy,graceMinutes:0},new Date(now)).expectedSlotAt}`;
  if(workflow==='reconciliation')return `${now.slice(0,14)}${Number(now.slice(14,16))<30?'00':'30'}`;
  return workflow==='coordination'?new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now)):now.slice(0,13);
}
async function retirementPreflight(db,overrides) {
  if(overrides.preparation?.mode!=='retired')return;
  const open=await db.prepare("SELECT 1 AS found FROM work_handoffs h JOIN work_items w ON w.id=h.item_id WHERE h.status IN ('pending','claimed','blocked') AND w.native_state NOT IN ('sent','published','closed','scheduled') AND NOT EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=w.id AND r.stage='qa_verified') LIMIT 1").first();
  if(open)fail('Preparation cannot be retired while actionable owner handoffs remain. Keep it paused or active until the handoffs are resolved through their existing owner.',500);
}
async function start(db,input,identity,now,overrides={}) {
  if(!canRun(identity,input.workflow))fail('Workflow capability required.',403);
  if(input.workflow==='preparation')await retirementPreflight(db,overrides);
  if(overrides[input.workflow]&&overrides[input.workflow].mode!=='active')fail('This workflow is paused or retired. Follow its recorded replacement instead of restarting it.',409);
  const workflow=input.workflow;let cycle=null;
  if(input.cycleId){cycle=await db.prepare('SELECT * FROM operating_cycles WHERE id=?').bind(cycleKey(input.cycleId)).first();if(!cycle||cycle.created_by!==actor(identity)||cycle.state!=='running'||!parse(cycle.required_stages).some(s=>s.workflow===workflow))fail('Workflow is not assigned to this operating cycle.',409);}
  const logicalPeriod=cycle?parse(cycle.required_stages).find(s=>s.workflow===workflow).period:periodFor(workflow,now,overrides[workflow]);let period=logicalPeriod,retryOf=null;
  if(input.retryOf!==undefined){key(input.retryOf);if(!cycle)fail('Explicit stage retry requires its persisted operating cycle.',409);}
  let old=cycle?await db.prepare("SELECT id,actor,status,lease_until,baseline,period FROM workflow_runs WHERE workflow=? AND json_extract(baseline,'$.operatingCycleId')=? ORDER BY rowid DESC LIMIT 1").bind(workflow,cycle.id).first():await db.prepare('SELECT id,actor,status,lease_until,baseline,period FROM workflow_runs WHERE workflow=? AND period=?').bind(workflow,period).first();
  // Preserve an hourly receipt created before the cadence change in its actual half-hour slot.
  if(!cycle&&!old&&workflow==='reconciliation'&&!overrides[workflow]?.dailySlots)old=await db.prepare(`SELECT id,actor,status,lease_until FROM workflow_runs
    WHERE workflow=? AND period=? AND started_at>=? AND started_at<?`)
    .bind(workflow,now.slice(0,13),`${period}:00.000Z`,new Date(Date.parse(`${period}:00.000Z`)+30*60000).toISOString()).first();
  if(old){
    if(cycle&&parse(old.baseline)?.operatingCycleId!==cycle.id)fail('Existing period belongs to a different assignment.',409);
    if(old.actor!==actor(identity))fail('This period is owned by another executor.',409);
    const reused=()=>{const {baseline:storedBaseline,...saved}=old;return {...saved,...(parse(storedBaseline)?.coordinationPeriod?{coordinationPeriod:parse(storedBaseline).coordinationPeriod}:{}),reused:true};};
    if(input.retryOf===undefined)return reused();
    if(old.id!==input.retryOf){if(parse(old.baseline)?.retryOf===input.retryOf)return reused();fail('Retry must reference the latest exact operating attempt.',409);}
    if(old.status!=='running'||old.lease_until>now)fail('Only an expired inspected running stage can be retried.',409);
    const recovery=await db.prepare('SELECT * FROM workflow_recoveries WHERE run_id=?').bind(old.id).first();
    if(!recovery||!['no_external_action','verified_side_effects'].includes(recovery.resolution))fail('Inspect actual side effects and acknowledge exact native recovery before retrying.',409);
    const binding=await db.prepare('SELECT run_id FROM operating_stage_bindings WHERE cycle_id=? AND workflow=? ORDER BY rowid DESC LIMIT 1').bind(cycle.id,workflow).first();
    if(binding?.run_id!==old.id)fail('Bind the original started attempt before retrying it.',409);
    retryOf=old.id;period=`${logicalPeriod}:retry:${old.id}`;
  }else if(input.retryOf!==undefined)fail('No owned operating attempt exists to retry.',409);
  const id=crypto.randomUUID(),lease=new Date(Date.parse(now)+60*60000).toISOString(),before=await baseline(db);if(cycle){before.operatingCycleId=cycle.id;if(retryOf)before.retryOf=retryOf;if(workflow==='coordination')before.coordinationPeriod=periodFor('coordination',cycle.scheduled_slot);}
  // Check and insert atomically: a slow previous check must not overlap the next slot.
  const result=await db.prepare(`INSERT INTO workflow_runs(id,workflow,period,actor,started_at,lease_until,baseline)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(
      SELECT 1 FROM workflow_runs WHERE workflow=? AND status='running' AND lease_until>?
    ) ON CONFLICT DO NOTHING`)
    .bind(id,workflow,period,actor(identity),now,lease,JSON.stringify(before),workflow,now).run();
  if(!result.meta?.changes)fail('Another run already owns this period or this workflow is still running. Read workflow status and wait for the next scheduled check.',409);
  return {id,workflow,period,...(retryOf?{retryOf}:{}),...(before.coordinationPeriod?{coordinationPeriod:before.coordinationPeriod}:{}),status:'running',startedAt:now,leaseUntil:lease};
}
async function activeRun(db,id,identity,now) {
  const run=await db.prepare('SELECT * FROM workflow_runs WHERE id=?').bind(key(id)).first();
  if(!run||run.actor!==actor(identity)||!canRun(identity,run.workflow))fail('Run is not owned by this executor.',403);
  if(run.status!=='running'||run.lease_until<=now)fail('Run finished or expired. Start the next scheduled period.',409);
  return run;
}
// Recovery acknowledges inspected side effects; it never edits the original attempt.
async function recover(db,input,identity,now) {
  const run=await db.prepare('SELECT * FROM workflow_runs WHERE id=?').bind(key(input.id)).first();
  if(!run || (identity.role!=='owner' && (run.actor!==actor(identity)||!canRun(identity,run.workflow))))fail('Only this executor or the owner can acknowledge recovery.',403);
  if(run.status!=='running'||run.lease_until>now)fail('Only an expired running attempt can be recovered; never take over a live lease.',409);
  if(input.expectedActor!==run.actor || input.expectedStartedAt!==run.started_at || input.expectedLeaseUntil!==run.lease_until)fail('The inspected attempt changed. Reload before recovery.',409);
  if(!['no_external_action','verified_side_effects'].includes(input.resolution))fail('Resolve uncertain side effects before acknowledging recovery.');
  const summary=text(input.summary),proof=evidence(input.evidence);
  const existing=await db.prepare('SELECT * FROM workflow_recoveries WHERE run_id=?').bind(run.id).first();
  if(existing){
    if(existing.actor===actor(identity)&&existing.summary===summary&&existing.resolution===input.resolution&&existing.evidence===JSON.stringify(proof))return {saved:true,reused:true,recovery:existing};
    fail('This recovery already has immutable evidence.',409);
  }
  const saved=await db.prepare(`INSERT INTO workflow_recoveries(run_id,actor,expected_actor,expected_started_at,expected_lease_until,resolution,summary,evidence,recorded_at)
    SELECT id,?,actor,started_at,lease_until,?,?,?,? FROM workflow_runs
    WHERE id=? AND actor=? AND started_at=? AND lease_until=? AND status='running' AND lease_until<=?
    ON CONFLICT DO NOTHING`).bind(actor(identity),input.resolution,summary,JSON.stringify(proof),now,run.id,input.expectedActor,input.expectedStartedAt,input.expectedLeaseUntil,now).run();
  if(!saved.meta?.changes)fail('Recovery changed concurrently. Read the saved acknowledgment.',409);
  return {saved:true,recovery:await db.prepare('SELECT * FROM workflow_recoveries WHERE run_id=?').bind(run.id).first()};
}
export async function verifyRunWrite(db,input,identity,now) {
  return input.runId ? activeRun(db,input.runId,identity,now) : null;
}
export async function recordRunWrite(db,run,kind,reference,version,result,now) {
  if(!run)return;
  const saved=await db.prepare(`INSERT INTO workflow_run_writes(run_id,kind,reference,version,result,recorded_at)
    SELECT id,?,?,?,?,? FROM workflow_runs WHERE id=? AND status='running' AND lease_until>? ON CONFLICT DO NOTHING`)
    .bind(kind,reference,version,JSON.stringify(result),now,run.id,now).run();
  if(!saved.meta?.changes)fail('The write completed but its run receipt changed. Reload workflow status.',409);
}
function sourceCoverage(writes) {
  // Use the latest observation from this run. A later failed check supersedes an earlier success.
  const observations = new Map(writes.filter(w=>w.kind==='source').map(w=>[w.reference,w.result]));
  const verified = reconciliationSources.filter(source=>observations.get(source)?.checked===true&&observations.get(source)?.status==='current');
  const missing = reconciliationSources.filter(source=>!observations.get(source)?.attempted);
  const unsuccessful = reconciliationSources.filter(source=>!verified.includes(source)&&!missing.includes(source));
  return {required:reconciliationSources,verified,missing,unsuccessful,complete:verified.length===reconciliationSources.length};
}
function completeReconciliation(result) {
  return reconciliationSources.every(source=>result?.coverage?.verified?.includes(source));
}
async function finish(db,input,identity,now,loadBoard,env) {
  const run=await activeRun(db,input.id,identity,now);
  if(!['advanced','checked','blocked','failed'].includes(input.outcome))fail('Invalid run outcome.');
  const result={summary:text(input.summary),evidence:input.outcome==='failed'?[]:evidence(input.evidence)};
  if(input.escalation!==undefined){
    if(!['serious_customer_harm','uncontrolled_spending','commitment_at_risk'].includes(input.escalation))fail('Invalid escalation reason.');
    result.escalation=input.escalation;
  }
  if(input.outcome==='blocked'){result.blocker=text(input.blocker);result.nextCheckAt=future(input.nextCheckAt,now);}
  const writes=(await db.prepare('SELECT kind,reference,result FROM workflow_run_writes WHERE run_id=? ORDER BY recorded_at,version').bind(run.id).all()).results.map(w=>({...w,result:parse(w.result)}));
  const refs=(kind,predicate)=>[...new Set(writes.filter(w=>w.kind===kind&&predicate(w.result)).map(w=>w.reference))];
  result.advancedItems=refs('item',r=>r.advanced);
  const latestSources = [...new Map(writes.filter(w=>w.kind==='source').map(w=>[w.reference,w])).values()];
  result.checkedSources=latestSources.filter(w=>w.result.checked&&w.result.status==='current').map(w=>w.reference);
  if(run.workflow==='reconciliation')result.coverage=sourceCoverage(writes);
  result.checkedItems=refs('item',r=>r.checked);
  result.coordination=refs('coordination',r=>r.cadence==='daily'&&r.period===(parse(run.baseline)?.coordinationPeriod||run.period));
  result.completedHandoffs=(await db.prepare("SELECT decision_id FROM work_handoffs WHERE claimed_by=? AND status='completed' AND updated_at>=?").bind(run.id,run.started_at).all()).results.map(h=>h.decision_id);
  const handoffs=(await db.prepare("SELECT h.* FROM work_handoffs h JOIN work_items w ON w.id=h.item_id WHERE h.status IN ('pending','claimed','blocked') AND w.native_state NOT IN ('sent','published','closed','scheduled') AND NOT EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=w.id AND r.stage='qa_verified')").all()).results;
  if(input.outcome==='advanced'&&!result.advancedItems.length&&!result.completedHandoffs.length)fail('No saved work changed. A run cannot claim advancement without an artifact.');
  if(run.workflow!=='coordination'&&['advanced','checked'].includes(input.outcome)&&!result.checkedSources.length&&!result.checkedItems.length)fail('Record fresh source or item checks owned by this run before reporting success.');
  if(run.workflow==='reconciliation'&&['advanced','checked'].includes(input.outcome)&&!result.coverage.complete)fail(`Reconciliation source coverage is incomplete. Missing: ${result.coverage.missing.join(', ')||'none'}. Unsuccessful: ${result.coverage.unsuccessful.join(', ')||'none'}. Record fresh source-health observations owned by this run or finish blocked/failed with the actual obstacle.`);
  if(run.workflow==='preparation'&&['checked','blocked'].includes(input.outcome)){
    if(!loadBoard)fail('Preparation completion requires the canonical dependency projection.',500);
    const runnable=preparationWork(await loadBoard());
    if(runnable.length)fail(`Eligible preparation remains: ${runnable.slice(0,5).map(i=>i.id).join(', ')}. Advance independent work or record its specific verified blocker on that item. Finished packets awaiting owner review do not block other preparation.`);
    if(handoffs.some(h=>h.status!=='blocked'||h.next_check_at<=now))fail('A decision handoff still needs follow-up. Resolve it or record its specific blocker and checkpoint before closing this run.');
  }
  if(run.workflow==='coordination'&&['advanced','checked'].includes(input.outcome)&&!result.coordination.length)fail('Record the department assessment before completing coordination.');
  const update=db.prepare("UPDATE workflow_runs SET status=?,finished_at=?,result=? WHERE id=? AND status='running' AND lease_until>?")
    .bind(input.outcome,now,JSON.stringify(result),run.id,now);
  const notices=[];
  if(notificationsEnabled(env)){
    if(result.escalation)notices.push(...urgentStatements(db,run,result,now,env));
  }
  const [saved]=await db.batch([update,...notices]);
  if(!saved.meta?.changes)fail('Run changed.',409);
  return {saved:true,id:run.id,status:input.outcome,...result};
}
async function handoff(db,input,identity,now) {
  const run=await activeRun(db,input.runId,identity,now);
  if(run.workflow!=='preparation')fail('The preparation owner handles decision follow-up.',403);
  const row=await db.prepare('SELECT * FROM work_handoffs WHERE decision_id=?').bind(key(input.decisionId)).first();
  if(!row||row.version!==input.expectedVersion||!openStates.includes(row.status))fail('Handoff changed. Reload it.',409);
  if(await db.prepare("SELECT 1 AS found FROM work_receipts WHERE item_id=? AND stage='qa_verified'").bind(row.item_id).first())fail('This draft handoff is historical after accepted QA. Use its separate production review.',409);
  if(input.action==='claim'){
    if(row.status==='claimed'&&row.lease_until>now&&row.claimed_by!==run.id)fail('Another run holds this handoff.',409);
    const saved=await db.prepare("UPDATE work_handoffs SET status='claimed',version=version+1,claimed_by=?,lease_until=?,updated_at=? WHERE decision_id=? AND version=? AND NOT EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=work_handoffs.item_id AND r.stage='qa_verified')")
      .bind(run.id,run.lease_until,now,row.decision_id,row.version).run();
    if(!saved.meta?.changes)fail('Handoff changed.',409);
  } else {
    if(row.claimed_by!==run.id||row.lease_until<=now||row.status!=='claimed')fail('Claim this handoff before resolving it.',409);
    const result={summary:text(input.summary),evidence:evidence(input.evidence)};
    let next=null,status,itemVersion=null;
    if(input.action==='block'){status='blocked';result.blocker=text(input.blocker);next=future(input.nextCheckAt,now);}
    else if(input.action==='complete'){
      const item=await db.prepare('SELECT * FROM work_items WHERE id=?').bind(row.item_id).first();
      itemVersion=item.version;
      const snapshot=await db.prepare('SELECT payload FROM work_snapshots WHERE item_id=? AND revision=?').bind(item.id,item.snapshot_revision).first();
      const doc=parse(item.document),health=await db.prepare('SELECT * FROM source_health WHERE source=?').bind(item.source).first();
      if(!snapshot||!item.checked_at||Date.parse(now)-Date.parse(item.checked_at)>86400000||doc.preparation!=='ready'||doc.blocker||!health||health.status!=='current'||Date.parse(now)-Date.parse(health.last_success_at)>health.max_age_minutes*60000)fail('A complete current review packet is required to finish this handoff.');
      if(row.action==='changes'&&item.snapshot_revision===row.revision)fail('Requested changes require a revised saved packet.');
      if(!['revised','verified_for_release'].includes(input.resolution))fail('Name the preparation outcome.');
      if(input.resolution==='revised'&&item.snapshot_revision===row.revision)fail('No revised packet was saved.');
      if(input.resolution==='verified_for_release'&&(row.action!=='approve'||item.snapshot_revision!==row.revision))fail('Only the unchanged approved revision can proceed to separate release checks.');
      result.resolution=input.resolution;result.snapshotRevision=item.snapshot_revision;status='completed';
    } else fail('Invalid handoff operation.');
    const saved=await db.prepare(`UPDATE work_handoffs SET status=?,version=version+1,result=?,next_check_at=?,lease_until=NULL,updated_at=?
      WHERE decision_id=? AND version=? AND claimed_by=? AND NOT EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=work_handoffs.item_id AND r.stage='qa_verified') AND (? IS NULL OR EXISTS(SELECT 1 FROM work_items WHERE id=work_handoffs.item_id AND version=?))`)
      .bind(status,JSON.stringify(result),next,now,row.decision_id,row.version,run.id,itemVersion,itemVersion).run();
    if(!saved.meta?.changes)fail('Handoff changed.',409);
  }
  return db.prepare('SELECT * FROM work_handoffs WHERE decision_id=?').bind(row.decision_id).first();
}
export function handoffNextAction(h) {
  if(h.status==='blocked')return `${h.department}: ${parse(h.result)?.blocker||'Resolve the recorded blocker'}. Check again ${h.next_check_at}.`;
  if(h.action==='changes')return `${h.department}: revise the saved packet from the owner's feedback: ${h.note}`;
  return h.note?`${h.department}: resolve the approval note, verify the final packet and preserve the exact decision: ${h.note}`:`${h.department}: verify release prerequisites for the approved revision. Release still requires its separate authorization.`;
}
export async function workflowStatus(db,now=new Date(),overrides={}) {
  const stamp=now.toISOString();
  const [specs,runs,handoffs,alerts,health,unfinished,recoveryCandidates]=await Promise.all([
    db.prepare('SELECT * FROM workflow_policies ORDER BY id').all(),
    db.prepare(`SELECT workflow_runs.*,(SELECT json_object('actor',actor,'resolution',resolution,'summary',summary,'evidence',json(evidence),'recordedAt',recorded_at) FROM workflow_recoveries WHERE run_id=workflow_runs.id) AS recovery FROM workflow_runs WHERE id IN (SELECT id FROM (SELECT id,ROW_NUMBER() OVER(PARTITION BY workflow ORDER BY started_at DESC) AS n FROM workflow_runs) WHERE n<=8) OR id IN (SELECT id FROM (SELECT id,ROW_NUMBER() OVER(PARTITION BY workflow ORDER BY started_at DESC) AS n FROM workflow_runs WHERE period NOT LIKE 'manual:%') WHERE n<=8) ORDER BY started_at DESC`).all(),
    db.prepare("SELECT h.*,w.document FROM work_handoffs h JOIN work_items w ON w.id=h.item_id WHERE h.status IN ('pending','claimed','blocked') AND w.native_state NOT IN ('sent','published','closed','scheduled') AND NOT EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=w.id AND r.stage='qa_verified') ORDER BY h.due_at").all(),
    db.prepare('SELECT * FROM workflow_alerts WHERE resolved_at IS NULL ORDER BY first_seen_at').all(),
    db.prepare('SELECT source,status,checked_at FROM source_health').all(),
    db.prepare("SELECT workflow,COUNT(*) AS count,SUM(CASE WHEN lease_until<=? THEN 1 ELSE 0 END) AS stalled,MIN(started_at) AS oldest FROM workflow_runs WHERE status='running' AND NOT EXISTS(SELECT 1 FROM workflow_recoveries WHERE run_id=workflow_runs.id) GROUP BY workflow").bind(stamp).all(),
    db.prepare("SELECT id,workflow,actor,started_at,lease_until FROM workflow_runs WHERE status='running' AND lease_until<=? AND NOT EXISTS(SELECT 1 FROM workflow_recoveries WHERE run_id=workflow_runs.id) ORDER BY started_at,id LIMIT 51").bind(stamp).all(),
  ]);
  const workflows=specs.results.map(savedSpec=>{
    const override=overrides[savedSpec.id],spec={...savedSpec,max_age_minutes:override?.maxAgeMinutes??savedSpec.max_age_minutes};
    const schedule=expectedWorkflowSlot(override,now);
    const run=runs.results.find(r=>r.workflow===spec.id),result=parse(run?.result);
    const dueCoordinationPeriod=spec.id==='coordination'&&schedule?.expectedSlotAt?periodFor('coordination',schedule.expectedSlotAt):null;
    const lastFinished=runs.results.find(r=>r.workflow===spec.id&&!r.period.startsWith('manual:')&&['advanced','checked'].includes(r.status)&&(spec.id!=='reconciliation'||completeReconciliation(parse(r.result)))&&
      (!dueCoordinationPeriod||(parse(r.baseline)?.coordinationPeriod||r.period)===dueCoordinationPeriod));
    // Keep immutable run history, but a subsequent audit failure supersedes its health claim.
    const disputedSources=spec.id==='reconciliation'&&run?health.results.filter(h=>reconciliationSources.includes(h.source)&&h.status!=='current'&&h.checked_at>=run.started_at).map(h=>h.source):[];
    let status='waiting';
    if(run?.status==='running'&&!run.recovery)status=run.lease_until>stamp?'running':'stalled';
    else if(run?.status==='failed')status='failed';
    else if(run?.status==='blocked')status=result?.nextCheckAt>stamp?'blocked':'overdue';
    else if(spec.id==='reconciliation'&&run&&(!completeReconciliation(result)||disputedSources.length))status='incomplete';
    else if(schedule?.expectedSlotAt?(!lastFinished||lastFinished.started_at<schedule.expectedSlotAt):now.getTime()-Date.parse(lastFinished?.finished_at||spec.created_at)>spec.max_age_minutes*60000)status='missing';
    else if(lastFinished)status='current';
    const outstanding=unfinished.results.find(row=>row.workflow===spec.id);
    if(outstanding)status=outstanding.stalled?'stalled':'running';
    // Pausing future work cannot hide an unfinished attempt or an overdue owner handoff.
    if(override&&override.mode!=='active'&&!['running','stalled'].includes(status))status=override.mode;
    const retirementConflict=spec.id==='preparation'&&override?.mode==='retired'&&handoffs.results.length>0;
    if(retirementConflict)status='retirement_conflict';
    return {...spec,scope:'workflow_stage_only',ownerUpdateCompletion:'See operating cycle delivery state',status,mode:override?.mode||'active',policyReason:override?.reason||null,scheduleLabel:override?.scheduleLabel||defaultScheduleLabels[spec.id],schedule,outstandingAttempts:outstanding?{count:outstanding.count,stalled:outstanding.stalled,oldestStartedAt:outstanding.oldest}:null,disputedSources,requiredSources:spec.id==='reconciliation'?reconciliationSources:[],lastRun:run?{id:run.id,status:run.status,startedAt:run.started_at,finishedAt:run.finished_at,result,recovery:parse(run.recovery)}:null,lastSuccessAt:lastFinished?.finished_at||null};
  });
  const jobs=handoffs.results.map(h=>{const {document,...rest}=h;return {...rest,title:parse(document).title,nextAction:handoffNextAction(h),overdue:(h.status==='blocked'?h.next_check_at:h.due_at)<=stamp};});
  // Derive immediately on reads as well as persisting on cron; a late cron cannot make stale work green.
  const active=[...workflows.filter(w=>['missing','stalled','failed','blocked','overdue','incomplete','retirement_conflict'].includes(w.status)).map(w=>({id:`workflow-${w.id}`,immediate:!!w.lastRun?.result?.escalation,detail:`${w.label}: ${w.status}. ${w.status==='retirement_conflict'?'Actionable owner handoffs require preparation. Restore its reviewed active executor and policy before claiming those handoffs; do not discard them. ':''}${w.outstandingAttempts?.stalled?`${w.outstandingAttempts.stalled} unfinished attempt(s) have expired leases; oldest started ${w.outstandingAttempts.oldestStartedAt}. Inspect side effects before recovery.`:w.status==='missing'&&w.schedule?.expectedSlotAt?`No completed run began at or after the expected ${w.schedule.expectedSlotAt} slot; its ${w.schedule.graceMinutes}-minute grace has elapsed.`:w.disputedSources.length?`Later source checks invalidate the saved success: ${w.disputedSources.join(', ')}.`:w.status==='incomplete'?'The saved run did not verify all required sources.':w.lastRun?.result?.blocker||w.lastRun?.result?.summary||'No completed run receipt within the expected interval.'}`})),
    ...jobs.filter(h=>h.overdue).map(h=>({id:`handoff-${h.decision_id}`,detail:`${h.title}: ${h.department} follow-up is overdue. ${h.nextAction}`}))];
  return {checkedAt:stamp,workflows,handoffs:jobs,recoveryCandidates:recoveryCandidates.results.slice(0,50),recoveryCandidatesTruncated:recoveryCandidates.results.length>50,monthlyReport:await monthlyReportStatus(db,now),alerts:active.map(a=>{const firstSeenAt=alerts.results.find(old=>old.id===a.id)?.first_seen_at||stamp;return {...a,firstSeenAt,notificationDue:a.immediate||businessHoursElapsed(firstSeenAt,now.getTime())};})};
}
export async function checkWorkflowDeadlines(env,now=new Date()) {
  const db=env.DASHBOARD_DB,status=await workflowStatus(db,now,workflowPolicyOverrides(env.DASHBOARD_WORKFLOW_POLICIES)),stamp=now.toISOString();
  // Keep all deadline alerts internal. The outbox dispatches only explicitly saved urgent events.
  const statements=status.alerts.map(a=>db.prepare(`INSERT INTO workflow_alerts(id,detail,first_seen_at,last_seen_at) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET detail=excluded.detail,last_seen_at=excluded.last_seen_at,
      first_seen_at=CASE WHEN workflow_alerts.resolved_at IS NULL THEN workflow_alerts.first_seen_at ELSE excluded.first_seen_at END,resolved_at=NULL`)
    .bind(a.id,a.detail,stamp,stamp));
  const ids=status.alerts.map(a=>a.id);
  statements.push(db.prepare(`UPDATE workflow_alerts SET resolved_at=? WHERE resolved_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))`).bind(stamp,JSON.stringify(ids)));
  await db.batch(statements);
  console.log(JSON.stringify({event:'workflow_deadlines_checked',checkedAt:stamp,alerts:ids}));
  status.ownerNotifications=await flushOwnerNotifications(env,now);
  console.log(JSON.stringify({event:'owner_notifications_checked',...status.ownerNotifications}));
  return status;
}
export async function workflowApi(request,env,identity,now=new Date(),loadBoard,execution={}) {
  try {
    const path=new URL(request.url).pathname,db=env.DASHBOARD_DB,overrides=workflowPolicyOverrides(env.DASHBOARD_WORKFLOW_POLICIES);
    if(request.method==='GET'&&path==='/api/workflow'){
      const status=await workflowStatus(db,now,overrides);
      status.ownerNotifications=await notificationStatus(env);
      if(loadBoard)status.preparationQueue=preparationQueue(await loadBoard());
      return Response.json(status,{headers:{'Cache-Control':'no-store'}});
    }
    if(request.method!=='POST')fail('Method not allowed.',405);
    const input=await readBody(request),stamp=now.toISOString();let result;
    if(!input||typeof input!=='object'||Array.isArray(input))fail('A JSON object is required.');
    if(path==='/api/workflow/recover')result=await recover(db,input,identity,stamp);
    else if(path==='/api/workflow/start')result=await start(db,input,identity,stamp,overrides);
    else if(path==='/api/workflow/finish'){
      result=await finish(db,input,identity,stamp,loadBoard,env);
      if(result.escalation&&notificationsEnabled(env)){
        const dispatch=flushOwnerNotifications(env,now,execution.transport||fetch,`urgent:${result.id}`)
          .catch(()=>({status:'dispatch_unverified',attempted:null}));
        // Persisted completion must not be lost if the provider is unavailable.
        // waitUntil keeps the bounded attempt alive after the HTTP response.
        if(execution.ctx)execution.ctx.waitUntil(dispatch.then(outcome=>console.log(JSON.stringify({event:'urgent_owner_notification_checked',...outcome}))));
        else result.ownerNotification=await dispatch;
      }
    }
    else if(path==='/api/workflow/handoff')result=await handoff(db,input,identity,stamp);
    else fail('Not found.',404);
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
  }catch(error){if(error.status)return Response.json({error:error.message},{status:error.status,headers:{'Cache-Control':'no-store'}});throw error;}
}
