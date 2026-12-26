from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

import detached_project as dp
from gitops import Refused, digest
import local_snapshot as git


class Detached(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.source, self.root = base/'src', base/'runs'
        self.source.mkdir()
        (self.source/'calc.py').write_text('n=1')
        (self.source/'test_calc.py').write_text('import unittest')
        (self.source/'README.md').write_text('not included')

    def snapshot(self):
        return dp.snapshot(self.source, self.root, 'demo')

    def test_stable_and_deliver_without_touching_source(self):
        self.assertTrue(dp.eligible(self.source))
        repo = self.snapshot()
        self.assertEqual(self.snapshot(), repo)
        self.assertEqual(git._git(repo, 'status', '--porcelain'), b'')
        head = git.inspect(repo)['baseSha']
        tree = self.root/'test'
        git.prepare(repo, tree, head)
        self.assertEqual(set(p.name for p in tree.iterdir()), {'calc.py', 'test_calc.py'})
        files = {'calc.py':b'n=2','test_calc.py':b'import unittest\n'}
        for name, body in files.items():
            (tree/name).write_bytes(body)
        result = git.deliver(repo, tree, head, '12345678901234567',
                             {'codex':['calc.py'], 'antigravity':['test_calc.py']},
                             {k:digest(v) for k,v in files.items()})
        self.assertEqual(git._git(self.snapshot(),'show',result['branch']+':calc.py'), b'n=2')
        self.assertEqual((self.source/'calc.py').read_bytes(), b'n=1')
        self.assertFalse((self.source/'.git').exists())
        (self.source/'calc.py').write_text('n=3')
        self.assertNotEqual(git.inspect(self.snapshot())['baseSha'], head)

    def test_reject_mixed_sensitive_link_and_git(self):
        for name, body in [('Cargo.toml','x'),('config.py','x'),('bad.py','password="secretpass"'),
                           ('x.py','x'*131073),('.git','x')]:
            path = self.source/name
            path.write_text(body)
            self.assertFalse(dp.eligible(self.source))
            path.unlink()
        link = self.source/'link.py'
        link.symlink_to(self.source/'calc.py')
        self.assertFalse(dp.eligible(self.source))
        link.unlink()
        (self.source.parent/'.git').mkdir()
        self.assertFalse(dp.eligible(self.source))

    def test_reject_drift_and_nested_output(self):
        with self.assertRaises(Refused):
            dp.snapshot(self.source,self.source/'output','demo')
        with patch.object(dp,'_sources',side_effect=[dp._sources(self.source),[]]):
            with self.assertRaisesRegex(Refused,'source_changed'):
                self.snapshot()
