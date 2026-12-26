"""No credentials or model calls. Exercise the persistent team author contract."""
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
import tempfile

import team_native as native
from execute import Stop

CX = dict(model='gpt-6.3-astra', effort='medium')
AG = dict(model='gemini-4-neon', effort='xhigh')
FIRST = '00000000-0000-4000-8000-000000000001'
SECOND = '00000000-0000-4000-8000-000000000002'


def fake(messages):
    return SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
        json.dumps(dict(jsonrpc='2.0', **m)).encode()+b'\n' for m in messages)))


class TeamNative(TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.folder=self.root/'projects'/'.authors'/'1000000000000000001'
        self.folder.parent.mkdir(parents=True)

    def test_resume_both_roles_and_handoff_without_copying_prompt(self):
        self.assertEqual(native.sessions(self.folder),{})
        for role, client, choice, expected in [
                ('codex',native.codex_native,CX,FIRST),
                ('antigravity',native.agy_native,AG,SECOND)]:
            with patch.object(client,'run',return_value=(expected,'result-private')) as run:
                for session in (None,expected):
                    result=native.ask(role,'prompt-private',choice,self.folder)
                    self.assertEqual(result,'result-private')
                    self.assertEqual(run.call_args.args[3],session)
                    self.assertTrue(run.call_args.kwargs['read_only'])
                    cwd=run.call_args.args[0]
                    self.assertEqual(cwd,self.folder/'native'/role/'workspace')
                    self.assertEqual(cwd.stat().st_mode&0o777,0o500)
        self.assertEqual(native.sessions(self.folder),dict(codex=FIRST,antigravity=SECOND))
        files=self.root/'handoffs'/self.folder.name
        self.assertFalse((files/'antigravity-bind.command').exists())
        for f in files.iterdir():
            doc=f.read_text()
            self.assertNotIn('result-private',doc)
            self.assertNotIn('prompt-private',doc)
        self.assertIn('--sandbox read-only',(files/'codex-resume.command').read_text())
        self.assertIn('--mode plan',(files/'antigravity-resume.command').read_text())

    def test_fail_closed_when_session_or_directory_changes(self):
        with patch.object(native.codex_native,'run',side_effect=[(FIRST,'ok'),(SECOND,'no')]) as run:
            native.ask('codex','question',CX,self.folder)
            with self.assertRaisesRegex(Stop,'author_session'):
                native.ask('codex','question',CX,self.folder)
            cwd=run.call_args.args[0]
            cwd.rename(cwd.with_name('old'))
            cwd.mkdir(mode=0o500)
            with self.assertRaisesRegex(Stop,'author_session'):
                native.ask('codex','question',CX,self.folder)
            self.assertEqual(run.call_count,2)

    def test_unapproved_model_and_role_rejected(self):
        with patch.object(native.codex_native,'run') as run:
            for role, choice in [('codex',None),('codex',AG),('unknown',CX)]:
                with self.assertRaises(Stop):
                    native.ask(role,'prompt',choice,self.folder)
            run.assert_not_called()

    def test_server_requires_matching_read_only_scope(self):
        info=dict(thread={'id':FIRST},cwd=str(self.root),approvalPolicy='never',
                  approvalsReviewer='user',model=CX['model'],sandbox=dict(type='readOnly',networkAccess=False))
        for override in ({'model':'other'},{'sandbox':dict(type='workspaceWrite',networkAccess=False)},
                         {'sandbox':dict(type='readOnly',networkAccess=True)}):
            proc=fake([dict(id=1,result={}),dict(id=2,result=info|override)])
            with self.assertRaisesRegex(RuntimeError,'codex_scope_mismatch'):
                native.codex_native._server(proc,self.root,'prompt',CX['model'],CX['effort'],
                                            FIRST,native._deny,None,read_only=True)
            self.assertNotIn(b'turn/start',proc.stdin.getvalue())

    def test_acp_rejects_tools(self):
        proc=fake([dict(id=1,result=dict(protocolVersion=1)),
                   dict(id=2,result=dict(sessionId=SECOND,modes=dict(availableModes=[dict(id='plan')]),
                                        models=dict(availableModels=[dict(modelId='gemini-4-neon-xhigh')]))),
                   dict(id=3,result={}),dict(id=4,result={}),
                   dict(method='session/update',params=dict(sessionId=SECOND,update=dict(
                       sessionUpdate='tool_call',toolCallId='x',name='run_command')))])
        client=native.agy_native._ACP(proc,self.root,None,native._deny,None)
        with self.assertRaisesRegex(Stop,'author_tool_denied'):
            client.turn('gemini-4-neon-xhigh','prompt',read_only=True)
        self.assertEqual(json.loads(proc.stdin.getvalue().splitlines()[2])['params']['modeId'],'plan')
