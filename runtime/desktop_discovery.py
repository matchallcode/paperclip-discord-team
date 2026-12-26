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
