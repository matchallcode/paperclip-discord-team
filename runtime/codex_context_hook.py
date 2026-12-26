"""Codex UserPromptSubmit. Supply references without opening a second writer."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys

from codex_native import _uuid
from desktop_sidecar import private
import native_sync as sync
import native_writeback as wb
from sync_legacy import _directory, _save


def _pending(scope, sid, cwd, threads=None):
    # Use the approved bridge ledger, never enumerate arbitrary handoff files.
    uri = (sync.ROOT/'discord.sqlite').as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True, timeout=.4)) as db:
        rows = db.execute("""SELECT thread,message,payload FROM team_discussion
          WHERE state='done' AND json_extract(payload,'$.development.result.session')=?
          AND json_extract(payload,'$.development.result.events.fork')=1
          AND json_extract(payload,'$.guild')=? AND json_extract(payload,'$.parent')=?
          AND json_extract(payload,'$.initiator')=? ORDER BY at,rowid""", (sid,*scope))
        for thread, msg, payload in rows:
            if not all(isinstance(x,str) and re.fullmatch('[0-9]{17,20}', x) for x in (msg,thread)):
                continue
            try:
                d=json.loads(payload)
                if wb._scope(sync.ROOT, thread, d) != (cwd,sid):
                    continue
                if threads is not None:
                    # Keep the scope after the final ACK so we can retire its index.
                    threads.add(thread)
                target = _directory(sync.ROOT, thread)
                receipt = target / ('codex-fork-'+msg+'.json')
                path = receipt.with_suffix('.txt')
                try:
                    status=sync._json(receipt)['status']
                except FileNotFoundError:
                    status='pending'
                if status not in ('busy','unavailable','pending'):
                    continue
                # Index a newly delivered result independently of retry order.
                # Never mutate a delivery receipt or call the model here.
                if not path.exists():
                    answer,reason=wb._report(cwd,d['development']['result']['delivered'].get('answer'))
                    if reason:continue
                    _save(target,path.name,answer)
                private(path, stat.S_ISREG)
                if path.stat().st_size:
                    yield thread, path
            except (ValueError, KeyError, TypeError, OSError):
                continue


def refresh_index(scope,thread,sid,cwd,pending=None):
    """Keep a stable, private pointer for already-open clients without hook reload."""
    if pending is None:
        pending=list(_pending(scope,sid,cwd))
    if any(t!=thread for t,_ in pending) or sync.owner()!=scope:
        return
    target=_directory(sync.ROOT,thread)
    path=target/('pending-'+_uuid(sid)+'.jsonl')
    body=''.join(json.dumps({'result':str(report)})+'\n' for _,report in pending)
    if path.exists():
        private(path,stat.S_ISREG)
        if path.read_bytes()!=body.encode():
            _save(target,path.name,body)
    elif body:
        _save(target,path.name,body)
    return path if body else None


def context(data):
    if data.get('hook_event_name') != 'UserPromptSubmit':
        return
    sid = _uuid(data['session_id'])
    scope = sync.owner()
    if not scope:
        return
    cwd = Path(data['cwd'])
    if not cwd.is_absolute() or str(cwd) != data['cwd']:
        return
    matches = [p for p in sync.pairs(scope) if p[3]['codex']==sid and p[1]==cwd]
    threads = {p[0] for p in matches}
    pending = list(_pending(scope,sid,cwd,threads))
    if len(threads) != 1 or len(matches)>1 or sync.owner()!=scope:
        return
    target = _directory(sync.ROOT, threads.pop())
    refs = []
    if matches:
        delivery = sync._discord_snapshot(scope,matches[0],'antigravity')
        if delivery:
            refs.append(sync._reference(delivery,'Antigravity Discord'))
        history = target / (matches[0][4]+'-antigravity.jsonl')
        if history.exists():
            private(history,stat.S_ISREG)
            if history.stat().st_size:
                refs.append(sync._reference(history,'Antigravity'))
    path=refresh_index(scope,target.name,sid,cwd,pending)
    if path:
        refs.append(sync._reference(path,'pending Discord replies (local result file paths)'))
    if refs:
        return {'hookSpecificOutput':{'hookEventName':'UserPromptSubmit','additionalContext':'\n'.join(refs)}}


if __name__=='__main__':
    os.umask(0o077)
    try:
        result = context(json.load(sys.stdin))
        if result:
            print(json.dumps(result))
    except Exception:
        # An unavailable bridge must never block an unrelated desktop prompt.
        pass
