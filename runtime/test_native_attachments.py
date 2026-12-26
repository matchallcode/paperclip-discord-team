import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

import native_history as nh
from native_attachments import merge


class AttachmentHistory(TestCase):
    def setUp(self):
        t=TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.cwd=Path(t.name).resolve()
        self.path=self.cwd/'chapter.md'
        self.path.write_text('one')
        self.old=self.cwd/'history.jsonl'

    def refresh(self,budget=9999,sid='one'):
        request='Retain [notes](chapter.md)'
        row,=nh._exchange(sid,'1',request,'Decision',self.cwd,[budget])
        body=merge(self.old,json.dumps(row)+'\n')
        self.old.write_text(body)
        self.old.chmod(0o600)
        result=json.loads(body)
        self.assertEqual(result['answer'],'Decision')
        return result['attachments'][0]

    def test_first_digest_survives_edits_deletion_and_restore(self):
        digest=self.refresh()['sha256']
        self.path.write_text('two')
        second=self.refresh()
        self.assertEqual(second['sha256'],hashlib.sha256(b'two').hexdigest())
        self.assertEqual(second['status'],'changed')
        self.assertEqual(second['firstSha256'],digest)
        self.assertEqual(second,self.refresh())
        self.path.unlink()
        missing=self.refresh()
        self.assertEqual(missing['status'],'unavailable')
        self.assertNotIn('path',missing)
        self.assertEqual(missing['firstSha256'],digest)
        self.path.write_text('three')
        self.assertEqual(self.refresh()['firstSha256'],digest)
        self.path.write_text('one')
        self.assertNotIn('status',self.refresh())
        self.assertEqual(merge(self.old,''),'')

    def test_budget_and_scope(self):
        self.refresh()
        self.assertEqual(self.refresh(1)['status'],'unavailable')
        self.path.write_text('two')
        self.assertNotIn('firstSha256',self.refresh(sid='another'))

    def test_private_and_mixed_files(self):
        row,=nh._exchange('one','1','[doc](missing.md) [doc](chapter.md)','ok',self.cwd,[100])
        self.assertEqual(row['attachments'][0]['status'],'unavailable')
        self.assertEqual(row['attachments'][1]['path'],'chapter.md')
        self.assertFalse(list(nh._exchange('one','1','[doc](missing.md) [doc](secret.txt)','ok',self.cwd,[100])))
        self.old.symlink_to(self.path)
        with self.assertRaises(OSError):
            self.refresh()
