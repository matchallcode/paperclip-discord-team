"""Correlate one App turn with a native Stop event. Never export a transcript."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time

from agy_native import AgyError, _valid_id


_BRAIN = Path.home()/'.gemini/antigravity/brain'
_STOPS = Path(__file__).resolve().parent/'desktop-stops'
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


def stop_hook(data):
    # A global hook must do nothing on other conversations, nested agents or CLI.
    marker = _first_line(data.get('lastUserInput'))
    sid = data.get('conversationId')
    if (not _MARKER.fullmatch(marker) or not _valid_id(sid) or
            data.get('hookEventName') != 'Stop' or data.get('rootConversationId',sid) != sid or
            Path(data.get('transcriptPath','')).expanduser() not in (_path(sid),_path(sid).with_name('transcript_full.jsonl'))):
        return
    reason = data.get('terminationReason')
    ok = reason in ('NO_TOOL_CALL', 'TERMINAL_STEP_TYPE') and not data.get('error')
    if ok and data.get('fullyIdle') is not True:
        return
    _STOPS.mkdir(mode=0o700, exist_ok=True)
    st = _STOPS.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        return
    with tempfile.NamedTemporaryFile('w', dir=_STOPS, delete=False) as f:
        json.dump({'ok':ok}, f)
    os.replace(f.name, _receipt(sid,marker))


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


def wait_reply(sid, cursor, marker, model, event, timeout=1200):
    bound, offset, anchor = cursor
    if sid != bound or not _valid_id(sid):
        raise AgyError('desktop_session')
    receipt = _receipt(sid,marker)
    deadline = time.monotonic()+timeout
    matched = False
    answer = None
    while time.monotonic()<deadline:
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
                        answer = None
                        body = row.get('content')
                        if (row.get('source') == 'MODEL' and row.get('status') == 'DONE' and
                                isinstance(body,str) and body.strip() and not row.get('tool_calls')
                                and not row.get('toolCalls')):
                            answer = body.strip()
                    elif matched and kind in ('RUN_COMMAND','WRITE_TO_FILE','REPLACE_FILE_CONTENT','READ_FILE'):
                        answer = None
                        if event:
                            event('tool:'+kind.lower())
                anchor = _anchor(f,offset)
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
    # A monitoring failure must never block or continue the App's execution.
    try:
        stop_hook(json.loads(sys.stdin.buffer.read(_LIMIT)))
    except Exception:
        pass
    print('{"decision":"stop"}')
