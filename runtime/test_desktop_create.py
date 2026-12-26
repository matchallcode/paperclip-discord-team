import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import desktop_create as dc
import desktop_transcript as dt
from sync_legacy import _identity, _save

SID='11111111-2222-4333-8444-555555555555'
MODEL='gemini-4-neon-xhigh'


class DesktopCreate(TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name).resolve()
        self.cwd=root/'test workspace'
        self.cwd.mkdir()
        self.config=root/'config.json'
        self.pin=_identity(self.cwd,'0'*17,SID)['pin']
        self.name='pdt-'+self.pin[:24]
        self.folder=root/'sidecars'/self.name
        self.base=self.folder.parent/'pdt-mac'
        self.base.mkdir(parents=True,mode=0o700)
        self.stops=root/'stops'
        self.stops.mkdir(mode=0o700)
        self.enterContext(patch.multiple(dc,DIRECTORY=self.base,_CONFIG=self.config))
        self.enterContext(patch.object(dt,'_STOPS',self.stops))
        self.project=self.enterContext(patch.object(dc,'project'))
        self.run=self.enterContext(patch.object(dc.subprocess,'run'))
        self.run.return_value=subprocess.CompletedProcess([],0,json.dumps({'response':{'conversationId':SID}}))
        self.enterContext(patch.object(dc.time,'sleep',side_effect=self.simulate))
        _save(root,self.config.name,json.dumps({'sidecars':{'old':{'enabled':True}},'plugins':{'a':1}}))

    def simulate(self,_):
        dc._bootstrap(self.folder)
        marker=dc._read(self.folder/'request.json')['marker']
        _save(self.stops,dt._receipt(SID,marker).name,json.dumps({'ok':True}))

    def test_dedicated_private_workspace_and_resume(self):
        self.assertEqual(dc.create(self.cwd,self.pin,MODEL,timeout=1),SID)
        self.assertEqual(dc.create(self.cwd,self.pin,MODEL,timeout=1),SID)
        dc._bootstrap(self.folder)
        self.run.assert_called_once()
        args=self.run.call_args.args[0]
        self.assertEqual(args[1:4],['new-conversation','--model='+MODEL,'--title='+self.cwd.name])
        self.assertTrue(args[-1].startswith('PDT24-'))
        self.assertEqual(self.project.call_count,2)
        self.project.assert_called_with(SID,self.cwd)
        self.assertEqual(dc._read(self.config),{'plugins':{'a':1},'sidecars':{
            'old':{'enabled':True},self.name:{'enabled':True}}})
        setup=dc._read(self.folder/'sidecar.json')
        self.assertEqual(setup['restart_policy'],'never')
        self.assertEqual(setup['agent_permissions'],{'workspace_uris':[self.cwd.as_uri()]})

    def test_disabled_config_is_not_overridden(self):
        _save(self.config.parent,self.config.name,json.dumps({'sidecars':{self.name:{'enabled':False}}}))
        with self.assertRaisesRegex(dc.AgyError,'desktop_creation_disabled'):
            dc.create(self.cwd,self.pin,MODEL)
        self.run.assert_not_called()

    def test_lost_reply_never_creates_a_second_conversation(self):
        self.run.side_effect=subprocess.TimeoutExpired('agentapi',45)
        for _ in range(2):
            with self.assertRaisesRegex(dc.AgyError,'desktop_creation_unverified'):
                dc.create(self.cwd,self.pin,MODEL,timeout=1)
        self.run.assert_called_once()
        self.project.assert_not_called()

    def test_changed_workspace_or_existing_manifest_fails_closed(self):
        with self.assertRaisesRegex(dc.AgyError,'desktop_project_mismatch'):
            dc.create(self.cwd,'0'*64,MODEL)
        self.folder.mkdir(mode=0o700)
        _save(self.folder,'sidecar.json','{}')
        with self.assertRaisesRegex(dc.AgyError,'desktop_creation_conflict'):
            dc.create(self.cwd,self.pin,MODEL)
        self.run.assert_not_called()

    def test_wrong_metadata_rejected(self):
        self.project.side_effect=dc.AgyError('desktop_project_mismatch')
        with self.assertRaisesRegex(dc.AgyError,'desktop_project_mismatch'):
            dc.create(self.cwd,self.pin,MODEL,timeout=1)
        self.run.assert_called_once()

    def test_unsafe_session_id_rejected(self):
        self.run.return_value=subprocess.CompletedProcess([],0,'{"conversationId":"../unsafe"}')
        with self.assertRaisesRegex(dc.AgyError,'desktop_creation_unverified'):
            dc.create(self.cwd,self.pin,MODEL,timeout=1)
        self.project.assert_not_called()

    def test_reject_shared_settings(self):
        os.chmod(self.config,0o644)
        with self.assertRaises(PermissionError):
            dc.create(self.cwd,self.pin,MODEL)
        self.run.assert_not_called()

    def test_lost_response_requires_matching_receipt_inside_dedicated_project(self):
        import sqlite3
        project_id='00000000-0000-4000-8000-000000000002'
        self.run.side_effect=subprocess.TimeoutExpired('agentapi',45)
        _save(self.config.parent,self.config.name,json.dumps({'sidecars':{
              self.name:{'enabled':True,'projectId':project_id}}}))
        index=self.config.parent/'index.db'
        self.enterContext(patch.object(dc,'_INDEX',index))
        db=sqlite3.connect(index)
        self.addCleanup(db.close)
        db.execute('''create table conversation_summaries(conversation_id,project_id,
                    app_data_dir,non_top_level,nesting_depth,killed)''')
        db.executemany("insert into conversation_summaries values(?,?,'antigravity',0,0,0)",
                       [(SID,project_id),(project_id,project_id)])
        db.commit()
        self.assertEqual(dc.create(self.cwd,self.pin,MODEL,timeout=1),SID)
        self.project.assert_called_once_with(SID,self.cwd)
        self.run.assert_called_once()

    def test_replacement_has_independent_idempotent_request(self):
        old='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        self.folder=dc._folder(self.pin,old)
        self.assertNotEqual(self.folder.name,self.name)
        for _ in range(2):
            self.assertEqual(dc.create(self.cwd,self.pin,MODEL,replacing=old,timeout=1),SID)
        self.run.assert_called_once()
