"""Offline pinned Git diffs. Tests do not contact GitHub."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from execute import Stop
from gitops import GIT,run
from local_snapshot import _git
import pr_git


class PinnedDiff(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root/'project with spaces'
        self.repo.mkdir()
        run([GIT,'init','-q','--template=',str(self.repo)])
        self.git('remote','add','origin','https://github.com/example/project.git')
        self.write('old name.py',b'content\n')
        self.write('remove',b'delete me')
        self.write('mode',b'foo\n')
        self.write('edit.py',b'a\nb\nc\n')
        self.base = self.commit()

    def git(self,*args):
        return _git(self.repo,*args)

    def write(self,name,data):
        (self.repo/name).write_bytes(data)

    def commit(self):
        self.git('add','--all')
        self.git('commit','--no-gpg-sign','-qm','checkpoint')
        return self.git('rev-parse','HEAD').decode().strip()

    def diff(self,head):
        return pr_git.files(self.repo,'example/project',2,self.base,head)

    def test_merge_base_all_hunks_rename_mode_and_untouched_dirty_files(self):
        self.git('checkout','-qb','feature')
        (self.repo/'old name.py').rename(self.repo/'renamed\tfile.py')
        (self.repo/'remove').unlink()
        (self.repo/'mode').chmod(0o755)
        self.write('empty',b'')
        self.write('edit.py',b'a\nz\nc\n')
        self.write('two\nlines.txt',b'new\n')
        self.write('long',b'a\n'*3000+b'last line')
        head = self.commit()
        self.git('checkout','-qb','later-base',self.base)
        self.write('only on base',b'must not appear in pull request')
        self.base = self.commit()
        self.write('edit.py',b'uncommitted edit')
        self.git('add','edit.py')
        self.write('edit.py',b'local')
        before = self.git('status','--porcelain=v1')
        index = (self.repo/'.git/index').read_bytes()
        self.git('config','diff.external','false')
        rows = {x['filename']:x for x in self.diff(head)}
        self.assertEqual(len(rows),7)
        self.assertEqual(rows['renamed\tfile.py']['previous_filename'],'old name.py')
        self.assertEqual(rows['renamed\tfile.py']['patch'],'')
        self.assertEqual(rows['remove']['status'],'removed')
        self.assertEqual(rows['mode']['new_mode'],'100755')
        self.assertEqual(rows['empty']['patch'],'')
        self.assertEqual(rows['two\nlines.txt']['additions'],1)
        self.assertIn('+last line',rows['long']['patch'])
        self.assertEqual(rows['long']['additions'],3001)
        self.assertIn('-b\n+z',rows['edit.py']['patch'])
        self.assertEqual(index,(self.repo/'.git/index').read_bytes())
        self.assertEqual(before,self.git('status','--porcelain=v1'))
        self.assertEqual((self.repo/'edit.py').read_bytes(),b'local')

    def test_binary_non_utf8_type_change_and_long_filenames(self):
        self.write('binary',b'\0\x02\x03')
        self.write('text',b'\xff\n')
        self.write('测试.md',b'++example\n')
        (self.repo/'edit.py').unlink()
        (self.repo/'edit.py').symlink_to('mode')
        rows = {x['filename']:x for x in self.diff(self.commit())}
        self.assertEqual(len(rows),4)
        self.assertTrue(rows['binary']['binary'])
        self.assertIsNone(rows['binary']['patch'])
        self.assertEqual(rows['text']['unavailable'],'non_utf8')
        self.assertEqual(rows['edit.py']['new_mode'],'120000')
        self.assertIn('+mode',rows['edit.py']['patch'])
        self.assertIn('+++example',rows['测试.md']['patch'])

    def test_rejects_unbound_hosts_and_revision_expressions(self):
        self.assertEqual(self.diff(self.base),[])
        with patch.object(pr_git,'_merge_base') as merge:
            for head in ('--help','HEAD~1',self.base+'^'):
                with self.assertRaises(Stop):
                    self.diff(head)
            with self.assertRaises(Stop):
                pr_git.files(self.repo,'another/project',2,self.base,self.base)
            merge.assert_not_called()

    def test_refuses_partial_counts(self):
        with self.assertRaises(Stop):
            pr_git._parse(b':000000 100644 0000000 0123456 A\0a\x002\t0\ta\0\0diff --git a/a b/a\n@@ -0,0 +1,2 @@\n+one\n')
