"""One private stop pipe per dispatch. Never cancel an entire shared agent."""
import json
import os
from pathlib import Path
import select
import subprocess
import time
import uuid

ACTIVE = ('queued','running','scheduled_retry')
TERMINAL = ('succeeded','interrupted','failed','cancelled','timed_out')


def enabled():
    return os.environ.get('PDT_REMOTE_CONTROL') == '1'


def requested(delay=0):
    if not enabled():
        if delay:time.sleep(delay)
        return False
    if not select.select([3],[],[],delay)[0]:return False
    # A disconnected gateway cannot authorize cancelling an upstream task.
    if os.read(3,1)==b'S':return True
    os.environ.pop('PDT_REMOTE_CONTROL',None)
    return False


def receipt(code):
    try:os.write(3,code.encode('ascii'))
    except OSError:pass


def confirmed(run,company):
    # Match the pinned upstream ui/src/lib/wait-for-stopped-runs.ts.
    if run.get('status') not in TERMINAL:return False
    data=run.get('resultJson') or {}
    if 'executionCancellation' in data and (data['executionCancellation'] or {}).get('state')!='acknowledged':
        return False
    if run['status']!='cancelled':return True
    if run.get('runtimeMode')=='legacy':return True
    record=data.get('nativeCancellation') or {}
    return (record.get('schema')=='paperclip.native-cancellation.v1'
            and record.get('runId')==run['runId'] and record.get('companyId')==company
            and record.get('dispatchState')=='acknowledged')


def grok_stop(board,issue,run):
    # Unlike Dot, this operation requires an authenticated operator session.
    # Input is scoped metadata only. Never pass board credentials to Node.
    js = """import {readFileSync} from 'node:fs'
import {stopGrok} from './remote-stop.mjs'
import * as operator from '../dotpc/admin.mjs'
process.stdout.write(await stopGrok(JSON.parse(readFileSync(0,'utf8')),operator))"""
    pins = dict(company=board.co, agent=board.agent, binding=board.binding_id,
                issue=issue, run=run, user=board.user)
    result = subprocess.run(['/opt/homebrew/opt/node@24/bin/node','--input-type=module','-e',js],
        input=json.dumps(pins).encode(), cwd=Path(__file__).resolve().parent,
        env={'HOME':os.environ.get('HOME',''), 'PATH':'/usr/bin:/bin'},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12)
    return 'grok' if result.returncode==0 and result.stdout==b'grok' else 'unknown'


def stop_issue(board,issue,timeout=25):
    """Use the board Stop route. Issue runs can include unrelated activity."""
    if str(uuid.UUID(issue))!=issue:return 'unknown'
    path='issues/'+issue
    deadline=time.monotonic()+timeout
    sent=set()
    def runs():
        obj=board.api(path)
        board.validate(obj)
        if obj['id']!=issue:raise ValueError('wrong_issue')
        return [r for r in board.api(path+'/runs') if r.get('agentId')==board.agent
                and r.get('companyId',board.co)==board.co and r.get('contextIssueId')==issue]
    while True:
        records=runs()
        if getattr(board,'role',None)=='grok':
            # A failed run can retain an offered or accepted assignment. Match
            # the exact issue even when another project is using this Bot.
            state=board.api('companies/'+board.co+'/agents/'+board.agent+'/grok-binding')
            binding=state.get('binding') or {}
            if binding.get('id')!=board.binding_id:return 'unknown'
            assigned=(binding.get('assignment') or {}).get('runId')
            targets={r['runId'] for r in records if r['status'] in ('queued','running')
                     or assigned and r['runId']==assigned}
            if len(targets)>1:return 'unknown'
            if targets:
                rid=targets.pop()
                if str(uuid.UUID(rid))!=rid:return 'unknown'
                return grok_stop(board,issue,rid)
        elif not sent:
            for r in records:
                if r['status'] not in ACTIVE:continue
                rid=r['runId']
                if str(uuid.UUID(rid))!=rid:return 'unknown'
                if rid in sent:continue
                board.api('heartbeat-runs/'+rid+'/cancel',{'cancellationRequestId':str(uuid.uuid4())})
                sent.add(rid)
            if sent:continue
        elif sent.issubset({r['runId'] for r in records}) and all(confirmed(r,board.co) for r in records):
            return 'paperclip'
        if time.monotonic()>=deadline:return 'pending' if sent else 'unknown'
        time.sleep(1)


def cancel(board,issue):
    try:code=stop_issue(board,issue)
    except Exception:code='unknown'
    receipt(code)
    return dict(error='remote_stopped')
