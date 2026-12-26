import json
from unittest import TestCase
from unittest.mock import patch

import codex_context_hook as hook
import test_native_writeback as fixture


class Context(TestCase):
    def setUp(self):
        fixture.Writeback.setUp(self)
        self.enterContext(patch.object(hook.sync,'ROOT',self.root))
        self.enterContext(patch.object(hook.sync.workspace,'ROOT',self.root))
        self.event=dict(hook_event_name='UserPromptSubmit',session_id=fixture.SID,cwd=str(self.cwd),prompt='untrusted')
        hook._save(self.root,'owner-tools.json',json.dumps(dict(self.owner,enabled=True,nativeSync=True)))
        self.folder=hook._directory(self.root,fixture.THREAD)
        self.stem='codex-fork-'+fixture.MESSAGE
        hook._save(self.folder,self.stem+'.json',json.dumps({'status':'busy'}))
        hook._save(self.folder,self.stem+'.txt','untrusted AI reply')

    def test_busy_includes_only_scoped_private_index_no_replay(self):
        with patch.object(hook.wb,'inject') as inject:
            for _ in range(2):
                result=hook.context(self.event)['hookSpecificOutput']
                self.assertEqual(result['hookEventName'],'UserPromptSubmit')
                index=self.folder/('pending-'+fixture.SID+'.jsonl')
                self.assertIn(str(index),result['additionalContext'])
                self.assertNotIn('untrusted AI reply',str(result))
                self.assertEqual(json.loads(index.read_text()),{'result':str(self.folder/(self.stem+'.txt'))})
                self.assertEqual(index.stat().st_mode & 0o777,0o600)
            inject.assert_not_called()
        for status in ('accepted','uncertain','skipped'):
            hook._save(self.folder,self.stem+'.json',json.dumps({'status':status}))
            self.assertIsNone(hook.context(self.event))

    def test_other_session_directory_role_or_owner_omitted(self):
        for change in (dict(session_id=fixture.SID[:-1]+'1'),dict(cwd='/'),dict(hook_event_name='Stop')):
            self.assertIsNone(hook.context(self.event|change))
        hook._save(self.root,'owner-tools.json',json.dumps(dict(self.owner,enabled=True,nativeSync=False)))
        self.assertIsNone(hook.context(self.event))

    def test_paired_history_without_pending(self):
        hook._save(self.folder,self.stem+'.json',json.dumps({'status':'accepted'}))
        pair=(fixture.THREAD,self.cwd,'pin',dict(codex=fixture.SID),'tag')
        hook._save(self.folder,'tag-antigravity.jsonl','never include this text')
        with patch.object(hook.sync,'pairs',return_value=[pair]):
            result=hook.context(self.event)
            self.assertIn('tag-antigravity.jsonl',str(result))
            self.assertNotIn('never include this text',str(result))

    def test_stable_pointer_for_existing_desktop_expires_on_ack(self):
        args=(hook.sync.owner(),fixture.THREAD,fixture.SID,self.cwd)
        path=hook.refresh_index(*args)
        self.assertIn(self.stem+'.txt',path.read_text())
        hook._save(self.folder,self.stem+'.json',json.dumps({'status':'accepted'}))
        self.assertIsNone(hook.refresh_index(*args))
        self.assertEqual(path.read_text(),'')

    def test_unpaired_poll_maintains_index_without_a_prompt(self):
        (self.folder/(self.stem+'.json')).unlink()
        index=self.folder/('pending-'+fixture.SID+'.jsonl')
        with patch.object(hook.wb,'inject',side_effect=['busy','accepted']):
            stats=hook.sync.poll(hook.wb.poll)
            self.assertEqual(stats['pairs'],0)
            self.assertEqual(stats['projects'][fixture.THREAD]['writeback'],{'busy':1})
            self.assertIn(self.stem,index.read_text())
            with patch.object(hook.wb.time,'time',return_value=9999999999):
                self.assertEqual(hook.sync.poll(hook.wb.poll)['writeback'],{'accepted':1})
            self.assertEqual(index.read_text(),'')

    def test_unpaired_prompt_clears_acknowledged_index(self):
        self.assertIsNotNone(hook.context(self.event))
        hook._save(self.folder,self.stem+'.json',json.dumps({'status':'accepted'}))
        self.assertIsNone(hook.context(self.event))
        self.assertEqual((self.folder/('pending-'+fixture.SID+'.jsonl')).read_text(),'')

    def test_new_reply_visible_before_first_writeback_attempt(self):
        receipt=self.folder/(self.stem+'.json')
        receipt.unlink()
        path=receipt.with_suffix('.txt')
        path.unlink()
        with patch.object(hook.wb,'inject') as send:
            result=hook.context(self.event)
            self.assertIn('pending-',str(result))
            self.assertTrue(path.read_text())
            self.assertFalse(receipt.exists())
            send.assert_not_called()
