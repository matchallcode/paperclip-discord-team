import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import native_sync as sync

SID='12345678-1111-2222-3333-123456789abc'
SCOPE=('a','b','c')


class NativeSync(TestCase):
    def setUp(self):
        temp=TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path=Path(temp.name).resolve()
        pair=('123456789012345678',self.path,'p',{'antigravity':SID,'codex':'codex'},'tag')
        self.pair=pair
        self.enterContext(patch.multiple(sync,ROOT=self.path,owner=lambda:SCOPE,pairs=lambda _: [pair]))
        (self.path/'workspace-locks').mkdir()
        self.event=dict(conversationId=SID,cwd=str(self.path),transcriptPath=str(sync._path(SID)))

    def test_refresh_large_snapshot_without_rereading_whole_file(self):
        rows=[dict(answer='测试'*200000)]
        args=(self.path,self.path,self.pair[3],'tag','antigravity')
        with patch.object(sync.native_history,'read',return_value=rows):
            path,digest,_,_=sync._refresh(*args)
            self.assertEqual(digest,sync.hashlib.sha256(path.read_bytes()).hexdigest())
            with patch.object(Path,'read_bytes',side_effect=AssertionError),patch.object(sync,'_save') as save:
                self.assertEqual(sync._refresh(*args)[1],digest)
                save.assert_not_called()
            path.chmod(0o644)
            with self.assertRaises(PermissionError):
                sync._refresh(*args)

    def test_no_model_trigger_and_no_duplicate(self):
        with patch.object(sync.native_history,'read',return_value=[dict(answer='visible')]), \
                patch('native_writeback.inject',return_value='accepted') as inject:
            self.assertEqual(sync.poll()['accepted'],1)
            sync.poll()
            inject.assert_called_once()
            for change in [dict(invocationNum=2),dict(rootConversationId='other'),dict(cwd='/')]:
                self.assertIsNone(sync.pre_invocation(self.event|change))
            result=sync.pre_invocation(self.event)
            self.assertNotIn('visible',json.dumps(result))
            self.assertIn('codex.jsonl',str(result))
            self.assertIsNone(sync.pre_invocation(self.event))
            with patch.object(sync.native_history,'read',return_value=[dict(answer='changed')]):
                sync.poll()
            self.assertIn('codex.jsonl',str(sync.pre_invocation(self.event)))

    def test_disabled_and_unknown_ack(self):
        with patch.object(sync,'owner',return_value=None):
            self.assertEqual(sync.poll(),{})
            self.assertIsNone(sync.pre_invocation(self.event))
        with patch.object(sync.native_history,'read',return_value=[dict(answer='a')]), \
                patch('native_writeback.inject',side_effect=TimeoutError) as inject:
            self.assertEqual(sync.poll()['errors'],1)
            self.assertEqual(sync.poll()['uncertain'],1)
            inject.assert_called_once()

    def test_budget_round_robin_and_per_project_receipts(self):
        first=self.pair[0]
        second='123456789012345679'
        other=(second,*self.pair[1:4],'tag2')
        def writeback(root,*,limit,by_thread,sessions):
            self.assertEqual(limit,1)
            by_thread[first]=dict(busy=1)
            return dict(busy=1)
        with patch.object(sync,'pairs',return_value=[other,self.pair]), \
                patch.object(sync.native_history,'read',return_value=[]), \
                patch.object(sync.time,'monotonic',side_effect=[0,0,45,60,61,115]):
            a=sync.poll(writeback)
            self.assertEqual(a['projects'][first]['writeback'],dict(busy=1))
            self.assertEqual(a['projects'][second]['state'],'pending')
            b=sync.poll(writeback)
            self.assertEqual(b['cursor'],second)
            self.assertEqual(b['projects'][first]['lastSuccess'],a['projects'][first]['lastSuccess'])
            self.assertEqual(b['projects'][second]['state'],'ok')
            self.assertFalse(b['running'])

    def test_hard_stop_does_not_starve_other_thread(self):
        second='123456789012345679'
        other=(second,*self.pair[1:4],'tag2')
        with patch.object(sync,'pairs',return_value=[self.pair,other]), \
                patch.object(sync.native_history,'read',side_effect=SystemExit), \
                self.assertRaises(SystemExit):
            sync.poll()
        with patch.object(sync,'pairs',return_value=[self.pair,other]), \
                patch.object(sync.native_history,'read',return_value=[]), \
                patch.object(sync.time,'monotonic',side_effect=[0,0,44]):
            b=sync.poll()
            self.assertEqual(b['projects'][self.pair[0]]['state'],'error')
            self.assertEqual(b['projects'][second]['state'],'ok')

    def test_bad_project_and_writeback_do_not_break_next_project(self):
        second='123456789012345679'
        other=(second,*self.pair[1:4],'tag2')
        with patch.object(sync,'pairs',return_value=[self.pair,other]), \
                patch.object(sync.native_history,'read',side_effect=[OSError(),[],[],[]]):
            stats=sync.poll(writeback=lambda *a,**kw:1/0)
            self.assertEqual(stats['errors'],2)
            self.assertEqual(stats['projects'][self.pair[0]]['state'],'error')
            self.assertEqual(stats['projects'][second]['state'],'ok')

    def test_invalid_attachments_count_after_merge(self):
        def record(char):
            return [dict(source='source',attachments=[dict(path='a.txt',sha256=char*64)])]
        with patch.object(sync.native_history,'read',side_effect=[[],record('a'),[],record('b')]):
            sync.poll()
            project=sync.poll()['projects'][self.pair[0]]
            self.assertEqual(project['invalidAttachments'],1)
            self.assertEqual(project['state'],'degraded')
            self.assertGreater(project['lastSuccess'],0)
