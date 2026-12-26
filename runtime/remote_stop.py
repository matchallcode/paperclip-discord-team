"""One private stop pipe per dispatch. Never cancel an entire shared agent."""
import os
import select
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
        if not sent:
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
