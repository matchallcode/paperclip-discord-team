"""Gate one App turn on Discord cancellation and record native Stop evidence."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile
import time

from agy_native import AgyError, _valid_id


_BRAIN = Path.home()/'.gemini/antigravity/brain'
_STOPS = Path(__file__).resolve().parent/'desktop-stops'
_DB = Path(__file__).resolve().parent/'discord.sqlite'
_MARKER = re.compile(r'PDT24-[0-9a-f]{32}')
_LIMIT = 8 * 1024 * 1024


def _path(sid):
    if not _valid_id(sid):
        raise AgyError('desktop_session')
    return _BRAIN/sid/'.system_generated/logs/transcript.jsonl'


def _receipt(sid, marker):
    if not _MARKER.fullmatch(marker):
        raise AgyError('desktop_marker')
    return _STOPS/(hashlib.sha256((sid+marker).encode()).hexdigest()+'.json')


def _first_line(text):
    if not isinstance(text, str):
        return ''
    return text.removeprefix('<USER_REQUEST>').lstrip().partition('\n')[0].strip()


def _requested(sid, marker):
    # Read the same durable stop as the Gateway, never create a second database.
    try:
        with closing(sqlite3.connect(_DB.as_uri()+'?mode=ro', uri=True, timeout=1)) as db:
            return db.execute("""
                SELECT 1 FROM team_discussion WHERE state='stopped' AND json_valid(payload)
                AND json_extract(payload,'$.development.desktop.sid')=?
                AND json_extract(payload,'$.development.desktop.marker')=?
                AND length(json_extract(payload,'$.stopMessage'))>0 LIMIT 1
            """, (sid, marker)).fetchone() is not None
    except sqlite3.Error:
        return False


def stop_hook(data):
    # A global hook must do nothing on other conversations, nested agents or CLI.
    marker = _first_line(data.get('lastUserInput'))
    sid = data.get('conversationId')
    event = data.get('hookEventName')
    if event=='PreInvocation' and not _MARKER.fullmatch(marker) and _valid_id(sid):
        from native_sync import pre_invocation
        return pre_invocation(data)
    if (not _MARKER.fullmatch(marker) or not _valid_id(sid) or
            event not in ('Stop','PreInvocation','PostInvocation','PreToolUse') or data.get('rootConversationId',sid) != sid or
            Path(data.get('transcriptPath','')).expanduser() not in (_path(sid),_path(sid).with_name('transcript_full.jsonl'))):
        return
    if event != 'Stop':
        if not _requested(sid, marker):
            if event == 'PreToolUse':
                from desktop_command import hook
                return hook(data,sid,marker)
            return
        if event == 'PreToolUse':
            return {'decision':'deny', 'reason':'Stopped from Discord'}
        # After a non-idle terminal callback the App may keep scheduling
        # a drain invocation. Block its tools and terminate it after dispatch
        # instead of repeatedly aborting before it can consume the queued result.
        if event=='PreInvocation' and _receipt(sid,marker).with_suffix('.drain').exists():
            return
        return {'terminationBehavior':'terminate'}
    reason = data.get('terminationReason')
    cancelled = reason in ('TERMINAL_CUSTOM_HOOK', 'USER_CANCELED')
    ok = reason in ('NO_TOOL_CALL', 'TERMINAL_STEP_TYPE') and not data.get('error')
    if ok and data.get('fullyIdle') is not True:return
    _STOPS.mkdir(mode=0o700, exist_ok=True)
    st = _STOPS.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        return
    if cancelled and data.get('fullyIdle') is not True:
        _receipt(sid,marker).with_suffix('.drain').touch(mode=0o600)
        return
    with tempfile.NamedTemporaryFile('w', dir=_STOPS, delete=False) as f:
        json.dump({'ok':False,'cancelled':True} if cancelled else {'ok':ok}, f)
    receipt = _receipt(sid,marker)
    os.replace(f.name,receipt)
    if data.get('fullyIdle') is True:
        receipt.with_suffix('.drain').unlink(missing_ok=True)
        for active in _STOPS.glob(receipt.stem+'.*.active'):
            active.unlink(missing_ok=True)


def _open(sid):
    path = _path(sid)
    if path.resolve() != path:
        raise AgyError('desktop_transcript_path',sid)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1:
        os.close(fd)
        raise AgyError('desktop_transcript_path',sid)
    return os.fdopen(fd,'rb')


def _anchor(f, end):
    f.seek(max(0,end-512))
    tail = f.read(min(end,512))
    if end and not tail.endswith(b'\n'):
        raise AgyError('desktop_partial_record')
    return hashlib.sha256(tail).digest()


def cursor(sid):
    """An offset plus a short prefix check tolerates atomic transcript rewrites."""
    try:
        with _open(sid) as f:
            end = f.seek(0,os.SEEK_END)
            return sid,end,_anchor(f,end)
    except FileNotFoundError:
        return sid,0,hashlib.sha256(b'').digest()
    except OSError as exc:
        raise AgyError('desktop_transcript_path',sid) from exc


def _live_command(receipt):
    # Only consider the command supervisor receipts of this exact GUI turn.
    for file in receipt.parent.glob(receipt.stem+'.*.active'):
        try:
            st=file.lstat()
            if (not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or
                    st.st_mode&0o077 or st.st_size>512):
                continue
            pid=json.loads(file.read_bytes())['pid']
            if type(pid) is int and pid>1 and file.name==f'{receipt.stem}.{pid}.active':
                os.killpg(pid,0)
                return True
        except (OSError,ValueError,TypeError,KeyError):
            continue
    return False


def planner_reply(row):
    """Same visible-final gate for live delivery and history. Never chase hidden logs."""
    if (row.get('type') == 'PLANNER_RESPONSE' and row.get('source') == 'MODEL'
            and row.get('status') == 'DONE' and not row.get('tool_calls') and not row.get('toolCalls')):
        if row.get('truncated_fields') or row.get('truncatedFields'):
            return None, True
        body = row.get('content')
        if isinstance(body, str) and body.strip():
            return body.strip(), False
    return None, False


def wait_reply(sid, cursor, marker, model, event, timeout=None):
    from native_activity import Budget
    bound, offset, anchor = cursor
    if sid != bound or not _valid_id(sid):
        raise AgyError('desktop_session')
    receipt = _receipt(sid,marker)
    budget = Budget() if timeout is None else Budget(total=timeout)
    matched = truncated = False
    answer = None
    while budget.live(lambda:_live_command(receipt)):
        try:
            stopped = receipt.exists()
            if stopped and json.loads(receipt.read_bytes()).get('ok') is not True:
                raise AgyError('desktop_turn_failed',sid)
            with _open(sid) as f:
                if os.fstat(f.fileno()).st_size<offset or _anchor(f,offset)!=anchor:
                    raise AgyError('desktop_transcript_changed',sid)
                while True:
                    raw = f.readline(_LIMIT)
                    if len(raw) == _LIMIT:
                        raise AgyError('desktop_record_size',sid)
                    if not raw.endswith(b'\n'):
                        break
                    offset = f.tell()
                    row = json.loads(raw)
                    budget.touch()
                    kind = row.get('type')
                    if kind == 'USER_INPUT':
                        if (matched or _first_line(row.get('content')) != marker or
                                row.get('source') != 'USER_EXPLICIT' or row.get('status') != 'DONE'):
                            raise AgyError('desktop_interleaved',sid)
                        matched = True
                    elif kind == 'PLANNER_RESPONSE':
                        if not matched:
                            raise AgyError('desktop_interleaved',sid)
                        if row.get('model') != model:
                            raise AgyError('antigravity_model_mismatch',sid)
                        # Never pass through tool requests, hidden reasoning or metadata.
                        # Some App builds encode tools on the planner row,
                        # with only an opaque GENERIC result afterwards.
                        calls = row.get('tool_calls') or row.get('toolCalls')
                        if event and isinstance(calls,list):
                            for call in calls:
                                name = call.get('name') if isinstance(call,dict) else None
                                if isinstance(name,str) and re.fullmatch('[a-zA-Z0-9_.-]{1,64}',name):
                                    event('tool:'+name)
                        answer, truncated = planner_reply(row)
                    elif matched and kind in ('RUN_COMMAND','WRITE_TO_FILE','REPLACE_FILE_CONTENT','READ_FILE'):
                        answer, truncated = None, False
                        if event:
                            event('tool:'+kind.lower())
                anchor = _anchor(f,offset)
            if stopped and truncated and not raw:
                # Preserve the Stop receipt. A later complete row can be checked
                # against the original cursor without starting another turn.
                raise AgyError('desktop_reply_truncated',sid)
            if stopped and answer and not raw:
                receipt.unlink()
                return answer
        except FileNotFoundError:
            if offset:
                raise AgyError('desktop_transcript_changed',sid) from None
        except (OSError,ValueError,AttributeError) as exc:
            raise AgyError('desktop_transcript_invalid',sid) from exc
        time.sleep(0.25)
    raise AgyError('desktop_reply_timeout',sid)


if __name__ == '__main__' and sys.argv[1:] == ['stop']:
    # An empty response leaves App defaults intact, including normal permissions.
    try:
        data = json.loads(sys.stdin.buffer.read(_LIMIT))
        result = stop_hook(data)
        if data.get('hookEventName') == 'Stop':
            result = {'decision':'stop'}
    except Exception:
        result = None
    print(json.dumps(result or {}))
