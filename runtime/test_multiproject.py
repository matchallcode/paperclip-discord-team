"""Exercise the real local Git delivery path without credentials, models or commands."""
import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

from execute import Stop
from gitops import GIT, Refused, digest, run
import multiproject as module
import workspace


class MultiProjectTests(TestCase):
    def git(self,*args):
        return run([GIT,'-C',str(self.repo),*args]).decode().strip()

    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        self.repo=self.base/'source'
        self.root=self.base/'runs'
        self.repo.mkdir()
        self.git('init','-b','main','--template=')
        (self.repo/'a.ts').write_text('old')
        self.git('add','.')
        self.git('commit','-m','init')
        (self.repo/'a.ts').write_text('mine')
        st=self.repo.stat()
        pin=digest('\0'.join([str(self.repo),str(st.st_dev),str(st.st_ino)]).encode())
        self.profile=self.base/'team-projects.json'
        self.settings=dict(commands=[['pnpm','verify']],native=[['pnpm','test:mac']])
        self.profile.write_text(json.dumps({'local':self.settings}))
        self.profile.chmod(0o600)
        projects=self.base/'projects.json'
        projects.write_text(json.dumps({'local':str(self.repo)}))
        projects.chmod(0o600)
        for obj,name in ((module,'HERE'),(workspace,'ROOT')):
            ctx=patch.object(obj,name,self.base)
            ctx.start()
            self.addCleanup(ctx.stop)
        for attr in ('multiauthor.develop','full_suite.verify'):
            ctx=patch(attr)
            setattr(self,attr.split('.')[1],ctx.start())
            self.addCleanup(ctx.stop)
        self.develop.side_effect=self.edit
        self.verify.return_value=dict(ok=True,suites=2)
        self.accept={r:'PASS' for r in module.REVIEWERS}
        info=module.project(dict(op='inspect',alias='local',pin=pin),self.root)
        self.q=dict(info,alias='local',pin=pin,session='12345678901234567',multi=True,
                    paths={'codex':['a.ts','a.test.ts'],'antigravity':['b.py','test_b.py']},
                    proposal='Two independent modules',models={},criteria={r:'check' for r in module.REVIEWERS})
        self.tree=self.root/self.q['session']

    def edit(self,tree,paths,proposal,models,criteria):
        hashes={}
        for files in paths.values():
            for name in files:
                data=('new '+name).encode()
                (tree/name).write_bytes(data)
                hashes[name]=digest(data)
        return dict(hashes=hashes,reviews={role:'PASS compatible' for role in paths})

    def dispatch(self,op,**kwargs):
        return module.project(dict(self.q,op=op,**kwargs),self.root)

    def candidate(self):
        self.q['candidate']=self.dispatch('modules')['digest']
        return self.q['candidate']

    def test_local_four_file_branch_requires_suite_and_four_reviews(self):
        candidate=self.candidate()
        self.assertEqual(self.dispatch('modules')['digest'],candidate)
        self.develop.assert_called_once()
        with self.assertRaisesRegex(Stop,'review_incomplete'):
            self.dispatch('deliver',decisions=self.accept)
        for value in (None,False,'yes',1):
            with self.assertRaisesRegex(Stop,'native_denied'):
                self.dispatch('suite',nativeApproved=value)
        self.verify.assert_not_called()
        self.assertEqual(self.dispatch('suite',nativeApproved=True)['suites'],2)
        self.verify.assert_called_once_with(self.tree,self.settings['commands'],native=self.settings['native'])
        for votes in ({},dict(self.accept,dot='FIX')):
            with self.assertRaisesRegex(Stop,'review_incomplete'):
                self.dispatch('deliver',decisions=votes)
        result=self.dispatch('deliver',decisions=self.accept)
        self.assertEqual(result['branch'],'team/'+self.q['session'])
        self.assertEqual(self.git('rev-parse',result['branch']),result['head'])
        self.assertEqual(self.git('rev-parse',result['head']+'~2'),self.q['baseSha'])
        self.assertEqual(self.git('branch','--show-current'),'main')
        self.assertEqual((self.repo/'a.ts').read_text(),'mine')
        for paths in self.q['paths'].values():
            for name in paths:
                self.assertEqual(self.git('show',result['head']+':'+name),'new '+name)
        with self.assertRaises(Refused):
            self.dispatch('deliver',decisions=self.accept)

    def test_rejects_tampering_before_and_after_suite(self):
        self.candidate()
        with self.assertRaisesRegex(Stop,'wrong_candidate'):
            self.dispatch('suite',candidate='f'*64,nativeApproved=True)
        with self.assertRaisesRegex(Stop,'snapshot_changed'):
            self.dispatch('suite',proposal='different',nativeApproved=True)
        self.verify.assert_not_called()
        self.dispatch('suite',nativeApproved=True)
        (self.tree/'b.py').write_text('tampered')
        with self.assertRaisesRegex(Stop,'snapshot_changed'):
            self.dispatch('deliver',decisions=self.accept)
        self.assertFalse(self.git('branch','--list','team/*'))

    def test_pinned_policy_and_directory_identity(self):
        with self.assertRaisesRegex(Stop,'changed'):
            self.dispatch('modules',pin='wrong')
        with self.assertRaisesRegex(Stop,'project_changed'):
            self.dispatch('modules',commands=[['echo','skip']])
        self.profile.chmod(0o644)
        with self.assertRaisesRegex(Stop,'unsafe_profile'):
            self.dispatch('modules')
        self.profile.chmod(0o600)
        self.profile.write_text(json.dumps({'local':dict(self.settings,native=[])}))
        with self.assertRaisesRegex(Stop,'project_changed'):
            self.dispatch('modules')
        self.develop.assert_not_called()

    def test_suite_must_complete_all_commands_and_leave_reviewed_bytes_intact(self):
        self.candidate()
        self.verify.return_value=dict(ok=True,suites=1)
        with self.assertRaisesRegex(Stop,'suite_failed'):
            self.dispatch('suite',nativeApproved=True)
        with self.assertRaisesRegex(Stop,'review_incomplete'):
            self.dispatch('deliver',decisions=self.accept)
        def tamper(tree,*args,**kwargs):
            (tree/'other').write_text('unexpected')
            return dict(ok=True,suites=2)
        self.verify.side_effect=tamper
        with self.assertRaisesRegex(Stop,'suite_failed'):
            self.dispatch('suite',nativeApproved=True)
        self.assertFalse(self.git('branch','--list','team/*'))
