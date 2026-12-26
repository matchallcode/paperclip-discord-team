"""Offline replay of official app-server v2 approval messages."""
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from codex_native import _review, _server

CMD = 'item/commandExecution/requestApproval'
PATCH = 'item/fileChange/requestApproval'
SID = 'aaaa0000-bbbb-cccc-dddd-eeeeeeeeeeee'


class NativeApproval(unittest.TestCase):
    def setUp(self):
        wd = tempfile.TemporaryDirectory()
        self.addCleanup(wd.cleanup)
        self.root = Path(wd.name).resolve()
        self.command = dict(command="/bin/zsh -lc 'python3 -B -m unittest'",cwd=str(self.root))
        self.requests = []

    def approve(self, req):
        self.requests.append(req)
        return True

    def test_command_scope(self):
        for option in [dict(reason='retry'),dict(approvalId='retry'),dict(environmentId='other'),
                       dict(kind='writeStdin'),dict(networkApprovalContext={}),dict(cwd='/'),
                       dict(command='a\nb'),dict(command='a'*1201),dict(command='a\u202eb')]:
            self.assertFalse(_review(self.root,CMD,self.command | option,None,self.approve))
        self.assertEqual(self.requests,[])
        self.assertFalse(_review(self.root,CMD,self.command,None,lambda request:1))

    def test_patch_scope(self):
        source = dict(path=str(self.root/'sample'),kind={'type':'add'},diff='not-exposed')
        link = self.root/'link'
        link.symlink_to(self.root.parent)
        for change in [dict(path='/tmp/elsewhere'),dict(path='link/file'),
                       dict(kind={'type':'update','move_path':'../other'})]:
            self.assertFalse(_review(self.root,PATCH,{},[source | change],self.approve))
        self.assertFalse(_review(self.root,PATCH,{'grantRoot':'/'},[source],self.approve))
        self.assertTrue(_review(self.root,PATCH,{},[source],self.approve))
        self.assertEqual(len(self.requests),1)
        detail = self.requests[0]['detail']
        self.assertRegex(detail,r'^add "sample" · SHA256 [a-f0-9]{64}$')
        self.assertNotIn('not-exposed',detail)

    def replay(self, session=None, allow=True, cross=False, elevated=False, network=False):
        scope = dict(threadId=SID,turnId='t')
        params = dict(**scope,**self.command,itemId='i')
        if cross:
            params['turnId'] = 'else'
        msgs = [
            dict(id=1,result={}),
            dict(id=2,result=dict(thread={'id':SID},cwd=str(self.root),
                                   approvalPolicy='on-request' if network else 'untrusted',approvalsReviewer='user',
                                   sandbox=dict(type='workspaceWrite',networkAccess=elevated))),
            dict(id=3,result=dict(turn={'id':'t'})),
            dict(id=101,method=CMD,params=params),
            dict(method='item/completed',params=dict(**scope,item=dict(type='agentMessage',text='OK'))),
            dict(method='turn/completed',params=dict(**scope,turn=dict(id='t',status='completed'))),
        ]
        proc = SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
            (json.dumps(m)+'\n').encode() for m in msgs)))
        result = _server(proc,self.root,'test','model','medium',session,lambda e:None,
                         self.approve if allow else lambda r:False,network=network)
        return result,[json.loads(line) for line in proc.stdin.getvalue().splitlines()]

    def test_resume_and_once(self):
        result, sent = self.replay(SID)
        self.assertEqual(result,(SID,'OK'))
        self.assertEqual(sent[2]['method'],'thread/resume')
        self.assertEqual(sent[2]['params']['threadId'],SID)
        self.assertEqual(sent[-1]['result'],{'decision':'accept'})
        self.assertEqual(self.requests,[{'kind':'command','detail':self.command['command']}])

    def test_denied_or_mismatched(self):
        for options in [dict(allow=False),dict(cross=True)]:
            result, sent = self.replay(**options)
            self.assertEqual(sent[-1]['result'],{'decision':'cancel'})
            self.assertEqual(result[0],SID)
            self.assertIn('未获批准',result[1])
        with self.assertRaises(RuntimeError):
            self.replay(elevated=True)
        self.assertEqual(self.requests,[])

    def test_owner_workspace_uses_server_network_and_verifies_returned_boundary(self):
        for sid in (None, SID):
            with self.subTest(sid=sid):
                _, sent = self.replay(sid,elevated=True,network=True)
                req = sent[2]['params']
                self.assertEqual(req['sandbox'],'workspace-write')
                self.assertEqual(req['approvalPolicy'],'on-request')
                self.assertTrue(req['config']['sandbox_workspace_write']['network_access'])
                self.assertEqual(req['config']['web_search'],'live')
                self.assertEqual(sent[-1]['result'],{'decision':'accept'})
                with self.assertRaisesRegex(RuntimeError,'codex_scope_mismatch'):
                    self.replay(sid,elevated=False,network=True)

    def test_never_implicitly_grant_network_to_team_or_unattended_exec(self):
        from codex_native import run
        for options in (dict(network=True,read_only=True,permission=self.approve),
                        dict(network=True),dict(network=1,permission=self.approve)):
            with self.assertRaisesRegex(ValueError,'codex_network_scope'):
                run(self.root,'hi',{},None,None,**options)
        self.assertFalse(self.requests)

    def test_ephemeral_requires_read_only_fresh_thread_and_confirmation(self):
        from codex_native import run
        for session,read_only in ((None,False),(SID,True)):
            with self.assertRaisesRegex(ValueError,'codex_ephemeral_scope'):
                run(self.root,'test',{},session,None,read_only=read_only,ephemeral=True)
        for fields in ({},{'ephemeral':False}):
            messages=[dict(id=1,result={}),dict(id=2,result=dict(thread=dict(id=SID,**fields),
                cwd=str(self.root),approvalPolicy='never',approvalsReviewer='user',
                model='model',sandbox=dict(type='readOnly',networkAccess=False)))]
            proc=SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
                (json.dumps(m)+'\n').encode() for m in messages)))
            with self.assertRaisesRegex(RuntimeError,'codex_persistence_mismatch'):
                _server(proc,self.root,'diff','model','medium',None,None,None,read_only=True,ephemeral=True)
            sent=[json.loads(line) for line in proc.stdin.getvalue().splitlines()]
            self.assertEqual(sent[-1]['method'],'thread/start')
            self.assertIs(sent[-1]['params']['ephemeral'],True)

    def test_locked_owner_inherits_via_ephemeral_fork_only(self):
        fork='bbbb0000-bbbb-cccc-dddd-eeeeeeeeeeee'
        scope=dict(threadId=fork,turnId='t')
        for ephemeral in (True,False):
            messages=[
                dict(id=1,result={}),dict(id=2,error=dict(message='already has an active writer')),
                dict(id=4,result=dict(thread=dict(id=SID,cwd=str(self.root)))),
                dict(id=5,result=dict(thread=dict(id=fork,ephemeral=ephemeral),cwd=str(self.root),
                     approvalPolicy='never',approvalsReviewer='user',sandbox=dict(type='dangerFullAccess'))),
                dict(id=3,result=dict(turn={'id':'t'})),
                dict(method='item/completed',params=dict(**scope,item=dict(type='agentMessage',text='OK'))),
                dict(method='turn/completed',params=dict(**scope,turn=dict(id='t',status='completed')))]
            proc=SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
                (json.dumps(m)+'\n').encode() for m in messages)))
            def run():
                def event(_):pass
                event.pending_reference=lambda sid:'pending-'+sid+'.jsonl'
                return _server(proc,self.root,'Use your native Mac tools directly\nquestion','model','medium',SID,event,
                               self.approve,network=True,owner_tools=True)
            if ephemeral:
                self.assertEqual(run(),(SID,'OK'))
                self.assertIn(('pending-'+SID+'.jsonl').encode(),proc.stdin.getvalue())
                self.assertNotIn(('pending-'+fork+'.jsonl').encode(),proc.stdin.getvalue())
            else:
                with self.assertRaisesRegex(RuntimeError,'persistence_mismatch'):
                    run()
            self.assertEqual(proc.stdin.getvalue().count(b'turn/start'),int(ephemeral))
