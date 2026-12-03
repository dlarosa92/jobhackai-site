#!/usr/bin/env python3
"""Bounded Captain controller. D1 is authoritative; local files hold evidence only.

This executable does not send mail, publish, deploy, or make owner decisions.
The existing heartbeat supplies the current trigger and does the authorized
source/work actions. A fresh internal reviewer checks that exact assignment
and the resulting evidence before a report can be prepared for Captain.
"""
import argparse
import asyncio
from datetime import datetime, timezone, timedelta
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.parse import quote
from zoneinfo import ZoneInfo

import bounded_engine

CLIENT = Path('/Users/sebastian/.local/share/jobhackai/dashboard-tools/scripts/dashboard-client.mjs')
NODE = '/opt/homebrew/bin/node'
CAPTAIN = '01a1adcb-8c9a-7870-8cea-d225f8e37d8b'
ROLLOUT = Path('/Users/sebastian/.codex/sessions/2026/11/05/rollout-2026-11-05T17-19-20-01a1adcb-8c9a-7870-8cea-d225f8e37d8b.jsonl')
WORKFLOWS = ('local_research', 'core_prospects', 'marketing', 'product', 'retrospective', 'lessons', 'monthly_report')
LABELS = {'local_research':'Local research','core_prospects':'Core sales','marketing':'Marketing','product':'Product, Core and Local','retrospective':'Retrospective','lessons':'What we learned','monthly_report':'Monthly report'}
SCHEMA = {'type':'object','properties':{
    'cycle_id':{'type':'string'},'cycle_version':{'type':'integer'},
    'assignment_digest':{'type':'string'},'approved_for_report':{'type':'boolean'},
    'gaps':{'type':'array','items':{'type':'string'}},
    'checkpoint_receipt':{'type':'string'},'source_receipt':{'type':'string'},
},'required':['cycle_id','cycle_version','assignment_digest','approved_for_report','gaps','checkpoint_receipt','source_receipt'],'additionalProperties':False}


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',',':')).encode()).hexdigest()


def save(path, value):
    Path(path).write_text(json.dumps(value, indent=2)+'\n')


def api(method, path, body=None):
    """Use the installed authenticated, allowlisted client, never print secrets."""
    with tempfile.TemporaryDirectory(prefix='captain-api-') as tmp:
        args = [NODE, str(CLIENT), method, path]
        if body is not None:
            file = Path(tmp)/'payload.json'; save(file,body); args.append(str(file))
        result = subprocess.run(args, capture_output=True, text=True, timeout=40)
        if result.returncode:
            raise RuntimeError('Canonical API rejected operation: '+(result.stdout or result.stderr)[:3000])
        value = json.loads(result.stdout)
        if not isinstance(value,dict):
            raise ValueError('Canonical API did not return an object')
        return value


def current(cycle_id):
    reply = api('GET','/api/operating-cycles/'+quote(cycle_id,safe=''))
    cycle = reply.get('cycle',reply)
    if cycle.get('cycleId') != cycle_id:
        raise ValueError('Canonical assignment identity mismatch')
    return cycle, reply


def iso(value):
    stamp = datetime.fromisoformat(value.replace('Z','+00:00'))
    if stamp.tzinfo is None:
        raise ValueError('Evidence dates must include timezone')
    return stamp


def inspect_trigger():
    """Read only current task metadata, never historical reasoning or tool text."""
    size=ROLLOUT.stat().st_size
    events=[]
    with ROLLOUT.open('rb') as stream:
        stream.seek(max(0,size-16*1024*1024))
        if stream.tell():stream.readline()
        for line in stream:
            try:event=json.loads(line)
            except ValueError:continue
            payload=event.get('payload',{})
            if event.get('type')=='event_msg' and payload.get('type')=='task_started':
                events=[{'turnId':payload.get('turn_id'),'trigger':event['timestamp'],
                         'turnTrigger':payload.get('turn_attribution',{}).get('turn_trigger')}]
            if event.get('type')=='turn_context' and events and payload.get('turn_id')==events[0]['turnId']:
                events[0].update(model=payload.get('model'),effort=payload.get('effort'))
            if event.get('type')=='event_msg' and payload.get('type') in ('task_complete','turn_aborted','task_aborted') and events and payload.get('turn_id')==events[0]['turnId']:
                events[0]['terminal']=payload['type']
    if not events or not events[0].get('turnId'):
        raise ValueError('Current Captain trigger metadata is unavailable; do not guess an assignment')
    if events[0].get('terminal'):
        raise ValueError('The last Captain turn has ended; wait for an actual authorized invocation')
    return events[0]


