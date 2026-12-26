import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import native_writeback as wb


SID='00000000-0000-4000-8000-000000000009'
THREAD='123456789012345678'
MESSAGE='123456789012345679'


class Writeback(TestCase):
    def setUp(self):
        temp=TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name).resolve()
        self.cwd=self.root/'code'
        self.cwd.mkdir()
        self.owner=dict(initiator=THREAD,guild=THREAD,parent=THREAD)
        wb._save(self.root,'owner-tools.json',json.dumps(dict(self.owner,enabled=True)))
        wb._save(self.root,'projects.json',json.dumps(dict(project=str(self.cwd))))
        local=dict(ownerTools=True,alias='project',session=SID,role='codex',
                   pin=wb._identity(self.cwd,THREAD,SID)['pin'])
        result=dict(session=SID,events=dict(fork=1),delivered=dict(answer='done'))
        dev=dict(status='completed',authorization='owner-native',approvedBy=THREAD,result=result)
        self.data=dict(self.owner,local=local,development=dev,sent={'native:codex':True})
        self.db=sqlite3.connect(self.root/'discord.sqlite')
        self.addCleanup(self.db.close)
        self.db.execute('create table team_discussion(message text,thread text,state text,at integer,payload text)')
        self.db.execute("insert into team_discussion values (?,?,'done',0,?)",
                        (MESSAGE,THREAD,json.dumps(self.data)))
        self.db.commit()

    def test_owner_scope(self):
        with patch.object(wb,'inject') as send:
            for change in (dict(initiator=MESSAGE),dict(sent={}),
                           dict(local=dict(self.data['local'],pin='wrong'))):
                self.db.execute('update team_discussion set payload=?',(json.dumps(self.data|change),))
                self.db.commit()
                self.assertEqual(wb.poll(self.root),{})
            send.assert_not_called()

    def test_retry_only_proven_not_sent(self):
        with patch.object(wb,'inject',side_effect=['busy','accepted']) as send:
            self.assertEqual(wb.poll(self.root),{'busy':1})
            self.assertEqual(wb.poll(self.root),{})
            with patch.object(wb.time,'time',return_value=9999999999):
                self.assertEqual(wb.poll(self.root),{'accepted':1})
                self.assertEqual(wb.poll(self.root),{})
            self.assertEqual(send.call_count,2)

    def test_crash_no_replay(self):
        with patch.object(wb,'inject',side_effect=RuntimeError('disconnect')) as send:
            with self.assertRaises(RuntimeError):
                wb.poll(self.root)
            self.assertEqual(wb.poll(self.root),{})
            send.assert_called_once()

    def test_official_rpc_no_model_or_config_overrides(self):
        methods=[]
        def call(method,params,i):
            methods.append(method)
            if method=='thread/inject_items':
                self.assertEqual(params['items'][0]['role'],'assistant')
                return {}
            self.assertEqual(set(params),{'threadId','includeTurns' if i==2 else 'excludeTurns'})
            return dict(thread=dict(id=SID,cwd=str(self.cwd),status=dict(type='idle')),cwd=str(self.cwd))
        with patch.object(wb,'_rpc',side_effect=lambda fn,**kw:fn(call)):
            self.assertEqual(wb.inject(self.cwd,SID,'sample','hello'),'accepted')
        self.assertEqual(methods,['thread/read','thread/resume','thread/inject_items'])

    def test_no_wrong_cwd_or_ambiguous_resend(self):
        def call(method,params,i):
            if i==4:
                raise OSError()
            return dict(thread=dict(id=SID,cwd=str(self.cwd),status=dict(type='idle')),cwd=str(self.cwd))
        with patch.object(wb,'_rpc',side_effect=lambda fn,**kw:fn(call)):
            self.assertEqual(wb.inject(self.root,SID,'sample','hello'),'unavailable')
            self.assertEqual(wb.inject(self.cwd,SID,'sample','hello'),'uncertain')
