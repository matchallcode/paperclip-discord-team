"""Two local author sessions. Neither CLI is launched in an editable checkout."""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import uuid

import agy_native
import codex_native
from execute import Stop, SENSITIVE, check, choice_args
from handoff import _private_dir, write_handoff


def _location(folder, role):
    path = Path(folder).absolute()
    check(path.resolve() == path and role in ('codex', 'antigravity'), 'author_scope')
    for part in (path, path/'native', path/'native'/role):
        _private_dir(part)
    return part


def _pin(cwd):
    st = cwd.lstat()
    check(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o277,
          'author_workspace')
    return [str(cwd), st.st_dev, st.st_ino]


def _session(directory):
    try:
        fd = os.open(directory/'session.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd) as f:
        st = os.fstat(fd)
        check(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1 and st.st_size < 4096
              and not st.st_mode & 0o077, 'author_session')
        record = json.load(f)
    sid = record['id']
    check(str(uuid.UUID(sid)) == sid and record['pin'] == _pin(directory/'workspace'), 'author_session')
    return sid


def sessions(folder):
    result = {}
    for role in ('codex', 'antigravity'):
        if (Path(folder)/'native'/role/'session.json').exists():
            result[role] = _session(_location(folder, role))
    return result


def _deny(_):
    raise Stop('author_tool_denied')


def ask(role, prompt, choice, folder):
    """Resume the same role across batches, peer reviews and scoped repairs."""
    check(isinstance(choice, dict), 'invalid_model')
    choice_args(role, choice)
    directory = _location(folder, role)
    fd = os.open(directory/'lock', os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop('author_busy') from None
        cwd = directory/'workspace'
        cwd.mkdir(mode=0o500, exist_ok=True)
        before = _pin(cwd)
        old = _session(directory)
        run = codex_native.run if role == 'codex' else agy_native.run
        # Checkpoint the upstream ID after scope validation, before sending the
        # first prompt. A dropped first reply must not spawn a new author.
        def pin(sid):
            check(isinstance(sid, str) and str(uuid.UUID(sid)) == sid and _pin(cwd) == before,
                  'author_session')
            current = _session(directory)
            if current is None:
                check(old is None, 'author_session')
                with tempfile.NamedTemporaryFile('w', dir=directory, delete=False) as temp:
                    json.dump(dict(id=sid, pin=before), temp)
                    temp.flush()
                    os.fsync(temp.fileno())
                os.replace(temp.name, directory/'session.json')
            else:
                check(current == sid and (not old or old == sid), 'author_session')

        task = Path(folder)
        def handoff(sid):
            if (re.fullmatch('[0-9]{17,20}', task.name) and task.parent.name == '.authors'
                    and task.parent.parent.name == 'projects'):
                write_handoff(task.resolve().parents[2], cwd, role, sid, '', '', '', task.name, team=True)

        def created(sid):
            pin(sid)
            handoff(sid)

        try:
            sid, text = run(cwd, prompt, choice, old, _deny, read_only=True,
                            **({} if old else {'on_created': created}))
        except (OSError, RuntimeError, ValueError, KeyError) as exc:
            raise Stop(role+'_native_failed') from exc
        # Also validate the returned identity, and regenerate local launchers
        # on resume (e.g. if interrupted between checkpoint and handoff).
        saved = _session(directory)
        pin(sid)
        if old or not saved:
            handoff(sid)
        # This is a private local transport. Keep complete JSON for four
        # assigned files; the existing per-file and content guards still run.
        check(isinstance(text, str) and text and len(text.encode()) <= 1024 * 1024 and
              not SENSITIVE.search(text), role+'_invalid_response')
        return text