def pending(row):
    return row.get('needsOwnerDecision',row.get('status') in ('pending','changes_requested','needs_packet','source_changed'))


def slot_from_trigger(trigger):
    stamp=iso(trigger['trigger'])
    if trigger['turnTrigger']!='automation_heartbeat_scheduled':
        return stamp
    eastern=stamp.astimezone(ZoneInfo('America/New_York'))
    if eastern.hour%2 and eastern.minute>=50:
        return (eastern.replace(minute=0,second=0,microsecond=0)+timedelta(hours=1)).astimezone(timezone.utc)
    return eastern.replace(hour=eastern.hour-eastern.hour%2,minute=0,second=0,microsecond=0).astimezone(timezone.utc)


def bootstrap():
    trigger=inspect_trigger()
    if trigger.get('model')!='gpt-6-astra' or trigger.get('effort')!='high':
        raise ValueError('Current Captain runtime must be verified Astra/high')
    recorded=api('GET','/api/operating-cycles')
    origin='scheduled' if trigger['turnTrigger']=='automation_heartbeat_scheduled' else 'manual'
    instant=datetime.now(timezone.utc)
    slot=slot_from_trigger(trigger)
    if origin=='scheduled':
        if slot>instant:
            return {'state':'waiting_for_due_slot','nextSlot':slot.isoformat(),
                    'unfinishedCycles':recorded.get('active',[]),'trigger':trigger}
        cycle_id='captain-scheduled-'+slot.strftime('%Y%m%dT%H%M%SZ')
    else:
        cycle_id='captain-manual-'+trigger['turnId']
    existing=next((x for x in recorded.get('active',[])+recorded.get('recent',[]) if x.get('cycleId')==cycle_id),None)
    if existing:
        return {'state':'already_complete_do_not_repeat' if existing['state'] in ('completed','finished_with_blocks') else 'resume_current_assignment',
                'current':current(cycle_id)[1],'unfinishedCycles':[x for x in recorded.get('active',[]) if x['cycleId']!=cycle_id],'trigger':trigger,'reused':True}
    assignment={'objective':'Advance the due Core and Local work and deliver its evidenced owner update.',
                'destinationThreadId':CAPTAIN,'triggerTurnId':trigger['turnId'],'model':trigger['model'],'effort':trigger['effort']}
    created=api('POST','/api/operating-cycles/start',{'cycleId':cycle_id,'assignment':assignment,'trigger':trigger['trigger'],
                'scheduledSlot':slot.isoformat(),'origin':origin})
    return {'state':'current_assignment_saved','current':created,'unfinishedCycles':recorded.get('active',[]),'trigger':trigger,'reused':False}


def validate_evidence(evidence, at=None):
    at = at or datetime.now(timezone.utc)
    if not isinstance(evidence,dict) or not evidence.get('summary'):
        raise ValueError('A plain-English summary is required')
    rows = evidence.get('workflows',[])
    if len(rows)!=len(WORKFLOWS) or {r.get('workflow') for r in rows} != set(WORKFLOWS):
        raise ValueError('Each of the seven promised business workflows must have exactly one evidenced outcome')
    for row in rows:
        if row.get('scope') not in ('Core','Local','Core and Local'):
            raise ValueError('Each outcome must identify Core, Local, or both')
        if row.get('outcome') not in ('progressed','blocked','not_due','preserved'):
            raise ValueError('No activity is not a supported work outcome')
        for field in ('whatChanged','nextAction'):
            if not isinstance(row.get(field),str) or not row[field].strip():
                raise ValueError('Missing '+field+' for '+row['workflow'])
        refs = row.get('evidence')
        if not isinstance(refs,list) or (not refs and row['outcome']!='blocked'):
            raise ValueError('Each outcome needs actual source evidence')
        for ref in refs:
            if not ref.get('reference') or not ref.get('fact') or iso(ref['observedAt']) > at:
                raise ValueError('Missing, undated, or future source evidence')
        if row['outcome']=='blocked' and (not isinstance(row.get('blocker'),str) or not row['blocker'].strip()):
            raise ValueError('A block needs its observed reason')
        if row['outcome']=='not_due' and (not row.get('nextDue') or iso(row['nextDue'])<=at):
            raise ValueError('Not due requires the actual future due time')
    if not evidence.get('requiredWorkflowOutcomes'):
        raise ValueError('Native source/work stage receipts are required')
    for stage in evidence['requiredWorkflowOutcomes']:
        if not stage.get('runId') or not stage.get('outcome'):
            raise ValueError('Missing native stage identity or outcome')
    return evidence


