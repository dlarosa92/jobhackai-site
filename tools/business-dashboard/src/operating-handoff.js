import {workflowStatus,workflowPolicyOverrides,periodFor} from './workflow.js';
// D1 is the source of truth. Stage receipts never substitute for an observed owner update.
// Delivery evidence comes from an independent transcript reader using existing reconcile access.
// This is executable separation, not a separate cryptographic principal or proof of human reading.
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const json=value=>JSON.parse(value);
const terminal=['completed','finished_with_blocks'];
export const requiredOperatingWorkflows=['local_research','core_prospects','marketing','product','retrospective','lessons','monthly_report'];
export function normalizeReportText(value){return value.replace(/\r\n?/g,'\n').normalize('NFC').trim();}
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));return value;}
export const stableJson=value=>JSON.stringify(canonical(value));
export async function contentDigest(value){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');}
function text(value,name,max=4000){if(typeof value!=='string'||!value.trim()||value.length>max)fail(`Invalid ${name}.`);return value;}
function key(value,name='reference'){if(typeof value!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_:.-]{0,159}$/.test(value))fail(`Invalid ${name}.`);return value;}
function object(value,name,max=60000){if(!value||typeof value!=='object'||Array.isArray(value)||stableJson(value).length>max)fail(`Invalid ${name}.`);return value;}
function version(value){if(!Number.isSafeInteger(value)||value<0)fail('Invalid expected version.');return value;}
function timestamp(value,name){if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))fail(`Invalid ${name}.`);return new Date(value).toISOString();}
const actor=identity=>text(identity.id,'authenticated actor',300);
function capability(identity,name){if(identity.role!=='owner'&&!identity.capabilities?.includes(name))fail(`${name} capability required.`,403);}
async function body(request){const reader=request.body?.getReader();if(!reader)fail('Missing JSON.');let size=0;const chunks=[];while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>262144){await reader.cancel();fail('Request too large.',413);}chunks.push(value);}const data=new Uint8Array(size);let i=0;for(const c of chunks){data.set(c,i);i+=c.length;}try{return object(JSON.parse(new TextDecoder().decode(data)),'JSON request',262144);}catch(e){if(e.status)throw e;fail('Invalid JSON.');}}
function destinations(env){let ids;try{ids=JSON.parse(env.OPERATING_DESTINATION_THREAD_IDS||'[]');}catch{fail('Invalid destination configuration.',500);}if(!Array.isArray(ids)||!ids.length||!ids.every(x=>typeof x==='string'&&x.trim()))fail('An explicit operating destination allowlist is required.',503);return ids;}
function refs(value,name){if(!Array.isArray(value)||!value.length||value.length>30)fail(`Saved ${name} is required.`);for(const x of value){object(x,name);text(x.reference,'evidence reference',2000);text(x.fact,'evidence fact',12000);}return value;}

