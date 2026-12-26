"""Run local-only delivery against a real dirty Git repository, without network."""
import tempfile
from pathlib import Path
import unittest
from gitops import GIT, Refused, digest, run
from local_snapshot import deliver, inspect, prepare

class LocalSnapshotTests(unittest.TestCase):
    sid='12345678901234567'

    def git(self,*args):
        return run([GIT,'-C',str(self.repo),*args]).decode().strip()

    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.repo=self.root/'repo'
        self.repo.mkdir()
        self.tree=self.root/'snapshot'
        self.git('init','-b','feature/local','--template=')
        for name in ('a.ts','b.py','README.md'):
            (self.repo/name).write_text('original '+name)
        (self.repo/'b.py').chmod(0o755)
        self.git('add','.')
        self.git('commit','-m','base')
        self.base=self.git('rev-parse','HEAD')
        (self.repo/'a.ts').write_text('staged')
        self.git('add','a.ts')
        (self.repo/'a.ts').write_text('unstaged')
        (self.repo/'scratch.py').write_text('untracked')
        self.assignments={'codex':['a.ts','src/foo.ts'],'antigravity':['b.py','tests/test_b.py']}
        self.hashes={}

    def develop(self):
        prepare(self.repo,self.tree,self.base)
        for paths in self.assignments.values():
            for name in paths:
                path=self.tree/name
                path.parent.mkdir(exist_ok=True)
                path.write_text('generated '+name)
                self.hashes[name]=digest(path.read_bytes())

    def deliver(self):
        return deliver(self.repo,self.tree,self.base,self.sid,self.assignments,self.hashes)

    def test_local_only_delivery_leaves_dirty_repo_and_index_untouched(self):
        self.assertEqual(inspect(self.repo),dict(base='feature/local',baseSha=self.base))
        hook=self.repo/'.git/hooks'
        hook.mkdir(exist_ok=True)
        marker=self.root/'unexpected'
        for name in ('post-checkout','pre-commit','reference-transaction'):
            p=hook/name
            p.write_text(f'#!/bin/sh\ntouch "{marker}"\nexit 1\n')
            p.chmod(0o755)
        index=self.repo/'.git/index'
        old=index.read_bytes()
        self.develop()
        self.assertFalse((self.tree/'scratch.py').exists())
        self.assertFalse((self.tree/'.git').exists())
        result=self.deliver()
        self.assertEqual(result['branch'],'team/'+self.sid)
        self.assertEqual(self.git('rev-parse',result['branch']),result['head'])
        self.assertEqual(self.git('rev-parse',result['head']+'~2'),self.base)
        for name in self.hashes:
            self.assertEqual(self.git('show',result['head']+':'+name),'generated '+name)
        self.assertEqual(index.read_bytes(),old)
        self.assertEqual((self.repo/'a.ts').read_text(),'unstaged')
        self.assertEqual(self.git('show',':a.ts'),'staged')
        self.assertEqual(self.git('branch','--show-current'),'feature/local')
        self.assertEqual(self.git('rev-parse','HEAD'),self.base)
        self.assertFalse(marker.exists())
        with self.assertRaises(Refused):
            self.deliver()
        self.assertEqual(self.git('rev-parse',result['branch']),result['head'])

    def test_snapshot_excludes_dirty_and_checks_branch(self):
        prepare(self.repo,self.tree,self.base)
        self.assertEqual((self.tree/'a.ts').read_text(),'original a.ts')
        with self.assertRaises(Refused):
            prepare(self.repo,self.tree,self.base)
        with self.assertRaises(Refused):
            prepare(self.repo,self.root/'stale','a'*40)
        self.git('checkout','--detach')
        with self.assertRaises(Refused):
            inspect(self.repo)

    def test_no_links_or_subdirectories(self):
        (self.repo/'link').symlink_to('b.py')
        self.git('add','link')
        self.git('commit','-m','link')
        with self.assertRaisesRegex(Refused,'unsupported_symlink'):
            prepare(self.repo,self.tree,self.git('rev-parse','HEAD'))
        child=self.repo/'nested'
        child.mkdir()
        with self.assertRaises(Refused):
            inspect(child)

    def test_unauthorized_changes_never_published(self):
        self.develop()
        (self.tree/'a.ts').write_text('changed')
        with self.assertRaisesRegex(Refused,'changed_files'):
            self.deliver()
        (self.tree/'a.ts').write_text('generated a.ts')
        (self.tree/'README.md').write_text('changed')
        with self.assertRaisesRegex(Refused,'unexpected_changes'):
            self.deliver()
        self.git('commit','-m','different base')
        with self.assertRaisesRegex(Refused,'base_changed'):
            self.deliver()
        self.assertFalse(self.git('branch','--list','team/*'))
