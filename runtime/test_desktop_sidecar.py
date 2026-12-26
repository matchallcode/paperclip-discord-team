import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
import desktop_sidecar as sc
import sync_legacy as sl
from agy_native import AgyError

SID='00000000-0000-4000-8000-000000000003'
THREAD='1000000000000000002'

class Sidecar(TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.project=self.root/'project name'
        self.project.mkdir()
        self.pin=sl._identity(self.project,THREAD,SID)['pin']
        self.metadata={'ok':True,'data':{'response':{'conversationMetadata':{'metadata':{
            'workspaces':[{'workspaceFolderAbsoluteUri':self.project.as_uri()}]}}}}}

    def test_desktop_route_scoped_to_project(self):
        with patch.object(sc,'call',return_value=self.metadata):
            with self.assertRaisesRegex(AgyError,'project_mismatch'):
                sc.attach(self.root,self.root,THREAD,self.pin,SID)
            for _ in range(2):
                sc.attach(self.root,self.project,THREAD,self.pin,SID)
            self.assertEqual(sl.binding(self.root,self.project,THREAD,SID),(SID,True))
            with self.assertRaisesRegex(AgyError,'binding_conflict'):
                sc.attach(self.root,self.project,THREAD,self.pin,SID[:-1]+'4')

    def test_config_mode_and_pin(self):
        cfg=self.root/'desktop-projects.json'
        cfg.write_text(json.dumps({'demo':{'pin':self.pin,'session':SID}}))
        local={'alias':'demo','pin':self.pin}
        cfg.chmod(0o644)
        with self.assertRaises(PermissionError):sc.selected(self.root,local)
        cfg.chmod(0o600)
        self.assertEqual(sc.selected(self.root,local),SID)
        with self.assertRaises(ValueError):sc.selected(self.root,dict(local,pin='changed'))

    def test_delivery_failure_never_replays(self):
        with patch.object(sc,'call',side_effect=[self.metadata,TimeoutError()]) as api, \
                patch('desktop_transcript.cursor',return_value=0):
            with self.assertRaisesRegex(AgyError,'delivery_unverified'):
                sc.turn(self.project,SID,'hello','model',None)
            self.assertEqual(api.call_count,2)

    def test_only_known_commands(self):
        with self.assertRaises(ValueError):sc.dispatch({'op':'arbitrary','sid':SID})
        with self.assertRaises(ValueError):sc.dispatch({'op':'send','sid':'not-an-id'})

    def test_distinguish_missing_from_unavailable(self):
        with patch.object(sc.subprocess,'run') as run:
            run.return_value.returncode=1
            run.return_value.stderr=b''
            for err,expected in [('conversation not found','conversation_missing'),
                                 ('ANTIGRAVITY_LS_ADDRESS is not set','agentapi_failed'),
                                 ('Unavailable','agentapi_failed')]:
                run.return_value.stdout=json.dumps({'error':err})
                self.assertEqual(sc.dispatch(dict(op='metadata',sid=SID))['error'],expected)