def review_queue(reply):
    rows = reply.get('productionReviews')
    if rows is None:
        queue = api('GET','/api/production-reviews')
        rows = queue.get('productionReviews',queue.get('reviews',[]))
    if not isinstance(rows,list):
        raise ValueError('Pending decision queue is unavailable')
    return rows


def render(evidence, reviews):
    lines = [evidence['summary'].strip(),'']
    for name in WORKFLOWS:
        row = next(r for r in evidence['workflows'] if r['workflow']==name)
        text = row['whatChanged'].strip()
        if row['outcome']=='blocked':
            text += ' Blocked: '+row['blocker'].strip()
        lines += ['**'+LABELS[name]+':** '+text+' Next: '+row['nextAction'].strip(),'']
    lines += ['**Open decisions and follow-up:**','']
    waiting = [r for r in reviews if pending(r)]
    if not waiting:
        lines += ['None in the current production-review queue.','']
    for row in waiting:
        packet = row.get('packet') or {}
        title = packet.get('title') or row.get('title') or row.get('itemId')
        if not packet:
            lines += ['- '+str(title)+': the review packet is incomplete. This remains visible and is not an approval request ready to act on. [Full decision record](https://dashboard.jobhackai.io/#review-'+row['itemId']+').','']
            continue
        if row.get('status')=='changes_requested':
            note=(row.get('decision') or {}).get('note') or 'See your saved decision in the full record.'
            lines += ['- **'+packet['title']+':** You requested changes: '+note+' The team must update this packet before another approval request. [Full decision record](https://dashboard.jobhackai.io/#review-'+row['itemId']+').','']
            continue
        lines += ['- **'+packet['title']+' ('+packet['product']+'):** '+packet['before']+' → '+packet['after']+' Recommendation: '+packet['recommendation']+' QA acceptance is separate from your permission to release.']
        if row.get('status')=='source_changed':
            lines += ['  The underlying source changed. This packet must be refreshed before asking you to approve it.']
        checked=iso(packet['sourceCheckedAt']).astimezone(ZoneInfo('America/New_York'))
        lines += ['  Evidence last checked '+checked.strftime('%B %-d, %Y at %-I:%M %p')+' Eastern. The exact tested and proposed versions are preserved in the full decision record.']
        links = [str(e['reference']) for e in packet.get('evidence',[]) if str(e.get('reference','')).startswith('https://')]
        if links:
            lines += ['  Evidence: '+', '.join('[source '+str(i+1)+']('+url+')' for i,url in enumerate(dict.fromkeys(links)))+'.']
        lines += ['  [Full decision record](https://dashboard.jobhackai.io/#review-'+row['itemId']+').']
        lines += ['']
    return '\n'.join(lines).strip()


