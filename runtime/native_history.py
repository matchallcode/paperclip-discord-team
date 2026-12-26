"""Read visible manual exchanges after the first bridge turn of a bound thread."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading

import codex_native
import desktop_sidecar
import desktop_transcript as transcript
from gitops import SENSITIVE


_OWNER = 'Use your native Mac tools directly'
_SKIP = (_OWNER, 'PDT', 'Run only commands needed for the approved request',
         'Work only in this approved project', 'Use native file tools for directory listings')


def _exchange(sid, key, request, answer, cwd):
    if not all(isinstance(s, str) and s.strip() for s in (request, answer)):
        return
    if request.lstrip().startswith(_SKIP):
        return
    texts = [s.strip().replace(str(cwd)+'/', './') for s in (request, answer)]
    if any(SENSITIVE.search(s) or str(Path.home()) in s or '\0' in s for s in texts):
        return
    source = hashlib.sha256(f'{sid}/{key}'.encode()).hexdigest()
    yield dict(source=source, request=texts[0], answer=texts[1])


def _desktop(cwd, sid):
    desktop_sidecar.project(sid, cwd)
    linked = False
    request = answer = None
    with transcript._open(sid) as f:
        # Only the visible transcript. Never follow pointers to chunks or full logs.
        while True:
            line = f.readline(transcript._LIMIT)
            if not line:
                break
            if len(line) >= transcript._LIMIT or not line.endswith(b'\n'):
                raise ValueError('native_partial_record')
            row = json.loads(line)
            kind = row['type']
            if kind == 'USER_INPUT':
                if request and answer:
                    yield from _exchange(sid, key, request, answer, cwd)
                request = answer = None
                if row.get('source') != 'USER_EXPLICIT' or row.get('status') != 'DONE':
                    continue
                body = row.get('content')
                if transcript._MARKER.fullmatch(transcript._first_line(body)):
                    linked = True
                    continue
                if not linked or row.get('truncated_fields') or not isinstance(body, str):
                    continue
                match = re.match(r'\s*<USER_REQUEST>(.*?)</USER_REQUEST>', body, re.S)
                if match and body.count('</USER_REQUEST>') == 1:
                    request, key = match[1], row['step_index']
            elif request:
                answer = None
                if (kind == 'PLANNER_RESPONSE' and row.get('source') == 'MODEL'
                        and row.get('status') == 'DONE' and not row.get('truncated_fields')
                        and not row.get('tool_calls') and not row.get('toolCalls')):
                    answer = row.get('content')
        if request and answer:
            yield from _exchange(sid, key, request, answer, cwd)


def _thread(cwd, sid):
    binary = Path(os.environ.get('PDT_CODEX_BIN') or codex_native._DEFAULT)
    if not binary.is_absolute() or not binary.is_file():
        raise RuntimeError('codex_unavailable')
    env = {k:os.environ[k] for k in ('HOME','LANG','PATH','USER','TMPDIR','CODEX_HOME') if k in os.environ}
    with subprocess.Popen([str(binary),'app-server'], cwd=Path.home(), env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        def call(method, params, i=None):
            msg = dict(jsonrpc='2.0', method=method, params=params)
            if i is not None:
                msg['id'] = i
            proc.stdin.write((json.dumps(msg)+'\n').encode())
            proc.stdin.flush()
            if i is None:
                return
            for line in proc.stdout:
                obj = json.loads(line)
                if 'method' in obj and 'id' not in obj:
                    continue
                if 'method' not in obj and obj.get('id') == i and 'result' in obj:
                    return obj['result']
                break
            raise RuntimeError('native_read_failed')

        timer = threading.Timer(20, proc.kill)
        timer.daemon = True
        timer.start()
        try:
            call('initialize', {'clientInfo':{'name':'paperclip_discord_team','version':'1.0'}}, 1)
            call('initialized', {})
            for i, include in enumerate((False, True), start=2):
                thread = call('thread/read', {'threadId':sid, 'includeTurns':include}, i)['thread']
                if (thread['id'] != sid or thread['cwd'] != str(cwd) or thread.get('ephemeral')
                        or thread.get('parentThreadId') or thread.get('forkedFromId')):
                    raise ValueError('native_thread_scope')
            return thread['turns']
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()


def _codex(cwd, sid):
    linked = False
    for turn in _thread(cwd, sid):
        if turn.get('status') != 'completed' or turn.get('error'):
            continue
        users = [x for x in turn['items'] if x.get('type') == 'userMessage']
        finals = [x for x in turn['items'] if x.get('type') == 'agentMessage'
                  and x.get('phase') == 'final_answer']
        # The desktop client records messages delivered by its native
        # send-to-thread action as a delegation. Never copy its tool payload.
        if linked and not users and len(finals)==1 and any(
                x.get('type')=='functionCallOutput' and x.get('kind')=='delegation'
                and x.get('namespace')=='codex_app' and x.get('name')=='send_message_to_thread'
                for x in turn['items']):
            yield from _exchange(sid,turn['id'],'Codex App handoff',finals[0].get('text'),cwd)
            continue
        if len(users) != 1 or len(finals) != 1:
            continue
        parts = users[0]['content']
        if len(parts) != 1 or parts[0].get('type') != 'text':
            continue
        request = parts[0]['text']
        if request.startswith(_OWNER):
            linked = True
        elif linked:
            yield from _exchange(sid, turn['id'], request, finals[0].get('text'), cwd)


def read(cwd, role, sid):
    """Caller supplies only the same owner's bound peer thread, never a user-provided ID."""
    if cwd.resolve(strict=True) != cwd or not cwd.is_dir() or role not in ('codex','antigravity'):
        raise ValueError('native_scope')
    codex_native._uuid(sid)
    try:
        return list((_codex if role == 'codex' else _desktop)(cwd, sid))
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError('native_schema') from exc
