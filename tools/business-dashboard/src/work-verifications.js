// A typed, append-only observation of a prior send. Never executes or reopens mail.
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const key=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value);
export async function saveVerification(db,input,now,run) {
  if(!run||run.workflow!=='preparation'||run.status!=='running'||run.lease_until<=now)
    fail('An active owned preparation run is required.',409);
  const {eventId,id,receiptEventId,candidate,kind,nativeId,evidenceUrl,summary,observedAt,expectedVersion}=input;
  if(!key(eventId)||!key(id)||!key(receiptEventId)||kind!=='inbox_delivery'||
    typeof candidate!=='string'||!candidate.trim()||candidate.length>300||
    typeof nativeId!=='string'||!/^[a-f0-9]{16,32}$/.test(nativeId))fail('Invalid verification identity.');
  if(typeof summary!=='string'||!summary.trim()||summary.length>4000)fail('Verification summary is required.');
  // The mailbox record must be identifiable. A provider acceptance URL is not inbox proof.
  let url;try{url=new URL(evidenceUrl);}catch{fail('Native Gmail message evidence is required.');}
  if(url.protocol!=='https:'||url.hostname!=='mail.google.com'||url.username||url.password||
    !new RegExp('^#(?:all|inbox)/'+nativeId+'$').test(url.hash))fail('Native Gmail message evidence is required.');
  if(typeof observedAt!=='string'||!Number.isFinite(Date.parse(observedAt)))fail('Invalid observation time.');
  const event={event_id:eventId,item_id:id,receipt_event_id:receiptEventId,candidate,kind,native_id:nativeId,
    evidence_url:evidenceUrl,summary,observed_at:new Date(observedAt).toISOString()};
  const prior=await db.prepare('SELECT * FROM work_verifications WHERE event_id=?').bind(eventId).first();
  if(prior){
    if(Object.entries(event).every(([k,v])=>prior[k]===v))return {saved:true,replayed:true,verification:prior};
    fail('Verification ID already used with different evidence.',409);
  }
  if(event.observed_at<run.started_at||Date.parse(event.observed_at)>Date.parse(now)+300000||
    Date.parse(now)-Date.parse(event.observed_at)>3600000)fail('Fresh evidence from this run is required.',409);
  const row=await db.prepare('SELECT * FROM work_items WHERE id=?').bind(id).first();
  if(!row||!Number.isSafeInteger(expectedVersion)||row.version!==expectedVersion)fail('Item changed. Reload before verifying.',409);
  if(row.source!=='operations'||row.native_state!=='sent')fail('Inbox verification requires an already-sent operations item.',409);
  const receipt=await db.prepare('SELECT * FROM work_receipts WHERE event_id=?').bind(receiptEventId).first();
  if(!receipt||receipt.item_id!==id||receipt.stage!=='sent'||receipt.candidate!==candidate||receipt.occurred_at>event.observed_at)
    fail('Verification must identify the existing sent candidate.',409);
  if(await db.prepare('SELECT event_id FROM work_verifications WHERE receipt_event_id=? AND kind=?').bind(receiptEventId,kind).first())
    fail('This send already has inbox verification. Repeated checks are not new progress.',409);
  if(await db.prepare('SELECT event_id FROM work_verifications WHERE native_id=? AND kind=?').bind(nativeId,kind).first())
    fail('This native message already verifies another send.',409);
  const result=await db.batch([
    db.prepare(`UPDATE work_items SET version=version+1,updated_at=?,mutation_id=? WHERE id=? AND version=? AND native_state='sent'
      AND EXISTS(SELECT 1 FROM workflow_runs WHERE id=? AND actor=? AND workflow='preparation' AND status='running' AND lease_until>?)`)
      .bind(now,eventId,id,expectedVersion,run.id,run.actor,now),
    db.prepare(`INSERT INTO work_verifications(event_id,item_id,receipt_event_id,candidate,kind,native_id,evidence_url,summary,observed_at,recorded_at,run_id)
      SELECT ?,id,?,?,?,?,?,?,?,?,? FROM work_items WHERE id=? AND version=? AND mutation_id=?`)
      .bind(eventId,receiptEventId,candidate,kind,nativeId,evidenceUrl,summary,event.observed_at,now,run.id,id,expectedVersion+1,eventId),
    db.prepare(`INSERT INTO workflow_run_writes(run_id,kind,reference,version,result,recorded_at)
      SELECT ?,'item',id,version,?,? FROM work_items WHERE id=? AND version=? AND mutation_id=?`)
      .bind(run.id,JSON.stringify({advanced:true,checked:true,progressBasis:'verification-v1',verification:eventId}),now,id,expectedVersion+1,eventId),
  ]);
  if(!(result[0].meta.changes>0))fail('Item or run changed before verification was saved.',409);
  return {saved:true,verification:{...event,recorded_at:now,run_id:run.id}};
}
export function applyVerifications(item,rows) {
  item.verifications=rows;
  const sent=item.receipts?.find(r=>r.stage==='sent');
  const verified=sent&&rows.find(v=>v.receipt_event_id===sent.event_id&&v.candidate===sent.candidate&&v.kind==='inbox_delivery');
  if(verified){
    item.deliveryVerification=verified;
    item.nextAction='Inbox delivery verified. Attachment contents, phone display and replies are separate checks. Do not send again.';
  }
  return item;
}