def validate_worker(envelope, cycle, source_hash):
    if envelope.get('error') or envelope.get('turn_status')!='completed' or envelope.get('ephemeral') is not True:
        raise ValueError('Fresh working session did not complete cleanly')
    result = envelope.get('result')
    if not isinstance(result,dict):
        raise ValueError('Fresh worker returned no structured result')
    for key, expected in [('cycle_id',cycle['cycleId']),('cycle_version',cycle['version']),('assignment_digest',digest(cycle['assignment']))]:
        if result.get(key)!=expected:
            raise ValueError('Worker resumed the wrong assignment or version: '+key)
    trace=envelope['trace']; reads=[x for x in trace if x['kind'] in ('checkpoint_read','sources_read')]
    if not reads or reads[0]['kind']!='checkpoint_read' or reads[-1]['kind']!='checkpoint_read':
        raise ValueError('Current assignment was not read first and last')
    for index,event in enumerate(trace):
        if event['kind']=='compaction_completed':
            later=[x['kind'] for x in trace[index+1:] if x['kind'] in ('checkpoint_read','sources_read')]
            if not later or later[0]!='checkpoint_read':
                raise ValueError('Assignment was not reread after compaction')
    if result.get('checkpoint_receipt')!=reads[-1]['receipt']:
        raise ValueError('Worker did not bind its final current-assignment read')
    if result.get('source_receipt') not in [x['receipt'] for x in reads if x['kind']=='sources_read']:
        raise ValueError('Worker did not bind actual source evidence')
    if not result.get('approved_for_report') or result.get('gaps'):
        raise ValueError('Independent review rejected report: '+json.dumps(result.get('gaps')))
    return {'threadId':envelope['thread_id'],'model':envelope['model'],'traceDigest':digest(trace),'sourceDigest':source_hash}


async def prepare(cycle_id, evidence_file, output, turn_id, stress=False):
    directory=Path(output).resolve(); directory.mkdir(parents=True,exist_ok=True)
    evidence=validate_evidence(json.loads(Path(evidence_file).read_text()))
    cycle, reply=current(cycle_id)
    trigger=inspect_trigger()
    if trigger['turnId']!=turn_id or trigger.get('model')!='gpt-6-astra' or trigger.get('effort')!='high':
        raise ValueError('Captain turn identity or required Astra/high runtime is not verified')
    queue=review_queue(reply)
    assignment=cycle['assignment']; version=cycle['version']
    def checkpoint():
        fresh, all_current=current(cycle_id)
        return {'cycle':fresh,'productionReviews':review_queue(all_current),'decisionSnapshotVersion':all_current.get('decisionSnapshotVersion',fresh.get('decisionSnapshotVersion'))}
    sources={'evidence':evidence,'pendingProductionDecisions':queue}
    prompt=('Review this exact operating assignment and its proposed evidence-backed update. Do not do or claim new external work. '
            'Check all seven workflows for a concrete result or a supported reason work was not due or could not progress. '
            'Compare the prose to the dates, facts, and native stage receipts. Every unresolved production request must remain visible. '
            'Do not approve a business release. Read the checkpoint first, sources next, and the checkpoint again last. '
            'If any gap prevents an accurate owner update return approved_for_report false with the gaps. '
            'Use the LAST checkpoint receipt in your final result. Exact cycle: '+cycle_id+'; version: '+str(version)+'; assignment digest: '+digest(assignment)+'; assignment: '+json.dumps(assignment))
    envelope=await bounded_engine.run_job('review-'+datetime.now(timezone.utc).strftime('%H%M%S%f'),prompt,SCHEMA,checkpoint,lambda:sources,stress=stress,base_dir=directory)
    review=validate_worker(envelope,cycle,digest(sources))
    fresh, fresh_reply=current(cycle_id)
    if inspect_trigger()['turnId']!=turn_id:
        raise ValueError('Captain invocation changed during review; no report prepared for an old turn')
    if fresh['version']!=version or fresh['assignment']!=assignment or review_queue(fresh_reply)!=queue:
        raise ValueError('Canonical assignment or decisions changed during review; reread and rebuild, do not deliver stale text')
    markdown=render(evidence,queue)
    save(directory/'source-evidence.json',evidence)
    (directory/'report.md').write_text(markdown+'\n')
    stat=ROLLOUT.stat()
    evidence.update({'workerReview':review,'checkedAt':now(),'preparedAt':now(),'preparedTranscriptCursor':stat.st_size,
                     'destinationThreadId':CAPTAIN,'destinationTurnId':turn_id,
                     'transcriptFileIdentity':{'device':stat.st_dev,'inode':stat.st_ino},
                     'pendingReviewIds':[r['itemId'] for r in queue if pending(r)]})
    payload={'cycleId':cycle_id,'expectedVersion':version,'markdown':markdown,'sourceEvidence':evidence,
             'requiredWorkflowOutcomes':evidence['requiredWorkflowOutcomes'],
             'decisionSnapshotVersion':fresh_reply.get('decisionSnapshotVersion',fresh.get('decisionSnapshotVersion')),
             'hasBlocks':any(row['outcome']=='blocked' for row in evidence['workflows']) or
                         any(stage['outcome'] in ('blocked','failed') for stage in evidence['requiredWorkflowOutcomes'])}
    response=api('POST','/api/operating-cycles/report',payload)
    save(directory/'prepared-report.json',response)
    print(json.dumps({'status':'prepared_not_delivered','cycleId':cycle_id,'reportFile':str(directory/'report.md'),'receiptFile':str(directory/'prepared-report.json')}))


