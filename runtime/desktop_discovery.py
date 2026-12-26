"""Discover an unbound Antigravity Desktop conversation without reading chats."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from agy_native import AgyError, _valid_id
import desktop_sidecar

_INDEX = Path.home()/'.gemini/antigravity/conversation_summaries.db'


def _candidates(db, uri):
    # agy conversations list does not expose a structured workspace filter.
    # The App index also contains imported CLI rows, children and archived chats.
    rows = db.execute("""
        SELECT conversation_id, workspace_uris, pinned FROM conversation_summaries
        WHERE app_data_dir = 'antigravity' AND source = ''
          AND non_top_level = 0 AND nesting_depth = 0 AND killed = 0
          AND parent_conversation_id = '' AND spawner_conversation_id = ''
          AND battle_id = '' AND workspace_uris != ''
    """)
    for sid, folders, pinned in rows:
        if not _valid_id(sid):
            continue
        try:
            workspaces = json.loads(folders)
        except (TypeError, ValueError):
            continue
        if workspaces not in ([uri], [uri + '/']):
            continue
        # Only the archive flag is needed. Unknown or mixed states are unsafe.
        flags = db.execute(
            'SELECT DISTINCT archived FROM conversations_fts WHERE conversation_id = ?',
            (sid,)).fetchall()
        if flags == [(0,)]:
            yield sid, pinned


def discover(cwd):
    """Call only after checking explicit bindings. Never select by activity time."""
    if cwd.resolve(strict=True) != cwd or not cwd.is_dir():
        raise AgyError('desktop_project_mismatch')
    if not _INDEX.exists():
        return None
    try:
        with closing(sqlite3.connect(_INDEX.as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
            db.execute('BEGIN')
            matches = dict(_candidates(db, cwd.as_uri()))
    except sqlite3.Error as exc:
        raise AgyError('desktop_discovery_unavailable') from exc
    if not matches:
        return None
    if len(matches) > 1:
        matches = {sid: pin for sid, pin in matches.items() if pin == 1}
        if len(matches) != 1:
            raise AgyError('desktop_project_ambiguous')
    sid = next(iter(matches))
    desktop_sidecar.project(sid, cwd)
    return sid


def _deleted(sid):
    # A missing index, failed lookup, stale row or remaining native database
    # is inconclusive. Never relink on an offline client, archive or mismatch.
    try:
        with closing(sqlite3.connect(_INDEX.as_uri()+'?mode=ro',uri=True,timeout=1)) as db:
            if db.execute('SELECT 1 FROM conversation_summaries WHERE conversation_id=?',(sid,)).fetchone():
                return False
            folder=_INDEX.parent/'conversations'
            if not folder.is_dir() or folder.is_symlink():return False
            try:(folder/(sid+'.db')).lstat()
            except FileNotFoundError:return True
    except (OSError,sqlite3.Error):
        pass
    return False


def recover(root,cwd,thread,pin,old,model):
    """Only for an authorized auto-bound desktop under the workspace lock."""
    from sync_legacy import binding,_identity,_save,_directory
    if _identity(cwd,thread,old)['pin']!=pin or binding(root,cwd,thread,old)!=(old,True):
        raise AgyError('desktop_binding_conflict')
    try:
        desktop_sidecar.project(old,cwd)
        return old
    except AgyError as exc:
        if str(exc)!='desktop_conversation_missing' or not _deleted(old):raise
    sid=discover(cwd)
    if not sid:
        from desktop_create import create
        sid=create(cwd,pin,model,replacing=old)
    desktop_sidecar.project(sid,cwd)
    if (sid==old or not _deleted(old) or _identity(cwd,thread,sid)['pin']!=pin
            or binding(root,cwd,thread,old)!=(old,True)):
        raise AgyError('desktop_binding_conflict')
    target=_directory(root,thread)
    name='antigravity-binding.json'
    state=json.loads((target/name).read_bytes())
    _save(target,'antigravity-binding-'+old+'.json',json.dumps(state))
    _save(target,name,json.dumps(dict(state,selected=sid)))
    return sid
