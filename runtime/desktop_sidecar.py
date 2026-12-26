"""Local adapter for the App-provided agentapi. No credentials leave the sidecar."""
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import uuid

DIRECTORY=Path.home()/'.gemini/config/sidecars/pdt-mac'
SOCKET=DIRECTORY/'bridge.sock'


def private(path,kind):
    st=path.lstat()
    if st.st_uid!=os.getuid() or st.st_mode&0o077 or not kind(st.st_mode):
        raise PermissionError('sidecar_permissions')


def _missing(payload):
    """Only handle definitive conversation lookup errors, never generic failures."""
    if not isinstance(payload,dict):return False
    err=payload.get('error')
    if isinstance(err,dict):
        if err.get('code') in ('NOT_FOUND','not_found',5):return True
        err=err.get('message')
    return isinstance(err,str) and bool(re.search(
        r'\b(?:conversation|cascade|trajectory)\b[^\n]{0,100}\b(?:not found|does not exist)\b|'
        r'\bnot found:\s*(?:conversation|cascade|trajectory)\b',err,re.I))


def dispatch(data):
    sid=data['sid']
    if str(uuid.UUID(sid))!=sid:
        raise ValueError('sid')
    if data['op']=='metadata':
        args=['get-conversation-metadata',sid]
    elif data['op']=='send':
        prompt,model=data['prompt'],data['model']
        if not (0<len(prompt.encode())<60000 and re.fullmatch('[a-z0-9.-]{1,112}',model)):
            raise ValueError('payload')
        args=['send-message','--as-user','--model='+model,sid,prompt]
    else:
        raise ValueError('operation')
    result=subprocess.run([str(Path.home()/'.gemini/antigravity/bin/agentapi'),*args],
                          capture_output=True,timeout=25)
    if data['op']=='metadata':
        for raw in (result.stdout,result.stderr if result.returncode else b''):
            if not raw:continue
            try:meta=json.loads(raw)
            except (ValueError,UnicodeError):continue
            if _missing(meta):
                return {'ok':False,'error':'conversation_missing'}
    if result.returncode:
        return {'ok':False,'error':'agentapi_failed'}
    payload=json.loads(result.stdout or b'{}')
    return {'ok':not bool(payload.get('error')),'data':payload}


def serve():
    import fcntl
    os.umask(0o077)
    private(DIRECTORY,stat.S_ISDIR)
    with (DIRECTORY/'bridge.lock').open('a') as lock, socket.socket(socket.AF_UNIX) as server:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if SOCKET.exists():
            private(SOCKET,stat.S_ISSOCK)
            SOCKET.unlink()
        server.bind(str(SOCKET))
        server.listen(8)
        while True:
            conn,_=server.accept()
            with conn:
                conn.settimeout(5)
                try:
                    reply=dispatch(json.loads(conn.makefile('rb').readline(131072)))
                except Exception:
                    reply={'ok':False,'error':'sidecar_request_failed'}
                try:
                    conn.sendall(json.dumps(reply).encode()+b'\n')
                except OSError:
                    pass


def call(op,sid,**fields):
    private(DIRECTORY,stat.S_ISDIR)
    private(SOCKET,stat.S_ISSOCK)
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(35)
        client.connect(str(SOCKET))
        client.sendall(json.dumps(dict(op=op,sid=sid,**fields),ensure_ascii=False).encode()+b'\n')
        return json.loads(client.makefile('rb').readline(131072))



def project(sid,cwd):
    from agy_native import AgyError
    result=call('metadata',sid)
    if not result.get('ok'):
        if result.get('error')=='conversation_missing':
            raise AgyError('desktop_conversation_missing')
        raise AgyError('desktop_metadata_unavailable')
    metadata=result['data']['response']['conversationMetadata']['metadata']
    if [w.get('workspaceFolderAbsoluteUri','').rstrip('/') for w in metadata['workspaces']]!=[cwd.as_uri()]:
        raise AgyError('desktop_project_mismatch')


def selected(root,local):
    file=root/'desktop-projects.json'
    try:
        private(file,stat.S_ISREG)
    except FileNotFoundError:
        return None
    config=json.loads(file.read_text()).get(local['alias'])
    if config is None:
        return None
    sid=config['session']
    if config['pin']!=local['pin'] or str(uuid.UUID(sid))!=sid:
        raise ValueError('desktop_scope')
    return sid


def turn(cwd,sid,prompt,model,event):
    from agy_native import AgyError
    from desktop_transcript import cursor,wait_reply
    project(sid,cwd)
    anchor=cursor(sid)
    marker='PDT24-'+uuid.uuid4().hex
    register=getattr(event,'register_desktop',None)
    if register:
        register(sid,marker)
    # Never retry a send on an ambiguous result, including a lost socket.
    try:
        result=call('send',sid,model=model,prompt=marker+'\n'+prompt)
        if not result.get('ok'):
            raise AgyError('desktop_delivery_unverified',sid)
    except (OSError,ValueError) as exc:
        raise AgyError('desktop_delivery_unverified',sid) from exc
    event('tool:agentapi')
    answer=wait_reply(sid,anchor,marker,model,event)
    return sid,answer

def attach(root,cwd,thread,pin,sid):
    from sync_legacy import binding,bind_created
    from agy_native import AgyError
    project(sid,cwd)
    try:
        if binding(root,cwd,thread,sid)!=(sid,True):
            bind_created(root,cwd,thread,sid,pin)
    except ValueError as exc:
        raise AgyError('desktop_binding_conflict') from exc


if __name__=='__main__':
    serve()
