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

    def replay(self, session=None, allow=True, cross=False, elevated=False):
        scope = dict(threadId=SID,turnId='t')
        params = dict(**scope,**self.command,itemId='i')
        if cross:
            params['turnId'] = 'else'
        msgs = [
            dict(id=1,result={}),
            dict(id=2,result=dict(thread={'id':SID},cwd=str(self.root),
                                   approvalPolicy='untrusted',approvalsReviewer='user',
                                   sandbox=dict(type='workspaceWrite',networkAccess=elevated))),
            dict(id=3,result=dict(turn={'id':'t'})),
            dict(id=101,method=CMD,params=params),
            dict(method='item/completed',params=dict(**scope,item=dict(type='agentMessage',text='OK'))),
            dict(method='turn/completed',params=dict(**scope,turn=dict(id='t',status='completed'))),
        ]
        proc = SimpleNamespace(stdin=io.BytesIO(),stdout=io.BytesIO(b''.join(
            (json.dumps(m)+'\n').encode() for m in msgs)))
        result = _server(proc,self.root,'test','model','medium',session,lambda e:None,
                         self.approve if allow else lambda r:False)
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
