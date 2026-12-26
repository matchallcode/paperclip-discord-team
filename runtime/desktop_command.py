"""Cancel only the run_command process group started by a registered owner turn."""
from contextlib import closing
import json
import os
from pathlib import Path
import shlex
import signal
import sqlite3
import subprocess
import sys
import time

if __name__ == '__main__':
    # Isolated Python ignores the repository's PYTHONPATH, site and cwd.
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import desktop_transcript as dt
from handoff import _private_dir
from sync_legacy import _identity, _save


def _registration(sid, marker):
    if not dt._valid_id(sid) or not dt._MARKER.fullmatch(marker):
        return False
    try:
        with closing(sqlite3.connect(dt._DB.as_uri()+'?mode=ro', uri=True, timeout=.5)) as db:
            row = db.execute("""
                SELECT thread, json_extract(payload,'$.local.pin') FROM team_discussion
                WHERE state='running' AND json_valid(payload)
                AND json_extract(payload,'$.development.desktop.sid')=?
                AND json_extract(payload,'$.development.desktop.marker')=?
                AND json_extract(payload,'$.development.status')='executing'
                AND json_extract(payload,'$.development.authorization')='owner-native'
                AND json_extract(payload,'$.development.approvedBy')=json_extract(payload,'$.initiator')
                AND json_extract(payload,'$.local.role')='antigravity'
                AND json_extract(payload,'$.local.ownerTools')=1 LIMIT 1
            """, (sid,marker)).fetchone()
        return row
    except sqlite3.Error:
        return None


def _running(sid,marker,cwd,registration=None):
    try:
        row = registration or _registration(sid,marker)
        # Hooks may report a nested working directory rather than the project.
        # Match the pinned inode of a real ancestor, never a string prefix.
        return bool(row and cwd.resolve(strict=True)==cwd and cwd.is_dir() and
                    any(_identity(parent,row[0],sid)['pin']==row[1]
                        for parent in (cwd,*cwd.parents)))
    except (OSError,sqlite3.Error,TypeError,ValueError):
        return False


def hook(data,sid,marker):
    """Called after validating the GUI transcript, root conversation and turn."""
    call = data.get('toolCall') or {}
    if data.get('hookEventName')!='PreToolUse' or call.get('name')!='run_command':
        return
    args = call.get('args') or {}
    cmd = args.get('CommandLine')
    if not isinstance(cmd,str) or not cmd.strip() or type(args.get('IsDaemon',False)) is not bool:
        return
    try:
        base = Path(data.get('cwd',''))
        registration = _registration(sid,marker)
        if not registration or not base.is_absolute() or not _running(sid,marker,base,registration):
            return
        target = (base / (args.get('Cwd') or '.')).resolve(strict=True)
        if not target.is_dir() or (target!=base and not _running(sid,marker,target,registration)):
            return
        pin = _identity(target,registration[0],sid)['pin']
    except (OSError,ValueError,TypeError,RuntimeError):
        return
    wrapper = shlex.join([sys.executable,'-I','-B',str(Path(__file__).resolve()),sid,marker,pin,cmd])
    # Keep all native policy, waits and redirections. Never request auto-approval.
    return {'overwrite':{'CommandLine':wrapper}}


