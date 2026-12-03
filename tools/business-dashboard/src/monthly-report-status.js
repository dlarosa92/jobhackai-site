import {monthlyReportPeriod} from './operating-policy.js';
// Calendar eligibility is not permission to resend a previously accepted report.
export async function monthlyReportStatus(db,now=new Date()){
 const period=monthlyReportPeriod(now),rows=(await db.prepare(`SELECT w.id,w.source_id,w.document,s.payload,r.event_id,r.candidate,r.evidence_url FROM work_items w LEFT JOIN work_snapshots s ON s.item_id=w.id AND s.revision=w.snapshot_revision LEFT JOIN work_receipts r ON r.item_id=w.id AND r.stage='sent' WHERE w.source='operations' AND w.source_id LIKE ? ORDER BY w.id`).bind(`${period.identity}:r%`).all()).results;
 const revisions=rows.map(row=>{let facts=null,snapshot=null;try{const doc=JSON.parse(row.document);if(doc.reason?.startsWith('Monthly delivery facts: '))facts=JSON.parse(doc.reason.slice('Monthly delivery facts: '.length));snapshot=row.payload?JSON.parse(row.payload):null;}catch{}
  const bound=!!(facts&&facts.identity===period.identity&&facts.period===period.period&&facts.workItemId===row.id&&Number.isInteger(facts.revision)&&facts.revision>0&&row.source_id===`${period.identity}:r${facts.revision}`&&/^[a-f0-9]{64}$/.test(facts.payloadSha256||'')&&/^[a-f0-9]{64}$/.test(facts.attachmentSha256||''));
  const sent=bound&&!!row.event_id&&row.candidate===facts.payloadSha256&&row.evidence_url===`https://resend.com/emails/${facts.providerId}`;
  const complete=sent&&facts.status==='delivered'&&facts.monthlyPeriodCompleted===true&&facts.providerDelivery==='delivered'&&facts.mailboxPlacement==='INBOX'&&typeof facts.mailboxMessageId==='string'&&!!facts.mailboxMessageId&&Number.isFinite(Date.parse(facts.deliveryVerifiedAt))&&facts.attachmentExactByteMatch===true&&facts.attachmentVerifiedSha256===facts.attachmentSha256&&snapshot?.complete===true&&!snapshot.conflict&&snapshot.sourceRevision===facts.payloadSha256;
  return {itemId:row.id,revision:bound?facts.revision:null,status:complete?'delivered':sent||row.event_id||facts?.providerId||facts?.attemptedAt?'verification_required':'preparation_required',receiptEventId:row.event_id||null,providerId:bound?facts.providerId||null:null,completed:!!complete};
 });
 const completed=revisions.filter(r=>r.completed),unresolved=revisions.filter(r=>!r.completed);
 return {...period,calendarDue:period.due,due:period.due&&!completed.length,receiptCheckRequired:!!unresolved.length||!completed.length,deliveryStatus:completed.length?'delivered':revisions.some(r=>r.status==='verification_required')?'verification_required':'not_verified',completedRevisions:completed,pendingRevisions:unresolved,resendAllowed:false};
}
