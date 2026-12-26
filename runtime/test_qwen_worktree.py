"""Offline Git integration tests for the on-demand Pi local branch."""
import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

import multiproject
import workspace
from execute import Stop
from full_suite import SuiteFailure
from gitops import GIT, digest, run


class PiBranch(TestCase):
    def git(self,*args):
        return run([GIT,'-C',str(self.repo),*args]).decode().strip()

    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        self.repo=self.base/'source'
        self.root=self.base/'jobs'
        self.repo.mkdir()
        self.git('init','-b','main','--template=')
        (self.repo/'a.ts').write_text('initial')
        self.git('add','.')
        self.git('commit','-m','init')
        (self.repo/'a.ts').write_text('owner edit')
        (self.repo/'unrelated').write_text('private')
        st=self.repo.stat()
        pin=digest('\0'.join([str(self.repo),str(st.st_dev),str(st.st_ino)]).encode())
        self.request=dict(alias='local',pin=pin,message='12345678912345678')
        self.profile=self.base/'team-projects.json'
        self.profile.write_text(json.dumps({'local':dict(commands=[['pnpm','verify']])}))
        self.profile.chmod(0o600)
        projects=self.base/'projects.json'
        projects.write_text(json.dumps({'local':str(self.repo)}))
        projects.chmod(0o600)
        for obj,name in ((multiproject,'HERE'),(workspace,'ROOT')):
            ctx=patch.object(obj,name,self.base)
            ctx.start()
            self.addCleanup(ctx.stop)

    def call(self,op):
        return multiproject.project(dict(self.request,op='qwen-'+op),self.root)

    @patch('full_suite.verify')
    def test_isolated_repair_and_delivery(self,verify):
        work=self.call('prepare')
        tree=Path(work['cwd'])
        self.assertEqual((tree/'a.ts').read_text(),'initial')
        self.assertFalse((tree/'unrelated').exists())
        (tree/'a.ts').write_text('changed')
        (tree/'b.py').write_text('test')
        verify.side_effect=SuiteFailure('suite_1_failed','AssertionError',True)
        failure=self.call('finish')
        self.assertFalse(failure['ok'])
        self.assertTrue(failure['repairable'])
        self.assertEqual(work,self.call('prepare'))
        (tree/'b.py').write_text('fixed')

        def verified(copy,commands,*,native,changed):
            self.assertEqual(commands,[['pnpm','verify']])
            self.assertEqual(changed,['a.ts','b.py'])
            self.assertFalse((copy/'.git').exists())
            self.assertEqual((copy/'b.py').read_text(),'fixed')
            return dict(ok=True,suites=1)
        verify.side_effect=verified
        out=self.call('finish')
        self.assertTrue(out['ok'])
        self.assertFalse(tree.exists())
        self.assertEqual(self.git('show',work['branch']+':b.py'),'fixed')
        self.assertEqual(self.git('rev-parse','HEAD'),work['base'])
        self.assertEqual((self.repo/'a.ts').read_text(),'owner edit')
        self.assertEqual((self.repo/'unrelated').read_text(),'private')
        self.assertEqual(self.call('prepare')['done'],out)
        self.assertEqual(self.call('finish'),out)
        self.assertEqual(verify.call_count,2)

    def test_unconfigured_repo_keeps_unverified_edits(self):
        self.profile.unlink()
        tree=Path(self.call('prepare')['cwd'])
        (tree/'extra.txt').write_text('retain')
        self.assertFalse(self.call('finish')['ok'])
        self.assertEqual((tree/'extra.txt').read_text(),'retain')

    @patch('full_suite.verify')
    def test_concurrent_edit_blocks_delivery(self,verify):
        work=self.call('prepare')
        file=Path(work['cwd'])/'a.ts'
        file.write_text('first')
        def race(*a,**k):
            file.write_text('second')
            return dict(ok=True,suites=1)
        verify.side_effect=race
        with self.assertRaisesRegex(Stop,'candidate_changed'):
            self.call('finish')
        self.assertEqual(self.git('rev-parse',work['branch']),work['base'])
        self.assertEqual(file.read_text(),'second')

    def test_clean_command_only_worktree_released(self):
        tree=Path(self.call('prepare')['cwd'])
        self.assertFalse(self.call('finish')['ok'])
        self.assertFalse(tree.exists())

    def test_invalid_scope(self):
        self.request['message']='../'
        with self.assertRaisesRegex(Stop,'session'):
            self.call('prepare')
