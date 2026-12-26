"""Bootstrap a workspace-scoped App conversation via a one-shot native sidecar."""
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sqlite3
import subprocess
import sys
import time
import uuid

from agy_native import AgyError, _valid_id
from desktop_discovery import _INDEX
from desktop_sidecar import DIRECTORY, private, project
from desktop_transcript import _receipt, _MARKER
from handoff import _private_dir
from sync_legacy import _save

_CONFIG = DIRECTORY.parent.parent/'config.json'
_SCRIPT = Path(__file__).resolve()
_MODEL = re.compile('[a-z0-9.-]{1,112}')


def _check(cwd, pin):
    st = cwd.stat()
    expected = hashlib.sha256('\0'.join([str(cwd),str(st.st_dev),str(st.st_ino)]).encode()).hexdigest()
    if (cwd.resolve(strict=True) != cwd or not cwd.is_dir() or cwd in (Path.home(),Path('/'))
            or expected != pin):
        raise AgyError('desktop_project_mismatch')


def _manifest(cwd):
    return {'command':'/opt/homebrew/bin/python3', 'args':['-B',str(_SCRIPT),'bootstrap'],
            'restart_policy':'never','display_name':'Discord · '+cwd.name,
            'agent_permissions':{'workspace_uris':[cwd.as_uri()]}}


def _read(path):
    private(path,stat.S_ISREG)
    return json.loads(path.read_bytes())


def _enable(folder):
    # Serialize different projects and preserve every unrelated App setting.
    private(DIRECTORY,stat.S_ISDIR)
    with (DIRECTORY/'enable.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        data = _read(_CONFIG)
        entries = data.get('sidecars',{})
        if folder.name in entries:
            if entries[folder.name].get('enabled') is not True:
                raise AgyError('desktop_creation_disabled')
            return
        updated = dict(data,sidecars={**entries,folder.name:{'enabled':True}})
        if _read(_CONFIG) != data:
            raise AgyError('desktop_config_changed')
        _save(_CONFIG.parent,_CONFIG.name,json.dumps(updated,indent=2))


def _sid(result):
    if not isinstance(result,dict) or result.get('error'):
        return None
    for key in ('conversationId','conversation_id','cascadeId','cascade_id'):
        if _valid_id(result.get(key)):
            return result[key]
    return _sid(result.get('response')) or _sid(result.get('data')) or _sid(result.get('conversation'))


def _recover(folder,marker):
    # A timeout may mean agentapi created the conversation before losing its
    # response. Only a matching idle receipt in this dedicated project counts.
    project_id = _read(_CONFIG).get('sidecars',{}).get(folder.name,{}).get('projectId')
    if not _valid_id(project_id):
        raise AgyError('desktop_creation_unverified')
    try:
        with closing(sqlite3.connect(_INDEX.as_uri()+'?mode=ro',uri=True,timeout=1)) as db:
            rows = db.execute('''SELECT conversation_id FROM conversation_summaries
                WHERE project_id=? AND app_data_dir='antigravity'
                AND non_top_level=0 AND nesting_depth=0 AND killed=0''',(project_id,))
            matches = [sid for (sid,) in rows if _valid_id(sid) and _receipt(sid,marker).exists()]
    except sqlite3.Error:
        return None
    return matches[0] if len(matches)==1 else None


def _folder(pin,replacing):
    # A distinct one-shot request per deleted binding. Never recycle started
    # receipts or resend when the native result is ambiguous.
    name='pdt-'+pin[:24]
    if replacing is not None:
        if not _valid_id(replacing):
            raise AgyError('desktop_creation_conflict')
        name+='-'+hashlib.sha256(replacing.encode()).hexdigest()[:16]
    return DIRECTORY.parent/name


def _bootstrap(folder):
    private(folder,stat.S_ISDIR)
    request = _read(folder/'request.json')
    cwd = Path(request['cwd'])
    pin,marker,model = request['pin'],request['marker'],request['model']
    _check(cwd,pin)
    if (folder != _folder(pin,request.get('replacing')) or not _MARKER.fullmatch(marker)
            or not _MODEL.fullmatch(model) or time.time() >= request['expires']
            or _read(folder/'sidecar.json') != _manifest(cwd)):
        return
    # One irreversible send at most, even after an App restart or lost response.
    try:
        (folder/'started').touch(mode=0o600,exist_ok=False)
    except FileExistsError:
        return
    try:
        proc = subprocess.run([str(Path.home()/'.gemini/antigravity/bin/agentapi'),
                               'new-conversation','--model='+model,'--title='+cwd.name,
                               marker+'\nInitialize the project chat. Reply READY only. Do not use tools.'],
                              timeout=45,capture_output=True)
        sid = _sid(json.loads(proc.stdout)) if not proc.returncode else None
    except (OSError,ValueError,subprocess.TimeoutExpired):
        sid = None
    _save(folder,'result.json',json.dumps({'sid':sid}))


def create(cwd,pin,model,*,timeout=120,replacing=None):
    """Run under the workspace lock, only for an authorized, unbound owner turn."""
    _check(cwd,pin)
    if not _MODEL.fullmatch(model):
        raise AgyError('desktop_model')
    folder = _folder(pin,replacing)
    _private_dir(folder)
    request,manifest = folder/'request.json',folder/'sidecar.json'
    if not request.exists():
        if any(folder.iterdir()):
            raise AgyError('desktop_creation_conflict')
        _save(folder,request.name,json.dumps({'cwd':str(cwd),'pin':pin,'model':model,
              'replacing':replacing,'marker':'PDT24-'+uuid.uuid4().hex,'expires':time.time()+timeout}))
    data = _read(request)
    if data.get('replacing')!=replacing or data['pin'] != pin or data['cwd'] != str(cwd) or not _MARKER.fullmatch(data['marker']):
        raise AgyError('desktop_creation_conflict')
    if not manifest.exists():
        _save(folder,manifest.name,json.dumps(_manifest(cwd)))
    if _read(manifest) != _manifest(cwd):
        raise AgyError('desktop_creation_conflict')
    _enable(folder)
    deadline = time.monotonic()+timeout
    while time.monotonic()<deadline:
        if (folder/'result.json').exists():
            sid = _read(folder/'result.json')['sid']
            if not _valid_id(sid):
                sid = _recover(folder,data['marker'])
                if not sid:
                    time.sleep(.5)
                    continue
            receipt = _receipt(sid,data['marker'])
            if receipt.exists():
                if _read(receipt).get('ok') is not True:
                    raise AgyError('desktop_creation_failed')
                _check(cwd,pin)
                project(sid,cwd)
                return sid
        time.sleep(.25)
    raise AgyError('desktop_creation_unverified')


if __name__=='__main__' and sys.argv[1:]==['bootstrap']:
    os.umask(0o077)
    _bootstrap(Path.cwd())