def _signal_group(child,sig):
    try:
        os.killpg(child.pid,sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        # Darwin reports EPERM for a group containing only a zombie. Never
        # ignore a denied signal if our own group leader is still alive.
        if not os.waitid(os.P_PID,child.pid,os.WEXITED|os.WNOHANG|os.WNOWAIT):
            raise


def _terminate(child):
    # Keep the leader unreaped during escalation to prevent PID reuse even
    # if the parent exits on TERM but a descendant ignores it.
    _signal_group(child,signal.SIGTERM)
    time.sleep(.4)
    _signal_group(child,signal.SIGKILL)
    return child.wait()


def _finished(sid,marker):
    # Successful turns can leave user-requested development servers running.
    # Unregister those groups without killing them or polling SQLite forever.
    try:
        with closing(sqlite3.connect(dt._DB.as_uri()+'?mode=ro',uri=True,timeout=.5)) as db:
            return db.execute("""
                SELECT 1 FROM team_discussion WHERE state='done' AND json_valid(payload)
                AND json_extract(payload,'$.development.desktop.sid')=?
                AND json_extract(payload,'$.development.desktop.marker')=? LIMIT 1
            """,(sid,marker)).fetchone() is not None
    except sqlite3.Error:
        return False


def _group_live(pid):
    # The unreaped leader pins the PGID but is itself a zombie.
    try:
        rows = subprocess.check_output(['/bin/ps','-axo','pgid=,state='],timeout=2)
    except (OSError,subprocess.SubprocessError):
        # A transient inspection failure must not terminate a service. Keep
        # ownership and retry until the turn concludes or a stop is requested.
        return True
    group = str(pid).encode()
    for line in rows.splitlines():
        fields = line.split()
        if len(fields)>=2 and fields[0]==group and not fields[1].startswith(b'Z'):
            return True
    return False


def run(sid,marker,pin,cmd):
    # Only the supervisor owns/reaps zsh. A shell that launches "cmd &" can
    # return immediately without losing the ability to cancel its group.
    r,w = os.pipe()
    try:
        try:
            watcher = subprocess.Popen([sys.executable,'-I','-B',str(Path(__file__).resolve()),
                                        sid,marker,pin,cmd,str(w)],pass_fds=(w,),start_new_session=True)
        finally:
            os.close(w)
        def forward(sig,*_):
            watcher.send_signal(sig)
        previous = {s:signal.signal(s,forward) for s in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT)}
        try:
            status = os.read(r,1)
            if status:
                return status[0]
            code = watcher.wait()
            return code if code>=0 else 128-code
        finally:
            for sig,handler in previous.items():
                signal.signal(sig,handler)
    finally:
        os.close(r)


def _supervise(sid,marker,pin,cmd,report):
    os.set_inheritable(report,False)
    cwd = Path.cwd()
    registration = _registration(sid,marker)
    if (not registration or not _running(sid,marker,cwd,registration)
            or _identity(cwd,registration[0],sid)['pin']!=pin):
        return 125
    interrupted = False
    def stop(*_):
        nonlocal interrupted
        interrupted = True
    previous = {s:signal.signal(s,stop) for s in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT)}
    try:
        started = time.time_ns()//1000000
        from dev_env import environment
        # Keep the App's existing environment and extra absolute tool paths.
        env = environment(cwd)
        env['PATH'] = os.pathsep.join(dict.fromkeys(
            p for p in (env['PATH']+os.pathsep+os.getenv('PATH','')).split(os.pathsep) if p.startswith('/')))
        child = subprocess.Popen(['/bin/zsh','-c',cmd],start_new_session=True,env={**os.environ,**env})
        active = dt._receipt(sid,marker).with_suffix(f'.{child.pid}.active')
        try:
            _private_dir(active.parent)
            _save(active.parent,active.name,json.dumps(dict(pid=child.pid,startedAt=started)))
            managed = True
            recheck = time.monotonic()+2
            detached = False
            probe = 0
            while True:
                if time.monotonic()>=probe:
                    exited = os.waitid(os.P_PID,child.pid,os.WEXITED|os.WNOHANG|os.WNOWAIT)
                    if exited:
                        if not managed or not _group_live(child.pid):
                            child.wait()
                            break
                        if not detached:
                            # Do not hold the GUI's pipes open while monitoring.
                            with open(os.devnull,'r+b') as null:
                                for fd in (0,1,2):
                                    os.dup2(null.fileno(),fd)
                            status = exited.si_status if exited.si_code==os.CLD_EXITED else 128+exited.si_status
                            os.write(report,bytes([status]))
                            os.close(report)
                            detached = True
                        probe = time.monotonic()+2
                if interrupted or (managed and dt._requested(sid,marker)):
                    code = _terminate(child)
                    path = dt._receipt(sid,marker).with_suffix('.interrupted')
                    _private_dir(path.parent)
                    _save(path.parent,path.name,json.dumps(dict(pid=child.pid,exitCode=code,
                          startedAt=started,endedAt=time.time_ns()//1000000)))
                    return 130
                if managed and time.monotonic()>=recheck:
                    recheck = time.monotonic()+2
                    if _finished(sid,marker):
                        if detached:
                            return child.wait()
                        managed = False
                        active.unlink(missing_ok=True)
                time.sleep(.2 if managed else 1)
            return child.returncode if child.returncode>=0 else 128-child.returncode
        finally:
            if child.returncode is None:
                _terminate(child)
            active.unlink(missing_ok=True)
    finally:
        for sig,handler in previous.items():
            signal.signal(sig,handler)


if __name__ == '__main__':
    if len(sys.argv)==6:
        sys.exit(_supervise(*sys.argv[1:5],int(sys.argv[5])))
    sys.exit(run(*sys.argv[1:]) if len(sys.argv)==5 else 125)
