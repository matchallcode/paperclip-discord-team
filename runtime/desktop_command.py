"""Cancel only our own foreground run_command group, never process-name matches."""
from contextlib import closing, suppress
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


def _running(sid, marker, cwd):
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
        return bool(row and _identity(cwd,row[0],sid)['pin']==row[1])
    except (OSError,sqlite3.Error,TypeError,ValueError):
        return False


def hook(data,sid,marker):
    """Called after validating the GUI transcript, root conversation and turn."""
    call = data.get('toolCall') or {}
    if data.get('hookEventName')!='PreToolUse' or call.get('name')!='run_command':
        return
    args = call.get('args') or {}
    cmd = args.get('CommandLine')
    if not isinstance(cmd,str) or not cmd.strip() or args.get('IsDaemon'):
        return
    cwd = Path(data.get('cwd',''))
    if args.get("Cwd") and Path(args["Cwd"]) != cwd:
        return
    if not _running(sid,marker,cwd):
        return
    wrapper = shlex.join([sys.executable,'-I','-B',str(Path(__file__).resolve()),sid,marker,cmd])
    # Keep all native policy, waits and redirections. Never request auto-approval.
    return {'overwrite':{'CommandLine':wrapper}}


def _terminate(child):
    # Keep the leader unreaped during escalation to prevent PID reuse.
    with suppress(ProcessLookupError):
        os.killpg(child.pid,signal.SIGTERM)
    time.sleep(.4)
    with suppress(ProcessLookupError):
        os.killpg(child.pid,signal.SIGKILL)
    return child.wait()


def run(sid,marker,cmd):
    if not _running(sid,marker,Path.cwd()):
        return 125
    interrupted = False
    def stop(*_):
        nonlocal interrupted
        interrupted = True
    previous = {s:signal.signal(s,stop) for s in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT)}
    try:
        started = time.time_ns()//1000000
        child = subprocess.Popen(['/bin/zsh','-c',cmd],start_new_session=True)
        active = dt._receipt(sid,marker).with_suffix(f'.{child.pid}.active')
        try:
            _private_dir(active.parent)
            _save(active.parent,active.name,json.dumps(dict(pid=child.pid,startedAt=started)))
            while child.poll() is None:
                if interrupted or dt._requested(sid,marker):
                    code = _terminate(child)
                    path = dt._receipt(sid,marker).with_suffix('.interrupted')
                    _private_dir(path.parent)
                    _save(path.parent,path.name,json.dumps(dict(pid=child.pid,exitCode=code,
                          startedAt=started,endedAt=time.time_ns()//1000000)))
                    return 130
                time.sleep(.2)
            return child.returncode if child.returncode>=0 else 128-child.returncode
        finally:
            if child.returncode is None:
                _terminate(child)
            active.unlink(missing_ok=True)
    finally:
        for sig,handler in previous.items():
            signal.signal(sig,handler)


if __name__ == '__main__':
    sys.exit(run(*sys.argv[1:]) if len(sys.argv)==4 else 125)