def main():
    parser=argparse.ArgumentParser(); commands=parser.add_subparsers(dest='command',required=True)
    start=commands.add_parser('start');start.add_argument('--cycle',required=True);start.add_argument('--slot',required=True);start.add_argument('--trigger',required=True);start.add_argument('--origin',choices=['manual','scheduled'],required=True);start.add_argument('--assignment',required=True)
    check=commands.add_parser('checkpoint');check.add_argument('--cycle',required=True);check.add_argument('--file',required=True)
    bind=commands.add_parser('bind-stage');bind.add_argument('--cycle',required=True);bind.add_argument('--run-id',required=True)
    read=commands.add_parser('read');read.add_argument('--cycle',required=True)
    commands.add_parser('inspect-trigger')
    commands.add_parser('bootstrap')
    report=commands.add_parser('prepare');report.add_argument('--cycle',required=True);report.add_argument('--evidence',required=True);report.add_argument('--output',required=True);report.add_argument('--turn-id',required=True);report.add_argument('--stress-compaction',action='store_true')
    args=parser.parse_args()
    if args.command=='start':
        iso(args.slot);iso(args.trigger)
        trigger=inspect_trigger()
        if iso(trigger['trigger'])!=iso(args.trigger):
            raise ValueError('Supplied trigger does not match the actual current Captain turn')
        if (args.origin=='scheduled') != (trigger['turnTrigger']=='automation_heartbeat_scheduled'):
            raise ValueError('Manual and naturally scheduled execution must remain distinct')
        if iso(args.slot)>datetime.now(timezone.utc):
            raise ValueError('The scheduled slot is not due yet')
        if trigger.get('model')!='gpt-6-astra' or trigger.get('effort')!='high':
            raise ValueError('Current Captain runtime must be verified Astra/high')
        result=api('POST','/api/operating-cycles/start',{'cycleId':args.cycle,'assignment':{'objective':args.assignment,'destinationThreadId':CAPTAIN,'triggerTurnId':trigger['turnId'],'model':trigger['model'],'effort':trigger['effort']},'trigger':args.trigger,'scheduledSlot':args.slot,'origin':args.origin})
    elif args.command=='checkpoint':
        cycle,_=current(args.cycle); result=api('POST','/api/operating-cycles/checkpoint',{'cycleId':args.cycle,'expectedVersion':cycle['version'],'checkpoint':json.loads(Path(args.file).read_text())})
    elif args.command=='bind-stage':
        cycle,_=current(args.cycle);result=api('POST','/api/operating-cycles/bind-stage',{'cycleId':args.cycle,'expectedVersion':cycle['version'],'runId':args.run_id})
    elif args.command=='read':
        _,result=current(args.cycle)
    elif args.command=='inspect-trigger':
        result=inspect_trigger()
    elif args.command=='bootstrap':
        result=bootstrap()
    else:
        asyncio.run(prepare(args.cycle,args.evidence,args.output,args.turn_id,args.stress_compaction));return
    print(json.dumps(result,indent=2))


if __name__=='__main__':
    try:main()
    except Exception as error:
        print(json.dumps({'status':'blocked','reason':str(error)}),file=sys.stderr);sys.exit(1)
