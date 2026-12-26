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
from full_suite import verify as REAL_VERIFY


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

    def edit(self,tree,paths,proposal,models,criteria,**kwargs):
        hashes={}
        for files in paths.values():
            for name in files:
                data=('new '+name).encode()
                (tree/name).write_bytes(data)
                hashes[name]=digest(data)
        return dict(hashes=hashes,reviews={role:'PASS compatible' for role in paths})

    def dispatch(self,op,**kwargs):
        return module.project(dict(self.q,op=op,**kwargs),self.root)

    def test_parallel_read_uses_local_commit_without_staging_or_delivery(self):
        with patch('multiproject.config',side_effect=AssertionError('unexpected delivery')):
            result=self.dispatch('parallel-read',brief='inspect a.ts')
        self.assertEqual(result['baseSha'],self.q['baseSha'])
        self.assertIn('a.ts',result['outline'])
        self.assertFalse(self.tree.exists())
        self.assertEqual((self.repo/'a.ts').read_text(),'mine')
        self.develop.assert_not_called()
        self.verify.assert_not_called()

    def test_parallel_symbol_locations_are_pinned_and_exclude_source(self):
        (self.repo/'a.ts').write_text('export function computeSale(){return "private-value"}')
        (self.repo/'b.ts').write_text('// call\ncomputeSale()')
        (self.repo/'private.ts').write_text('const secret = computeSale()')
        self.git('add','.')
        self.git('commit','-m','symbol fixture')
        (self.repo/'a.ts').write_text('edited')
        (self.repo/'c.ts').write_text('computeSale()')
        with self.assertRaisesRegex(Stop,'base_changed'):
            self.dispatch('parallel-read',find='computeSale')
        head=self.git('rev-parse','HEAD')
        for needle in ['../../a.ts','echo ok','secret',';','',False]:
            with self.assertRaisesRegex(Stop,'invalid_symbol'):
                self.dispatch('parallel-read',baseSha=head,find=needle)
        answer=self.dispatch('parallel-read',baseSha=head,find='computeSale')
        self.assertEqual(answer,dict(ok=True,baseSha=head,locations=[['a.ts',1],['b.ts',2]]))
        self.assertFalse(self.tree.exists())
        self.assertEqual((self.repo/'a.ts').read_text(),'edited')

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
        self.verify.assert_called_once_with(self.tree,self.settings['commands'],native=self.settings['native'],
                                            changed=['a.ts','a.test.ts','b.py','test_b.py'])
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

    def test_veto_invalidates_suite_and_rejects_unpublished_ci_feedback(self):
        original=self.candidate()
        self.dispatch('suite',nativeApproved=True)
        with self.assertRaisesRegex(Stop,'stale_ci'):
            self.dispatch('repair',feedback={'head':'a'*40,'summary':'failed'})
        with self.assertRaisesRegex(Stop,'bad_veto'):
            self.dispatch('repair',feedback={'vetoes':{'unknown':'FIX invalid'}})
        def revised(tree,*args,**kwargs):
            result=self.edit(tree,*args,**kwargs)
            self.assertIn('FIX add input check',kwargs['repair'])
            (tree/'a.ts').write_bytes(b'updated')
            result['hashes']['a.ts']=digest(b'updated')
            return result
        self.develop.side_effect=revised
        feedback={'vetoes':{'dot':'FIX add input check'}}
        updated=self.dispatch('repair',feedback=feedback)
        self.assertNotEqual(original,updated['digest'])
        self.assertEqual(self.dispatch('repair',feedback=feedback),updated)
        self.assertEqual(self.develop.call_count,2)
        self.q['candidate']=updated['digest']
        with self.assertRaisesRegex(Stop,'review_incomplete'):
            self.dispatch('deliver',decisions=self.accept)
        self.dispatch('suite',nativeApproved=True)
        self.assertEqual(self.verify.call_count,2)
        with self.assertRaisesRegex(Stop,'repair_denied'):
            self.dispatch('repair',feedback=feedback)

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

    def test_crash_before_author_manifest_rejects_external_edits(self):
        self.develop.side_effect=Stop('interrupted')
        with self.assertRaisesRegex(Stop,'interrupted'):
            self.candidate()
        (self.tree/'a.ts').write_text('changed externally')
        with self.assertRaisesRegex(Stop,'snapshot_changed'):
            self.candidate()
        self.develop.assert_called_once()

    @__import__('unittest').skipUnless(__import__('sys').platform=='darwin','uses Seatbelt')
    def test_real_failure_repair_and_replay_with_one_reviewer(self):
        settings=dict(commands=[['python3','-B','-m','unittest','discover']],native=[])
        self.profile.write_text(json.dumps({'local':settings}))
        self.q.update(settings,paths={'codex':['calc.py'],'antigravity':['test_calc.py']},
                      criteria={'dot':'value'},reviewers=['dot'])
        def write(tree,paths,*args,repair=None,**kwargs):
            files={'calc.py':'n=2' if repair else 'n=1',
                   'test_calc.py':'import calc, unittest\nclass Test(unittest.TestCase):\n def test_n(self): self.assertEqual(calc.n,2)\n'}
            for name,value in files.items():
                (tree/name).write_text(value)
            return dict(hashes={k:digest(v.encode()) for k,v in files.items()},reviews={r:'PASS ok' for r in paths})
        self.develop.side_effect=write
        self.verify.side_effect=REAL_VERIFY
        first=self.candidate()
        failure=self.dispatch('suite')
        self.assertTrue(failure['repairable'])
        self.assertNotIn('diagnostic',failure)
        self.assertEqual(self.dispatch('suite'),failure)
        self.assertEqual(self.verify.call_count,1)
        fixed=self.dispatch('repair')
        self.assertNotEqual(fixed['digest'],first)
        self.assertEqual(self.dispatch('repair'),fixed)
        self.assertEqual(self.develop.call_count,2)
        self.q['candidate']=fixed['digest']
        self.assertTrue(self.dispatch('suite')['ok'])
        self.assertTrue(self.dispatch('deliver',decisions={'dot':'PASS'})['ok'])

    def test_grok_only_requires_its_own_evidence_and_vote(self):
        self.q.update(reviewers=['grok'],criteria={'grok':'Check dependency assumptions'})
        self.candidate()
        ev=self.dispatch('suite',nativeApproved=True)['evidence']
        self.assertEqual(set(ev['byRole']),{'grok'})
        self.assertEqual(ev['mode'],'metadata')
        self.assertIn('dependency assumptions',ev['byRole']['grok'])
        self.assertNotIn('a.ts',str(ev))
        for votes in ({'claw':'PASS'},{'grok':'FIX'}):
            with self.assertRaisesRegex(Stop,'review_incomplete'):
                self.dispatch('deliver',decisions=votes)
        self.assertTrue(self.dispatch('deliver',decisions={'grok':'PASS'})['ok'])

    def test_metadata_review_stays_private_even_when_request_claims_public(self):
        self.q.update(visibility='public',reviewEvidence='public-diff-v1')
        self.candidate()
        with patch.object(module,'Job',side_effect=AssertionError('unexpected remote')):
            r=self.dispatch('suite',nativeApproved=True)
            self.assertEqual(self.dispatch('suite',nativeApproved=True),r)
        ev=r['evidence']
        self.assertEqual(ev['mode'],'metadata')
        self.assertEqual(ev['digest'],r['digest'])
        self.assertEqual(set(ev['byRole']),module.REVIEWERS)
        self.assertEqual(len(set(ev['byRole'].values())),4)
        self.assertNotIn('a.ts',str(ev))
        self.assertNotIn('old',str(ev))
        self.assertNotIn('mine',str(ev))
        self.assertIn('test files 2',ev['byRole']['dot2'])
        with self.assertRaisesRegex(Stop,'snapshot_changed'):
            self.dispatch('suite',nativeApproved=True,reviewEvidence=None)

    def test_public_review_rechecks_repository_and_never_sends_source_to_restricted_roles(self):
        import local_snapshot
        self.settings['repo']='org/project'
        self.profile.write_text(json.dumps({'local':self.settings}))
        self.q.update(github=True,repo='org/project',repoId=10,visibility='public',
                      reviewEvidence='public-diff-v1')
        with patch.object(module,'policy'),patch.object(module,'Job') as job:
            live=job.return_value
            live.public=True
            live.identity={k:self.q[k] for k in ('repoId','base','baseSha')}
            live.prepare_local.side_effect=lambda cwd:local_snapshot.prepare(cwd,self.tree,self.q['baseSha'])
            self.candidate()
            ev=self.dispatch('suite',nativeApproved=True)['evidence']
            self.assertEqual(ev['mode'],'public-diff')
            self.assertIn('-old',ev['byRole']['claw'])
            self.assertIn('+new a.ts',ev['byRole']['claw'])
            self.assertNotIn('mine',str(ev))
            for role in ('dot','dot2','muse'):
                self.assertNotIn('a.ts',ev['byRole'][role])
            live.public=False
            with self.assertRaisesRegex(Stop,'visibility_changed'):
                self.dispatch('suite',nativeApproved=True)
            live.public=True
            live.identity['repoId']=11
            with self.assertRaisesRegex(Stop,'visibility_changed'):
                self.dispatch('suite',nativeApproved=True)
        self.verify.assert_called_once()
