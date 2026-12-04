// Receipts record verified results. They never execute a send or deployment.
const stages = ['dev_deployed','dev_verified','qa_deployed','qa_verified','production_deployed','production_verified'];
const terminal = ['production_verified','published','sent'];
const reject = (message,status=400) => { throw Object.assign(new Error(message),{status}); };
export async function saveReceipt(db,input,now,run=null) {
  const {eventId,id,candidate,stage,evidenceUrl,summary,occurredAt,expectedVersion}=input;
  if(!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(eventId||'') || typeof candidate!=='string' || !candidate.trim() || candidate.length>300 || ![...stages,'published','sent'].includes(stage))reject('Invalid receipt identity or stage.');
  if(typeof summary!=='string'||!summary.trim()||summary.length>4000)reject('A verified result summary is required.');
  try { if(new URL(evidenceUrl).protocol!=='https:')throw Error(); } catch { reject('An HTTPS execution evidence URL is required.'); }
  if(!Number.isFinite(Date.parse(occurredAt))||Date.parse(occurredAt)>Date.parse(now)+300000)reject('Invalid execution time.');
  const event={event_id:eventId,item_id:id,candidate,stage,evidence_url:evidenceUrl,summary,occurred_at:new Date(occurredAt).toISOString()};
  const prior=await db.prepare('SELECT * FROM work_receipts WHERE event_id=?').bind(eventId).first();
  if(prior){if(Object.entries(event).every(([k,v])=>prior[k]===v))return {saved:true,replayed:true,receipt:prior};reject('Receipt ID already used.',409);}
  const row=await db.prepare('SELECT * FROM work_items WHERE id=?').bind(id).first();
  if(!row||!Number.isSafeInteger(expectedVersion)||row.version!==expectedVersion)reject('Item changed. Reload before recording the result.',409);
  if(['sent','published','closed'].includes(row.native_state)&&!terminal.includes(stage))reject('Completed execution cannot be reopened as development work.',409);
  if(['gmail','outreach','directory'].includes(row.source))reject('Use the existing native execution feed for this source.');
  if(stages.includes(stage)!==(row.source==='github'))reject('Deployment receipts require a GitHub work item; publication and send receipts require a non-GitHub source.');
  const receipts=(await db.prepare('SELECT * FROM work_receipts WHERE item_id=?').bind(id).all()).results;
  if(receipts.some(r=>r.candidate!==candidate||terminal.includes(r.stage)||r.stage===stage))reject('This work item already tracks another candidate or completed stage. Use a new item for new work.',409);
  const predecessor=stages[stages.indexOf(stage)-1];
  if(predecessor&&!receipts.some(r=>r.stage===predecessor&&r.occurred_at<=event.occurred_at))reject('Verify this candidate in development, then QA, then production. Stages cannot be skipped.',409);
  const result=await db.batch([
    db.prepare(`UPDATE work_items SET version=version+1,updated_at=?,mutation_id=?,native_state=? WHERE id=? AND version=?
      AND (? IS NULL OR EXISTS(SELECT 1 FROM workflow_runs WHERE id=? AND status='running' AND lease_until>?))`)
      .bind(now,eventId,terminal.includes(stage)?(stage==='production_verified'?'closed':stage):row.native_state,id,expectedVersion,run?.id||null,run?.id||null,now),
    db.prepare(`INSERT INTO work_receipts(event_id,item_id,candidate,stage,evidence_url,summary,occurred_at,recorded_at)
      SELECT ?,id,?,?,?,?,?,? FROM work_items WHERE id=? AND version=? AND mutation_id=?`).bind(eventId,candidate,stage,evidenceUrl,summary,event.occurred_at,now,id,expectedVersion+1,eventId),
    db.prepare(`UPDATE work_handoffs SET status='superseded',version=version+1,lease_until=NULL,next_check_at=NULL,result=?,updated_at=?
      WHERE item_id=? AND status IN ('pending','claimed','blocked')
      AND EXISTS(SELECT 1 FROM work_items WHERE id=? AND version=? AND mutation_id=?)`)
      .bind(`Superseded by verified execution receipt ${eventId}: ${summary}`,now,id,id,expectedVersion+1,eventId),
    // Commit attribution with the result. A lost response can be replayed without
    // leaving a committed receipt unowned or letting another run borrow it.
    ...(run?[db.prepare(`INSERT INTO workflow_run_writes(run_id,kind,reference,version,result,recorded_at)
      SELECT ?,'item',id,version,?,? FROM work_items WHERE id=? AND version=? AND mutation_id=?`)
      .bind(run.id,JSON.stringify({advanced:true,checked:true,progressBasis:'deliverable-v1'}),now,id,expectedVersion+1,eventId)]:[]),
  ]);
  if(!(result[0].meta.changes>0))reject('Item changed.',409);
  return {saved:true,receipt:event};
}
export function applyReceipts(item,receipts) {
  item.receipts=receipts;
  if(!receipts.length)return item;
  const latest=receipts.at(-1);
  const held=item.preparation==='blocked'&&!!item.blocker?.trim(),heldNextAction=item.nextAction;
  item.priorDecision=item.decision;
  item.decision=null;
  item.handoff=null;
  item.candidate=latest.candidate;
  item.detail=latest.summary;
  item.reviewUrl=latest.evidence_url;
  item.checkedAt=latest.occurred_at;
  item.nextAction=({dev_deployed:'Development deployment verified. Complete acceptance testing before QA promotion.',qa_deployed:'QA deployment verified. Complete QA acceptance before production promotion.',production_deployed:'Production deployment verified. Complete production checks before closing this release.',dev_verified:'Development checks passed. Complete QA acceptance for this same candidate.',qa_verified:'QA checks passed. A separate exact production review and owner decision are still required before release.',production_verified:'Production checks passed. No release action remains.',published:'Publication verified. No publishing action remains.',sent:'Send verified. Inbox delivery and replies are separate checks. No repeat send is needed.'})[latest.stage];
  item.canApprove=false;
  if(terminal.includes(latest.stage)){
    item.state=item.nativeState=latest.stage==='production_verified'?'closed':latest.stage;
    item.preparation='complete';item.blocker='';item.staleSource=false;item.handoff=null;
  }else {item.state='hold';item.nativeState='draft';item.preparation=held?'blocked':'in_progress';if(held)item.nextAction=heldNextAction;}
  return item;
}