export async function productionReviewState(db,attempt=0){
 const before=await db.prepare('SELECT decision_version FROM operating_state WHERE id=1').first();
 const rows=(await db.prepare(`SELECT w.id,w.document,w.snapshot_revision,w.checked_at,q.event_id AS qa_event,q.candidate AS qa_candidate,q.occurred_at AS qa_at,
  p.version,p.status,p.decision_id,v.packet,v.digest,v.prepared_at,d.action,d.note,d.actor,d.created_at AS decided_at,
  EXISTS(SELECT 1 FROM work_receipts r WHERE r.item_id=w.id AND r.stage IN ('production_deployed','production_verified')) AS production_recorded
  FROM work_items w JOIN work_receipts q ON q.item_id=w.id AND q.stage='qa_verified'
  LEFT JOIN production_reviews p ON p.item_id=w.id LEFT JOIN production_review_versions v ON v.item_id=p.item_id AND v.version=p.version
  LEFT JOIN production_review_decisions d ON d.id=p.decision_id ORDER BY w.id`).all()).results;
 const reviews=rows.map(r=>{const doc=json(r.document),packet=r.packet?json(r.packet):null;const status=r.production_recorded?'production_recorded':packet&&packet.sourceSnapshotRevision!==r.snapshot_revision?'source_changed':r.status||'needs_packet';return {itemId:r.id,title:packet?.title||doc.title,product:packet?.product||doc.product,version:r.version||0,status,packet,packetDigest:r.digest||null,qaCandidate:r.qa_candidate,qaReceiptEventId:r.qa_event,qaCheckedAt:r.qa_at,sourceSnapshotRevision:r.snapshot_revision,sourceCheckedAt:r.checked_at,decision:r.decision_id?{id:r.decision_id,action:r.action,note:r.note,actor:r.actor,createdAt:r.decided_at}:null,needsOwnerDecision:['pending','changes_requested','needs_packet','source_changed'].includes(status),productionRecorded:!!r.production_recorded};});
 const state=await db.prepare('SELECT decision_version FROM operating_state WHERE id=1').first();
 if(before.decision_version!==state.decision_version){if(attempt<2)return productionReviewState(db,attempt+1);fail('Production decisions changed while loading. Retry.',409);}
 return {productionReviews:reviews,decisionSnapshotVersion:state.decision_version,decisionSnapshotDigest:await contentDigest(stableJson(reviews))};
}
function reportRow(r){return r?{cycleId:r.cycle_id,reportRevision:r.revision,digest:r.digest,markdown:r.markdown,decisionSnapshotVersion:r.decision_version,decisionSnapshot:json(r.decision_snapshot),sourceEvidence:json(r.source_evidence),requiredWorkflowOutcomes:json(r.required_outcomes),hasBlocks:!!r.has_blocks,preparedAt:r.prepared_at,preparedBy:r.prepared_by}:null;}
function cycleRow(r){return r?{cycleId:r.id,version:r.version,state:r.state,assignment:json(r.assignment),requiredStages:json(r.required_stages),trigger:r.trigger,scheduledSlot:r.scheduled_slot,origin:r.origin,checkpoint:json(r.checkpoint),reportRevision:r.report_revision,createdAt:r.created_at,updatedAt:r.updated_at}:null;}
export async function operatingCycleDetail(db,id){const raw=await db.prepare('SELECT * FROM operating_cycles WHERE id=?').bind(id).first();if(!raw)fail('Operating cycle not found.',404);const currentReport=reportRow(await db.prepare('SELECT * FROM operating_reports WHERE cycle_id=? AND revision=?').bind(id,raw.report_revision).first());const state=await productionReviewState(db),stageBindingHistory=(await db.prepare('SELECT rowid AS sequence,* FROM operating_stage_bindings WHERE cycle_id=? ORDER BY rowid').bind(id).all()).results,stageBindings=[...new Map(stageBindingHistory.map(b=>[b.workflow,b])).values()],deliveryObservation=await db.prepare('SELECT * FROM operating_delivery_observations WHERE cycle_id=? AND report_revision=?').bind(id,raw.report_revision).first();return {cycle:{...cycleRow(raw),stageBindings,stageBindingHistory,currentReport,decisionSnapshotVersion:state.decisionSnapshotVersion},currentReport,deliveryObservation,...state};}
async function start(db,input,identity,now,env){
 key(input.cycleId,'cycle ID');object(input.assignment,'assignment',20000);text(input.trigger,'trigger',1000);if(!['manual','scheduled'].includes(input.origin))fail('Origin must be manual or scheduled.');const slot=timestamp(input.scheduledSlot,'scheduled slot');if(Date.parse(slot)>Date.parse(now))fail('A future scheduled slot cannot start.');
 const prior=await db.prepare('SELECT * FROM operating_cycles WHERE id=? OR (origin=? AND scheduled_slot=?)').bind(input.cycleId,input.origin,slot).first();
 if(prior){if(prior.id!==input.cycleId||prior.assignment!==stableJson(input.assignment)||prior.trigger!==input.trigger||prior.origin!==input.origin||prior.scheduled_slot!==slot)fail('The cycle slot already has a different assignment.',409);return operatingCycleDetail(db,prior.id);}
 const policies=workflowPolicyOverrides(env.DASHBOARD_WORKFLOW_POLICIES);
 // Assignment eligibility starts at the slot; grace controls lateness alerts, not whether to do due work.
 const assignmentPolicies=policies.coordination?.dailySlots?{...policies,coordination:{...policies.coordination,graceMinutes:0}}:policies;
 const health=await workflowStatus(db,new Date(slot),assignmentPolicies),coordination=health.workflows.find(w=>w.id==='coordination');
 const workflows=['reconciliation','preparation'];if(coordination&&!['current','waiting','paused','retired'].includes(coordination.status))workflows.push('coordination');
 const requiredStages=workflows.map(workflow=>({workflow,period:input.origin==='manual'?`manual:${input.cycleId}`:workflow==='coordination'?`coordination:${input.cycleId}`:periodFor(workflow,slot,policies[workflow])}));
 await db.prepare("INSERT INTO operating_cycles(id,state,assignment,required_stages,trigger,scheduled_slot,origin,created_by,created_at,updated_at) VALUES(?,'running',?,?,?,?,?,?,?,?)").bind(input.cycleId,stableJson(input.assignment),stableJson(requiredStages),input.trigger,slot,input.origin,actor(identity),now,now).run();return operatingCycleDetail(db,input.cycleId);
}
async function bindStage(db,input,identity,now){
 key(input.cycleId);key(input.runId);version(input.expectedVersion);const current=await operatingCycleDetail(db,input.cycleId),run=await db.prepare('SELECT * FROM workflow_runs WHERE id=?').bind(input.runId).first();
 const required=current.cycle.requiredStages.find(s=>s.workflow===run?.workflow);if(!required||run.actor!==actor(identity)||(run.period!==required.period&&run.period!==`${required.period}:retry:${json(run.baseline)?.retryOf}`)||json(run.baseline)?.operatingCycleId!==input.cycleId)fail('Stage does not belong to this operating assignment.',409);
 const prior=current.cycle.stageBindings.find(b=>b.workflow===run.workflow);if(prior?.run_id===run.id)return {...current,replayed:true};if(prior&&json(run.baseline)?.retryOf!==prior.run_id)fail('This stage already has a different run; exact recovery is required.',409);
 await db.prepare('INSERT INTO operating_stage_bindings(cycle_id,workflow,run_id,expected_cycle_version,expected_period,supersedes_run_id,bound_by,bound_at) VALUES(?,?,?,?,?,?,?,?)').bind(input.cycleId,run.workflow,run.id,input.expectedVersion,required.period,json(run.baseline)?.retryOf||null,actor(identity),now).run();return operatingCycleDetail(db,input.cycleId);
}
async function checkpoint(db,input,now){key(input.cycleId);version(input.expectedVersion);object(input.checkpoint,'checkpoint');const result=await db.prepare("UPDATE operating_cycles SET checkpoint=?,version=version+1,updated_at=? WHERE id=? AND version=? AND state='running'").bind(stableJson(input.checkpoint),now,input.cycleId,input.expectedVersion).run();if(!result.meta.changes)fail('Cycle changed or report is already awaiting delivery.',409);return operatingCycleDetail(db,input.cycleId);}
function validateSources(input,now){
 const evidence=object(input.sourceEvidence,'source evidence',100000);if(Date.parse(timestamp(evidence.checkedAt,'source check time'))>Date.parse(now))fail('Source check time is in the future.');
 if(!Array.isArray(evidence.workflows)||evidence.workflows.length!==requiredOperatingWorkflows.length||new Set(evidence.workflows.map(x=>x.workflow)).size!==requiredOperatingWorkflows.length)fail('All seven operating workflows must be accounted for.');
 for(const w of evidence.workflows){if(!requiredOperatingWorkflows.includes(w.workflow)||!['progressed','blocked','not_due','preserved'].includes(w.outcome))fail('Unknown operating workflow or outcome.');if(!['Core','Local','Core and Local'].includes(w.scope))fail('Identify Core, Local, or both for every workflow.');text(w.whatChanged,'workflow outcome',12000);text(w.nextAction,'next action');if(!Array.isArray(w.evidence)||!w.evidence.length){if(w.outcome!=='blocked')fail('Evidence is required for a non-blocked workflow.');text(w.blocker,'source blocker');}for(const e of w.evidence||[]){text(e.reference,'source reference',2000);text(e.fact,'source fact',12000);if(Date.parse(timestamp(e.observedAt,'evidence observation'))>Date.parse(now))fail('Source evidence observation is in the future.');}if(w.outcome==='blocked')text(w.blocker,'blocker');if(w.outcome==='not_due'&&Date.parse(timestamp(w.nextDue,'next due time'))<=Date.parse(now))fail('A not-due workflow needs a future due time.');}
 if(evidence.workflows.some(w=>w.outcome==='blocked')&&!input.hasBlocks)fail('A blocked workflow must remain visibly blocked.');
 return evidence;
}
function reportReviewReferences(markdown){
 const references=new Set();
 // Match exact identifiers, never another item's prefix or a word in a URL host/path.
 const urls=/https?:\/\//gi;let plain='',cursor=0,match;
 while((match=urls.exec(markdown))){
  plain+=markdown.slice(cursor,match.index)+' ';
  // Balanced parentheses belong to the URL; an unmatched close ends a Markdown/wrapped link.
  let depth=0,end=urls.lastIndex;for(;end<markdown.length;end++){const char=markdown[end];if(/[\s<>]/.test(char))break;if(char==='(')depth++;else if(char===')'){if(!depth)break;depth--;}}
  const address=markdown.slice(match.index,end).replace(/[.,;:!?]+$/,'');
  try{const url=new URL(address);if(['https://dashboard.jobhackai.io','https://dashboard-dev.jobhackai.io','https://dashboard-qa.jobhackai.io'].includes(url.origin)&&url.pathname==='/'&&!url.search&&!url.username&&!url.password&&/^#review-[a-z0-9][a-z0-9_-]{0,127}$/.test(url.hash))references.add(url.hash.slice(8));}catch{}
  cursor=end;urls.lastIndex=end;
 }
 plain+=markdown.slice(cursor);
 for(const token of plain.match(/[A-Za-z0-9_-]+/g)||[]){
  references.add(token);
  // Item IDs start with an alphanumeric; balanced leading underscores are emphasis.
  const emphasis=token.match(/^(_+)([A-Za-z0-9][A-Za-z0-9_-]*)$/);
  if(emphasis&&emphasis[2].endsWith(emphasis[1]))references.add(emphasis[2].slice(0,-emphasis[1].length));
 }
 return references;
}
async function prepareReport(db,input,identity,now){
 key(input.cycleId);version(input.expectedVersion);version(input.decisionSnapshotVersion);if(typeof input.hasBlocks!=='boolean')fail('Explicit blocked state is required.');
 const markdown=normalizeReportText(text(input.markdown,'owner update',100000)),evidence=validateSources(input,now),digest=await contentDigest(markdown);
 const current=await operatingCycleDetail(db,input.cycleId),cycle=current.cycle;
 const outcomes=input.requiredWorkflowOutcomes;if(!Array.isArray(outcomes)||outcomes.length>20||new Set(outcomes.map(x=>x.runId)).size!==outcomes.length)fail('Distinct stage outcome references are required.');
 if(outcomes.length!==cycle.requiredStages.length||cycle.stageBindings.length!==cycle.requiredStages.length)fail('Every assigned operating stage needs its own bound terminal outcome.',409);
 for(const expected of cycle.requiredStages){const binding=cycle.stageBindings.find(b=>b.workflow===expected.workflow);if(!binding||!outcomes.some(o=>o.runId===binding.run_id))fail('Required operating stage is missing or belongs to another assignment.',409);}
 for(const o of outcomes){key(o.runId,'workflow run');if(!['advanced','checked','blocked','failed'].includes(o.outcome))fail('Invalid stage outcome.');const r=await db.prepare('SELECT * FROM workflow_runs WHERE id=?').bind(o.runId).first();if(!r||r.status!==o.outcome||!r.finished_at||r.started_at<cycle.createdAt)fail('Stage outcome is missing, stale, or does not match the durable run.',409);if(['blocked','failed'].includes(r.status)&&!input.hasBlocks)fail('Failed or blocked stages require a blocked owner update.');}
 if(input.decisionSnapshotVersion!==current.decisionSnapshotVersion)fail('Production decisions changed. Refresh the report.',409);
 const mentionedReviews=reportReviewReferences(markdown);
 for(const review of current.productionReviews.filter(x=>x.needsOwnerDecision)){if(!mentionedReviews.has(review.itemId))fail(`The update omits production review ${review.itemId}.`);}
 const saved=current.currentReport;
 if(saved&&saved.digest===digest&&saved.decisionSnapshotVersion===input.decisionSnapshotVersion&&stableJson(saved.sourceEvidence)===stableJson(evidence)&&stableJson(saved.requiredWorkflowOutcomes)===stableJson(outcomes)&&saved.hasBlocks===input.hasBlocks)return {...current,replayed:true};
 if(cycle.version!==input.expectedVersion||terminal.includes(cycle.state))fail('Operating cycle changed. Reload before preparing the update.',409);
 await db.prepare(`INSERT INTO operating_reports(cycle_id,revision,expected_cycle_version,markdown,digest,decision_version,decision_snapshot,source_evidence,required_outcomes,has_blocks,prepared_by,prepared_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(input.cycleId,cycle.reportRevision+1,input.expectedVersion,markdown,digest,input.decisionSnapshotVersion,stableJson(current.productionReviews),stableJson(evidence),stableJson(outcomes),input.hasBlocks?1:0,actor(identity),now).run();
 return operatingCycleDetail(db,input.cycleId);
}
async function confirmDelivery(db,input,identity,now,env){
 key(input.cycleId);version(input.reportRevision);text(input.digest,'report digest',64);key(input.messageId,'native message ID');text(input.destinationThreadId,'destination thread',200);
 if(!destinations(env).includes(input.destinationThreadId))fail('The observed message is not in an allowed Captain destination.',403);
 if(!['persisted_transcript','app_read_thread'].includes(input.observationSource))fail('Native destination observation is required.');
 const observedAt=timestamp(input.observedAt,'observation time'),observedText=normalizeReportText(text(input.observedText,'observed assistant text',100000));
 if(Date.parse(observedAt)>Date.parse(now)+300000)fail('Observation time is in the future.');
 const current=await operatingCycleDetail(db,input.cycleId),report=current.currentReport;
 if(!report||report.reportRevision!==input.reportRevision||report.digest!==input.digest||await contentDigest(observedText)!==report.digest||observedText!==report.markdown)fail('Observed assistant output does not match the current report.',409);
 if(observedAt<report.preparedAt)fail('Observation predates the prepared report.',409);
 const prior=await db.prepare('SELECT * FROM operating_delivery_observations WHERE cycle_id=? AND report_revision=?').bind(input.cycleId,input.reportRevision).first();
 if(prior){if(prior.destination_thread_id!==input.destinationThreadId||prior.message_id!==input.messageId||prior.observed_text!==observedText)fail('This report already has a different observation.',409);return {...current,replayed:true,deliveryObservation:prior};}
 if(report.decisionSnapshotVersion!==current.decisionSnapshotVersion)fail('Production decisions changed before delivery. Refresh the report.',409);
 await db.prepare(`INSERT INTO operating_delivery_observations(cycle_id,report_revision,digest,decision_version,destination_thread_id,message_id,observed_text,observed_at,observation_source,observation_metadata,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(input.cycleId,input.reportRevision,input.digest,current.decisionSnapshotVersion,input.destinationThreadId,input.messageId,observedText,observedAt,input.observationSource,stableJson({turnId:input.turnId||null,finalizedAt:input.finalizedAt||null,sourceCursor:input.sourceCursor||input.cursor||null,observationEvidence:input.observationEvidence||null}),actor(identity),now).run();
 return operatingCycleDetail(db,input.cycleId);
}
function validatePacket(packet){
 object(packet,'production packet',45000);for(const f of ['title','before','after','recommendation','requestTimeBasis'])text(packet[f],f,12000);if(!['local','core'].includes(packet.product))fail('Invalid product.');
 for(const f of ['qaCandidate','productionReviewHead'])if(!/^[a-f0-9]{40}$/.test(packet[f]||''))fail(`Exact ${f} is required.`);
 key(packet.qaReceiptEventId,'QA receipt');text(packet.sourceSnapshotRevision,'source snapshot',300);timestamp(packet.sourceCheckedAt,'source check time');if(packet.requestedAt!==null)timestamp(packet.requestedAt,'request time');refs(packet.evidence,'packet evidence');object(packet.lineage,'QA to production lineage');text(packet.lineage.summary,'lineage summary',12000);refs(packet.lineage.evidence,'lineage evidence');
 return packet;
}
async function prepareReview(db,input,identity,now){key(input.itemId);version(input.expectedVersion);const packet=validatePacket(input.packet),serialized=stableJson(packet),digest=await contentDigest(serialized);
 const current=await db.prepare('SELECT r.*,v.digest FROM production_reviews r JOIN production_review_versions v ON v.item_id=r.item_id AND v.version=r.version WHERE r.item_id=?').bind(input.itemId).first();
 if(current?.digest===digest)return {...await productionReviewState(db),replayed:true};
 if((current?.version||0)!==input.expectedVersion)fail('Production review changed.',409);
 const source=await db.prepare('SELECT * FROM work_items WHERE id=?').bind(input.itemId).first();if(!source||source.snapshot_revision!==packet.sourceSnapshotRevision||timestamp(source.checked_at,'stored source check')!==timestamp(packet.sourceCheckedAt,'source check'))fail('The production packet must bind the exact saved source snapshot and check time.',409);
 const snapshot=await db.prepare('SELECT payload FROM work_snapshots WHERE item_id=? AND revision=?').bind(input.itemId,packet.sourceSnapshotRevision).first();if(!snapshot||!snapshot.payload.includes(packet.productionReviewHead))fail('The production review head is absent from the bound source snapshot.',409);
 await db.prepare('INSERT INTO production_review_versions(item_id,version,packet,digest,prepared_by,prepared_at) VALUES(?,?,?,?,?,?)').bind(input.itemId,input.expectedVersion+1,serialized,digest,actor(identity),now).run();return productionReviewState(db);
}
async function decideReview(db,input,identity,now){if(identity.role!=='owner')fail('Only the authenticated owner may decide production reviews.',403);key(input.itemId);version(input.expectedVersion);if(!['approve','changes','decline'].includes(input.action))fail('Invalid production decision.');const note=input.note||'';if(typeof note!=='string'||note.length>12000||input.action==='changes'&&!note.trim())fail('Explain requested changes.');
 const id=`production:${input.itemId}:${input.expectedVersion}`;const prior=await db.prepare('SELECT * FROM production_review_decisions WHERE id=?').bind(id).first();if(prior){if(prior.action!==input.action||prior.note!==note||prior.actor!==actor(identity))fail('This version already has a different decision.',409);return {...await productionReviewState(db),replayed:true};}
 await db.prepare('INSERT INTO production_review_decisions(id,item_id,version,action,note,actor,created_at) VALUES(?,?,?,?,?,?,?)').bind(id,input.itemId,input.expectedVersion,input.action,note,actor(identity),now).run();return productionReviewState(db);
}
export async function operatingApi(request,env,identity,now=new Date()){
 try{const path=new URL(request.url).pathname,db=env.DASHBOARD_DB,stamp=now.toISOString();
 if(request.method==='GET'){capability(identity,'read');if(path==='/api/production-reviews')return Response.json(await productionReviewState(db),{headers:{'Cache-Control':'no-store'}});if(path==='/api/operating-cycles'){const rows=(await db.prepare("SELECT * FROM operating_cycles WHERE state IN ('running','awaiting_delivery') OR id IN (SELECT id FROM operating_cycles WHERE state IN ('completed','finished_with_blocks') ORDER BY created_at DESC LIMIT 100) ORDER BY created_at DESC").all()).results.map(cycleRow);return Response.json({active:rows.filter(r=>!terminal.includes(r.state)),recent:rows.filter(r=>terminal.includes(r.state)),...await productionReviewState(db),destinationThreadIds:destinations(env)},{headers:{'Cache-Control':'no-store'}});}if(path.startsWith('/api/operating-cycles/'))return Response.json(await operatingCycleDetail(db,key(path.slice('/api/operating-cycles/'.length))),{headers:{'Cache-Control':'no-store'}});fail('Not found.',404);}
 if(request.method!=='POST')fail('Method not allowed.',405);const input=await body(request);let result;
 if(path==='/api/production-reviews/decide')result=await decideReview(db,input,identity,stamp);
 else if(path==='/api/production-reviews/prepare'){capability(identity,'prepare');result=await prepareReview(db,input,identity,stamp);}
 else if(path==='/api/operating-cycles/confirm-delivery'){capability(identity,'reconcile');result=await confirmDelivery(db,input,identity,stamp,env);}
 else {capability(identity,'prepare');if(path==='/api/operating-cycles/start')result=await start(db,input,identity,stamp,env);else if(path==='/api/operating-cycles/bind-stage')result=await bindStage(db,input,identity,stamp);else if(path==='/api/operating-cycles/checkpoint')result=await checkpoint(db,input,stamp);else if(path==='/api/operating-cycles/report')result=await prepareReport(db,input,identity,stamp);else fail('Not found.',404);}
 return Response.json(result,{headers:{'Cache-Control':'no-store'}});
 }catch(error){const conflict=/Production review changed|QA evidence changed|Source snapshot changed|Production already recorded|Operating cycle changed|Production decisions changed|Report changed before observation|Stage does not belong|Stage retry requires|Required operating stages|UNIQUE constraint/.test(error.message);return Response.json({error:error.status||conflict?error.message:'Operating handoff failed; no completion claimed.'},{status:error.status||(conflict?409:500),headers:{'Cache-Control':'no-store'}});}
}
