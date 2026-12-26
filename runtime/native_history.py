"""Read visible manual exchanges after the first bridge turn of a bound thread."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
from urllib.parse import unquote, urlsplit

import codex_native
import desktop_sidecar
import desktop_transcript as transcript
from exploration import _safe
from gitops import SENSITIVE, Refused, public_text, source_path


_OWNER = 'Use your native Mac tools directly'
_SKIP = (_OWNER, 'PDT', 'Run only commands needed for the approved request',
         'Work only in this approved project', 'Use native file tools for directory listings')


_IMAGES = {'.png':b'\x89PNG\r\n\x1a\n', '.jpg':b'\xff\xd8\xff', '.jpeg':b'\xff\xd8\xff',
           '.gif':b'GIF8', '.webp':b'RIFF'}
_LINK = re.compile(r'!?\[[^\]\n]{0,160}\]\(([^()\n]{1,1024})\)')
_MAX_FILES = 4


class _Unavailable(ValueError):
    """A previously allowed path is missing or exceeds our read budget."""


def _attachment(cwd, raw, image, budget):
    """Reference a bounded, local project file. No remote fetches or binary exports."""
    if not isinstance(raw,str) or not 0<len(raw)<=1024 or any(ord(c)<32 for c in raw):
        raise ValueError()
    if raw.startswith('file:///'):
        uri=urlsplit(raw)
        if uri.netloc or uri.query or uri.fragment:
            raise ValueError()
        raw=unquote(uri.path,errors='strict')
    if raw.startswith('//') or '\\' in raw:
        raise ValueError()
    relative=(cwd/Path(raw)).relative_to(cwd)
    path=str(relative)
    if (len(path)>220 or not _safe(path) or
            re.search(r'(?i)(?:^|[/_. -])(?:private|token|keys?|auth|login|session|vault|id_rsa)(?:[/_. -]|$)',path) or
            not re.fullmatch(r'(?:[\w-][\w. -]*/)*[\w-][\w. -]*',path)):
        raise ValueError()
    magic=_IMAGES.get(relative.suffix.lower())
    if not magic:
        if image:
            raise ValueError()
        if relative.suffix.lower()!='.txt':
            source_path(path)
    limit=min(4*1024*1024 if magic else 256*1024,budget[0])
    try:
        return _read_attachment(cwd,relative,path,magic,limit,budget)
    except (FileNotFoundError,_Unavailable):
        raise _Unavailable(hashlib.sha256(path.encode()).hexdigest()) from None


def _read_attachment(cwd,relative,path,magic,limit,budget):
    # Walk from the verified workspace using directory descriptors so neither
    # symlinks nor a parent-directory replacement can redirect the final open.
    flags=os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK
    fd=os.open(cwd,flags|os.O_DIRECTORY)
    try:
        for part in relative.parts[:-1]:
            child=os.open(part,flags|os.O_DIRECTORY,dir_fd=fd)
            os.close(fd)
            fd=child
        if not stat.S_ISREG(os.stat(relative.name,dir_fd=fd,follow_symlinks=False).st_mode):
            raise ValueError()
        with os.fdopen(os.open(relative.name,flags,dir_fd=fd),'rb') as f:
            st=os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1:
                raise ValueError()
            if not 0<st.st_size<=limit:
                raise _Unavailable()
            data=f.read(st.st_size+1)
            budget[0]-=len(data)
            if len(data)!=st.st_size or st.st_mtime_ns!=os.fstat(f.fileno()).st_mtime_ns:
                raise ValueError()
    finally:
        os.close(fd)
    if magic:
        if not data.startswith(magic) or (magic==b'RIFF' and data[8:12]!=b'WEBP'):
            raise ValueError()
    else:
        public_text(data.decode('utf-8'),limit)
    return dict(path=path,kind='image' if magic else 'text',bytes=len(data),
                sha256=hashlib.sha256(data).hexdigest())


def _exchange(sid,key,request,answer,cwd,budget,files=()):
    if not all(isinstance(s, str) and s.strip() for s in (request, answer)):
        return
    if request.lstrip().startswith(_SKIP):
        return
    texts = [s.strip().replace(str(cwd)+'/', './') for s in (request, answer)]
    if any(SENSITIVE.search(s) or str(Path.home()) in s or '\0' in s for s in texts):
        return
    source = hashlib.sha256(f'{sid}/{key}'.encode()).hexdigest()
    record=dict(source=source,request=texts[0],answer=texts[1])
    refs=list(files)
    # Only explicit user links. Never follow links from answers, tools or metadata.
    for link in _LINK.finditer(request):
        target=link[1]
        if target.startswith(('https:', 'http:', '#')):
            continue
        refs.append((target,link[0].startswith('!')))
        if len(refs)>_MAX_FILES:
            return
    if refs:
        items=[]
        for path,image in refs:
            try:
                items.append(_attachment(cwd,path,image,budget))
            except _Unavailable as exc:
                items.append(dict(status='unavailable',pathKey=exc.args[0]))
            except (ValueError,OSError,Refused):
                return
        record['attachments']=items
    yield record


def _desktop(cwd, sid):
    desktop_sidecar.project(sid, cwd)
    linked = False
    budget = [32*1024*1024]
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
                    yield from _exchange(sid, key, request, answer, cwd,budget,files)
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
                    parts=row.get('attachments',[])
                    if not isinstance(parts,list) or len(parts)>_MAX_FILES:
                        continue
                    files=[(item.get('path') if isinstance(item,dict) else item,False) for item in parts]
                    request, key = match[1] or ('[attachment]' if files else ''), row['step_index']
            elif request:
                answer, _ = transcript.planner_reply(row)
        if request and answer:
            yield from _exchange(sid, key, request, answer, cwd,budget,files)


def _rpc(operation, *, experimental=False):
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
                if (obj.get('id')==i and method=='thread/resume'
                        and 'already has an active writer' in str(obj.get('error',{}))):
                    raise BlockingIOError('codex_writer_busy')
                break
            raise RuntimeError('native_read_failed')

        timer = threading.Timer(20, proc.kill)
        timer.daemon = True
        timer.start()
        try:
            hello = {'clientInfo':{'name':'paperclip_discord_team','version':'1.0'}}
            if experimental:
                hello['capabilities']={'experimentalApi':True}
            call('initialize',hello,1)
            call('initialized', {})
            return operation(call)
        finally:
            if experimental and proc.poll() is None:
                # Flush accepted writes on graceful shutdown. The timer bounds a stuck server.
                try:
                    proc.stdin.close()
                    proc.wait(timeout=3)
                except (OSError,subprocess.TimeoutExpired):
                    pass
            timer.cancel()
            if proc.poll() is None:
                proc.kill()


def _check_thread(thread, cwd, sid):
    if (thread['id'] != sid or thread['cwd'] != str(cwd) or thread.get('ephemeral')
            or thread.get('parentThreadId') or thread.get('forkedFromId')):
        raise ValueError('native_thread_scope')


def _thread(cwd, sid):
    def read_turns(call):
        for i, include in enumerate((False, True), start=2):
            thread = call('thread/read', {'threadId':sid, 'includeTurns':include}, i)['thread']
            _check_thread(thread,cwd,sid)
        return thread['turns']
    return _rpc(read_turns)


def _codex(cwd, sid):
    linked = False
    budget = [32*1024*1024]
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
            yield from _exchange(sid,turn['id'],'Codex App handoff',finals[0].get('text'),cwd,budget)
            continue
        if not users:
            continue
        # App Server turn/start installs exactly one owner text. Later
        # turn/steer inputs must neither mask that boundary nor establish one.
        first = users[0]['content']
        if (len(first)==1 and first[0].get('type')=='text'
                and first[0].get('text','').startswith(_OWNER)):
            linked = True
            continue
        # Don't pair a late user input with an earlier answer.
        if not linked or len(finals)!=1:
            continue
        last = next(item for item in reversed(turn['items'])
                    if item is finals[0] or item.get('type')=='userMessage')
        if last is not finals[0]:
            continue
        request, files = _user_inputs(users)
        if request:
            yield from _exchange(sid,turn['id'],request,finals[0].get('text'),cwd,budget,files)


def _user_inputs(users):
    """Group steering with its original question. Reject the whole exchange on ambiguity."""
    requests, files = [], []
    for user in users:
        parts = user['content']
        if not 1 <= len(parts) <= _MAX_FILES+1:
            return None, ()
        texts = []
        for part in parts:
            kind = part['type']
            if kind == 'text':
                texts.append(part['text'])
            elif kind in ('localImage','mention'):
                files.append((part.get('path'),kind=='localImage'))
            elif kind=='image' and str(part.get('url','')).startswith('file:///'):
                files.append((part['url'],True))
            else:
                return None, ()
        if len(texts)>1 or len(files)>_MAX_FILES:
            return None, ()
        request = texts[0] if texts else '[attachment]'
        if not isinstance(request,str) or not request.strip() or request.lstrip().startswith(_SKIP):
            return None, ()
        requests.append(request)
    return '\n'.join(requests), files


def read(cwd, role, sid):
    """Caller supplies only the same owner's bound peer thread, never a user-provided ID."""
    if cwd.resolve(strict=True) != cwd or not cwd.is_dir() or role not in ('codex','antigravity'):
        raise ValueError('native_scope')
    codex_native._uuid(sid)
    try:
        return list((_codex if role == 'codex' else _desktop)(cwd, sid))
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError('native_schema') from exc
