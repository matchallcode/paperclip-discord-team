"""Lease a Discord follow-up to its exact owner turn, never to another process."""
from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3

from sync_legacy import _identity


class Steering:
    def __init__(self,root,message,thread,pin):
        self.root=root
        self.ids=(thread,message)
        self.pin=pin
        self.uri=(root/'discord.sqlite').as_uri()+'?mode=rw'

    def peek(self):
        try:
            with closing(sqlite3.connect(self.uri,uri=True,timeout=.1)) as db:
                # Ignore subsequent input until a definite response arrives.
                row=db.execute("""SELECT message,state,payload FROM team_steer
                    WHERE thread=? AND origin=? AND state IN ('steer','offered','queued')
                    ORDER BY CAST(message AS INTEGER) LIMIT 1""",self.ids).fetchone()
                if not row or row[1]!='steer':
                    return
                db.execute('BEGIN IMMEDIATE')
                turn=db.execute("""SELECT payload FROM team_discussion WHERE thread=? AND message=?
                    AND state='running'""",self.ids).fetchone()
                if not turn:
                    return
                from native_writeback import _config
                card=_config(self.root,'owner-tools.json')
                d,extra=json.loads(turn[0]),json.loads(row[2])
                if card['enabled'] is not True or any(card[k]!=d[k] or extra[k]!=d[k]
                    for k in ('guild','parent','initiator')):
                    return
                dev=d['development']
                if (dev['status']!='executing' or dev['authorization']!='owner-native' or
                        dev['approvedBy']!=card['initiator'] or not re.fullmatch('[0-9]{17,20}',row[0])):
                    return
                for data in (d,extra):
                    local=data['local']
                    if (local['role']!='codex' or local['ownerTools'] is not True or
                         local['pin']!=self.pin or local['alias']!=d['local']['alias'] or
                         'githubReview' in local or data['models']['codex']!=d['models']['codex']):
                        return
                text=extra['local']['prompt']
                cwd=Path(_config(self.root,'projects.json')[d['local']['alias']])
                if (_identity(cwd,self.ids[0],'00000000-0000-0000-0000-000000000000')['pin']!=self.pin
                        or not isinstance(text,str) or not text.strip() or extra['local'].get('uploads')):
                    return
                # Consent may be withdrawn by stop between polling and BEGIN.
                if db.execute("""UPDATE team_steer SET state='offered'
                    WHERE thread=? AND origin=? AND message=? AND state='steer' AND payload=?""",
                    (*self.ids,row[0],row[2])).rowcount:
                    db.commit()
                    return {'id':row[0],'text':text}
        except (sqlite3.Error,ValueError,KeyError,TypeError,OSError):
            return

    def ack(self,message,status):
        if status not in ('sent','rejected'):
            return
        try:
            with closing(sqlite3.connect(self.uri,uri=True,timeout=.5)) as db:
                db.execute("""UPDATE team_steer SET state=?
                    WHERE thread=? AND origin=? AND message=? AND state='offered'""",
                    ('sent' if status=='sent' else 'queued',*self.ids,message))
                db.commit()
        except sqlite3.Error:
            # Unconfirmed delivery is quarantined by drain(). Never retry sent input.
            pass
