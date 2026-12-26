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
