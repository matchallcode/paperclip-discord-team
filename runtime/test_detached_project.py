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

    def rust(self):
        git._git(self.source,'init','--template=','-b','main')
        (self.source/'Cargo.toml').write_text('[package]\nname="hello"\n')
        (self.source/'Cargo.lock').write_text('version = 4\n')
        (self.source/'src').mkdir()
        (self.source/'src/lib.rs').write_text('pub fn answer() {}')

    def test_unborn_cargo_snapshot_and_source_only_assignments(self):
        import multiproject
        self.rust()
        fixture = 'flutter/test/fixtures/keys.json'
        (self.source/fixture).parent.mkdir(parents=True)
        (self.source/fixture).write_text('{}')
        (self.source/'flutter/local.json').write_text('ignored')
        (self.source/'src/.env').write_text('ignored')
        with patch.object(multiproject,'directory',return_value=self.source), \
             patch.object(multiproject,'_profile',return_value=None):
            result = multiproject.project(dict(alias='example',op='inspect'),self.root)
            self.assertEqual(result['commands'],[['cargo','test','--offline','--locked','--workspace']])
            self.assertFalse(result['github'])
            repo = self.root/'.detached'/result['copyId']
        self.assertEqual(set(git._git(repo,'ls-files').decode().splitlines()),
                         {'Cargo.toml','Cargo.lock','src/lib.rs',fixture})
        self.assertTrue(dp.editable(repo,'src/lib.rs'))
        self.assertFalse(dp.editable(repo,'Cargo.toml'))
        self.assertFalse(git._git(self.source,'for-each-ref'))
        self.assertFalse((self.source/'.git/index').exists())
        git._git(self.source,'add','Cargo.toml')
        self.assertFalse(dp.eligible(self.source))
        git._git(self.source,'commit','-m','start')
        git._git(self.source,'checkout','--orphan','empty')
        git._git(self.source,'read-tree','--empty')
        self.assertFalse(dp.eligible(self.source))

    def test_unborn_reject_links_and_replaced_fixture(self):
        self.rust()
        (self.source/'src/link').symlink_to(self.source.parent)
        self.assertFalse(dp.eligible(self.source))
        (self.source/'src/link').unlink()
        key = self.source/'libs/hbb_common/tests/data/websocket-key.pem'
        key.parent.mkdir(parents=True)
        key.write_bytes(b'unexpected')
        self.assertFalse(dp.eligible(self.source))

    def test_flutter_bound_dependency_and_drift(self):
        for name in ('test','lib'):
            (self.source/name).mkdir()
        (self.source/'test/example_test.dart').write_text('void main(){}')
        (self.source/'lib/main.dart').write_text('void main(){}')
        package = self.source.parent/'design'
        (package/'lib').mkdir(parents=True)
        (package/'pubspec.yaml').write_text('name: design')
        (package/'lib/colors.dart').write_text('const int red = 1;')
        manifest = 'dependencies:\n  flutter:\n    sdk: flutter\n  design:\n    path: ../design\n'
        (self.source/'pubspec.yaml').write_text(manifest)
        lock = 'packages:\n  design:\n    description:\n      path: "../design"\n    source: path\n'
        (self.source/'pubspec.lock').write_text(lock)
        with patch('project_profiles._load',return_value={}) as load:
            self.assertFalse(dp.eligible(self.source))
            load.return_value = {'design':str(package)}
            repo = self.snapshot()
            self.assertEqual((repo/'pubspec.yaml').read_text(),manifest.replace('../design','vendor/local'))
            self.assertEqual((repo/'pubspec.lock').read_text(),lock.replace('../design','vendor/local'))
            self.assertTrue(dp.editable(repo,'test/example_test.dart'))
            self.assertFalse(dp.editable(repo,'vendor/local/lib/colors.dart'))
            (package/'lib/colors.dart').write_text('const int red = 2;')
            self.assertNotEqual(repo,self.snapshot())
            self.assertEqual((self.source/'pubspec.yaml').read_text(),manifest)
            self.assertFalse((self.source/'.git').exists())
            (self.source/'pubspec.lock').write_text(lock.replace('../design','../other'))
            self.assertFalse(dp.eligible(self.source))
