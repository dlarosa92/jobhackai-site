#!/usr/bin/env python3
"""Install only an accepted OS candidate; preserves originals and unrelated policy.

The caller supplies the exact accepted Git commit after dev and QA validation.
This does not edit automation.toml, credentials, app configuration or business data.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

POLICY = '''## Operating-system repair authority, December 3, 2026

The owner authorized bounded reversible repairs to this existing operating model, its scheduled execution, canonical records and owner reporting. Original Captain remains the only owner-facing operating chat. CAPTAIN_RUNBOOK.md is the current execution and delivery contract. It supersedes the November 29 local-checkpoint-only recovery and stage-only overall-completion procedure. Native workflow stage receipts and all useful history remain. ACTIVE_CYCLE.json is an optional local mirror, not the assignment authority. The canonical cycle must preserve its current assignment and unresolved decisions and requires independent Captain destination readback before overall completion.

This authorization does not approve pending business/product releases, outreach to other people, purchases, ads, destructive data changes or broader access. Preserve the original activation, cadence, cold hold, existing recipient and duplicate-prevention rules and the development, QA, production sequence. Every completed cycle must give one consolidated useful Core/Local update in Captain. This replaces quiet unchanged-cycle reporting, not notification preferences or the urgent-only owner-email rule. A concrete source block remains a block after its report is delivered.
'''


def replace_section(text, title, replacement):
    marker='## '+title
    start=text.find(marker)
    if start<0:return text.rstrip()+'\n\n'+replacement.rstrip()+'\n'
    end=text.find('\n## ',start+len(marker))
    return text[:start]+replacement.rstrip()+'\n'+(text[end:] if end>=0 else '')


def updates(company, source):
    changes={}
    for name in ('CAPTAIN_RUNBOOK.md','EXECUTOR_PROMPT.md'):
        changes[company/name]=(source/'operations/company'/name).read_bytes()
    for script in (source/'scripts/captain').glob('*.py'):
        if not script.name.startswith('test_') and script.name!='install_runtime.py':
            changes[company/'captain'/script.name]=script.read_bytes()
    authority=(company/'AUTHORITY.md').read_text()
    changes[company/'AUTHORITY.md']=replace_section(authority,'Operating-system repair authority, December 3, 2026',POLICY).encode()
    single=(company/'SINGLE_CHAT_OPERATIONS.md').read_text()
    replacement='## Current-cycle continuity and owner delivery, December 3, 2026\n\nFollow CAPTAIN_RUNBOOK.md. Canonical D1 owns the active assignment, checkpoints, immutable report revisions and independent delivery receipts. The old local-only checkpoint and stage-only closeout procedure is superseded. Preserve native stage receipts and use check-workflow-closeout.py as a source/stage check, not proof of overall owner delivery. An incomplete source read stays a block even when its useful explanation reaches Captain. One consolidated Captain update is required for every completed cycle; keep notification preferences and urgent-only owner email unchanged.\n'
    section=('Current-cycle continuity and owner delivery, December 3, 2026' if '## Current-cycle continuity and owner delivery, December 3, 2026' in single else 'Current-cycle continuity and closeout, November 29, 2026')
    single=replace_section(single,section,replacement)
    single=single.replace('Routine unchanged cycles stay quiet.','Every completed cycle has one concise consolidated Captain update under CAPTAIN_RUNBOOK.md.')
    changes[company/'SINGLE_CHAT_OPERATIONS.md']=single.encode()
    model=(company/'OPERATING_MODEL.md').read_text()
    model=model.replace('7. **Report and repeat.** Report useful outcomes, failures and decisions in this chat.',
                        '7. **Report and repeat.** Deliver one consolidated useful Core/Local update in this chat under CAPTAIN_RUNBOOK.md. Native stage completion is separate from overall cycle completion, which requires independent destination readback. Preserve pending production decisions until an explicit decision for their exact version resolves them.')
    changes[company/'OPERATING_MODEL.md']=model.encode()
    dashboard=company.parents[1]/'dashboard-tools'
    for relative in ('scripts/dashboard-client.mjs','scripts/dashboard-request.mjs','src/access.js'):
        changes[dashboard/relative]=(source/relative).read_bytes()
    api=(source/'API.md').read_text()
    installed_api=(company/'API.md').read_text()
    heading='## Observed verification-only closeout limitation, December 1, 2026'
    if heading in installed_api and heading not in api:
        start=installed_api.index(heading)
        end=installed_api.find('\n## ',start+len(heading))
        historical=installed_api[start:end if end>=0 else None].strip()
        api=api.rstrip()+'\n\n'+historical+'\n'
    changes[company/'API.md']=api.encode()
    changes[company/'OPERATING-HANDOFF-API.md']=(source/'OPERATING-HANDOFF-API.md').read_bytes()
    return changes


def main():
    if sys.version_info<(3,12):raise SystemExit('Use /opt/homebrew/bin/python3.12 for the installed Captain runtime.')
    parser=argparse.ArgumentParser()
    parser.add_argument('--accepted-commit',required=True)
    parser.add_argument('--backup',required=True)
    parser.add_argument('--apply',action='store_true')
    args=parser.parse_args()
    source=Path(__file__).resolve().parents[2]
    head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=source,text=True).strip()
    dirty=subprocess.check_output(['git','status','--porcelain','--',str(source)],cwd=source,text=True).strip()
    if head!=args.accepted_commit or dirty:raise SystemExit('Exact accepted committed source is required; no dirty install.')
    company=Path('/Users/sebastian/.local/share/jobhackai/operations/company')
    candidate=updates(company,source)
    backup=Path(args.backup).resolve()
    if backup.exists():raise SystemExit('Use a new evidence backup directory; preserve prior originals.')
    backup.mkdir(parents=True)
    entries=[]
    for index,(path,data) in enumerate(candidate.items()):
        before=path.read_bytes() if path.exists() else None
        if before is not None:(backup/('original-'+str(index))).write_bytes(before)
        entries.append({'path':str(path),'beforeSha256':hashlib.sha256(before).hexdigest() if before is not None else None,
                        'afterSha256':hashlib.sha256(data).hexdigest(),'backup':('original-'+str(index)) if before is not None else None})
    manifest={'acceptedCommit':head,'preparedAt':datetime.now(timezone.utc).isoformat(),'applied':False,'files':entries}
    (backup/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    if args.apply:
        for path,data in candidate.items():
            path.parent.mkdir(parents=True,exist_ok=True)
            temporary=path.with_suffix(path.suffix+'.repair-tmp');temporary.write_bytes(data);temporary.replace(path)
        for entry in entries:
            if hashlib.sha256(Path(entry['path']).read_bytes()).hexdigest()!=entry['afterSha256']:
                raise SystemExit('Installed readback mismatch: '+entry['path'])
        manifest['applied']=True;manifest['verifiedAt']=datetime.now(timezone.utc).isoformat()
        (backup/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    print(json.dumps({'applied':manifest['applied'],'files':len(entries),'manifest':str(backup/'manifest.json')}))


if __name__=='__main__':main()
