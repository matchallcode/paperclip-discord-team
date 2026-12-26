"""Offline acceptance with a temporary Git remote and in-memory GitHub service."""
import tempfile
import subprocess
import sys
import json
import repoexec as supervisor
from execute import Stop
from unittest import TestCase, main
from unittest.mock import patch
from pathlib import Path
import gitops as g

class TestGit(TestCase):
    def setup_git(self,*args):
        return g.run([g.GIT,'-C',str(self.remote),*args]).decode().strip()

    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.remote=self.root/'remote'
        self.remote.mkdir()
        self.setup_git('init','-b','main','--template=')
        (self.remote/'README.md').write_text('base')
        self.setup_git('add','README.md')
        self.setup_git('commit','-m','Base')
        self.base=self.setup_git('rev-parse','HEAD')
        self.repo='example/team-demo'
        self.config=dict(owner='example',ownerId=123,repositories=[self.repo])
        self.policy=self.root/'policy.json'
        self.policy.write_text(json.dumps(self.config))
        m=patch.object(g,'POLICY',self.policy)
        m.start();self.addCleanup(m.stop)
        self.created=None
        self.posts=0
        self.lose_reply=False
        self.runs=[]
        self.q=dict(root=str(self.root/'projects'),repo=self.repo,session='1234567890123456789')
        self.failed=False
        self.merged=False
        self.changed=False
        self.other=False
        self.url='https://github.com/'+self.repo
        actual=g.run
        def command(args,*a,**kw):
            self.assertEqual(args[0],g.GIT)
            args=[self.remote.as_uri() if s==self.url+'.git' else s for s in args]
            return actual([g.GIT,'-c','protocol.file.allow=always',*args[1:]],*a,**kw)
        m=patch.object(g,'run',side_effect=command)
        m.start();self.addCleanup(m.stop)
        m=patch.object(g,'api',side_effect=self.mock_api)
        m.start();self.addCleanup(m.stop)
        self.q.update(g.dispatch(dict(self.q,action='prepare')))
        self.names=['src/demo.ts','tests/demo.test.ts']
        for name in self.names:
            path=Path(self.q['path'])/name
            path.parent.mkdir()
            path.write_text('export const n=3')
        self.q.update(title='Feature',body='Tests passed.',hashes={name:g.digest(b'export const n=3') for name in self.names},
                      files=[dict(role='codex',paths=self.names[:1]),dict(role='antigravity',paths=self.names[1:])])

    def mock_api(self,r,body=None,method='GET',failure=''):
        actor=dict(login='example',id=123)
        if r=='user': return actor
        p=r.removeprefix('repos/'+self.repo)
        if not p:return dict(owner=actor,id=77,full_name=self.repo,permissions=dict(push=True),archived=False,
                             visibility='public',private=getattr(self,'private',False),disabled=False,default_branch='main',allow_merge_commit=True)
        if '/git/ref/heads/' in p:
            ref=p.split('/heads/')[1]
            return dict(object=dict(type='commit',sha=self.setup_git('rev-parse','refs/heads/'+ref)))
        if '/check-runs' in p:return dict(total_count=0,check_runs=[])
        if '/status' in p:return dict(total_count=int(self.failed),state='failure')
        if '/actions/runs' in p:return dict(total_count=len(self.runs),workflow_runs=self.runs)
        if '/reviews' in p:
            if not hasattr(self,'review_pages'):return []
            page=int(p.partition('&page=')[2] or '1')
            self.assertEqual(p.split('&')[0],'/pulls/4/reviews?per_page=100')
            return self.review_pages[page-1]
        if p.endswith('/merge'):
            self.assertEqual(method,'PUT')
            self.assertEqual(body,dict(sha=self.setup_git('rev-parse',self.q['branch']),merge_method='merge'))
            self.merged=True
            return dict(merged=True,sha='a'*40)
        if p.startswith('/pulls?'):
            self.assertIn('state=all',p)
            return [] if self.created is None else [self.created]
        if p in ('/pulls','/pulls/4'):
            b=self.q['branch']
            result=dict(number=4,html_url=self.url+'/pull/4',user=dict(id=1) if self.other else actor,
                        head=dict(repo=dict(id=77),sha='a'*40 if self.changed else self.setup_git('rev-parse',b),ref=b),
                        base=dict(repo=dict(id=77),sha=self.base,ref='main'),commits=2,changed_files=2,draft=False,
                        state='open',merged=self.merged,mergeable=True,mergeable_state='clean',merge_commit_sha='a'*40)

            if p=='/pulls':
                self.posts+=1
                self.created=result
                if self.lose_reply:
                    raise g.Refused('pr_creation_unknown')
            return result

    def trusted_echo_fixture(self):
        source='src/echo.mjs'
        text='export function echo(x){return x}'
        if sys.platform!='darwin':
            # CI runs only this fixed fixture. Production keeps its macOS sandbox.
            def run_fixture(name,suite,src,body):
                self.assertEqual((name,suite,src),(source,'.acceptance.test.mjs',text.encode()))
                with tempfile.TemporaryDirectory() as folder:
                    base=Path(folder)
                    (base/'src').mkdir()
                    (base/source).write_bytes(src)
                    (base/suite).write_bytes(body)
                    result=subprocess.run(['node','--test','--test-reporter=tap',suite],
                                          cwd=base,capture_output=True,timeout=15)
                    return dict(ok=result.returncode==0 and b'# pass 4' in result.stdout,tests=4)
            runner=patch('duo.checked_run',side_effect=run_fixture)
            runner.start()
            self.addCleanup(runner.stop)

    def test_public_acceptance(self):
        root=Path(self.q['root'])
        tree=Path(self.q['path'])
        source='src/echo.mjs'
        test='tests/echo.test.mjs'
        for file,new in zip(self.q['files'],(source,test)):
            (tree/file['paths'][0]).rename(tree/new)
            file['paths']=[new]
        text='export function echo(x){return x}'
        (tree/source).write_text(text)
        digest,self.q['hashes']=supervisor.digest(tree,source,test)
        pr=g.dispatch(dict(self.q,action='publish'))
        store=root/'.gitops'/self.q['session']
        g.save(store/'reviewed.json',dict(digest=digest,request=self.q))
        cases={role:dict(args=[arg],expected=arg) for role,arg in
               zip(('muse','claw','dot','dot2'),(True,0,None,"'); throw Error(); //"))}
        q={**self.q,**pr}
        q.update(op='evidence',source=source,test=test,digest=digest,visibility='public')
        self.trusted_echo_fixture()
        with patch.object(supervisor,'ROOT',root):
            self.assertEqual(supervisor.main(q),dict(ok=True,sourceText=text))
            q.update(op='cases',cases=cases,exportName='echo')
            self.assertEqual(supervisor.main(q),dict(ok=True,tests=4))
            with self.assertRaisesRegex(Stop,'acceptance_failed'):
                supervisor.main(dict(q,cases=dict(cases,muse=dict(args=[0],expected=True))))
            with self.assertRaisesRegex(Stop,'invalid_case'):
                supervisor.main(dict(q,cases=dict(cases,muse=dict(args=[{}],expected=True))))
            with self.assertRaisesRegex(Stop,'invalid_export'):
                supervisor.main(dict(q,exportName="echo']; //"))
            with patch('duo.checked_run',return_value=dict(ok=True,tests=5)), self.assertRaisesRegex(Stop,'acceptance_failed'):
                supervisor.main(q)
            q.update(op='evidence')
            self.private=True
            with self.assertRaisesRegex(Stop,'public_candidate_required'):
                supervisor.main(q)
            self.private=False
            self.changed=True
            with self.assertRaisesRegex(g.Refused,'pr_changed_or_closed'):
                supervisor.main(q)
            self.changed=False
            with self.assertRaisesRegex(Stop,'publication_changed'):
                supervisor.main(dict(q,head='f'*40))
            with self.assertRaisesRegex(Stop,'changed_files'):
                supervisor.main(dict(q,hashes={}))
            (tree/test).write_text('changed')
            with self.assertRaisesRegex(Stop,'changed_files'):
                supervisor.main(q)

    def test_recover_pushed_and_lost_pr_response(self):
        self.lose_reply=True
        request=dict(self.q,action='publish')
        with self.assertRaisesRegex(g.Refused,'pr_creation_unknown'):
            g.dispatch(request)
        head=self.setup_git('rev-parse',self.q['branch'])
        for _ in range(2):
            pr=g.dispatch(request)
            self.assertEqual(pr['head'],head)
            self.assertEqual(pr['number'],4)
        self.assertEqual(self.posts,1)
        with self.assertRaisesRegex(g.Refused,'publication_changed'):
            g.dispatch(dict(request,title='different'))
        self.created['state']='closed'
        with self.assertRaisesRegex(g.Refused,'unexpected_pr'):
            g.dispatch(request)

    def test_recover_missing_pr_after_push(self):
        request=dict(self.q,action='publish')
        self.lose_reply=True
        with self.assertRaisesRegex(g.Refused,'pr_creation_unknown'):
            g.dispatch(request)
        self.created=None
        self.lose_reply=False
        self.assertEqual(g.dispatch(request)['number'],4)
        self.assertEqual(self.posts,2)
        self.setup_git('update-ref','refs/heads/'+self.q['branch'],self.base)
        with self.assertRaisesRegex(g.Refused,'remote_branch_changed'):
            g.dispatch(request)

    def test_required_actions(self):
        path='.github/workflows/verify.yml'
        self.policy.write_text(json.dumps(dict(self.config,workflowPaths={self.repo:path})))
        self.q.update(g.dispatch(dict(self.q,action='publish')))
        request=dict(self.q,action='check')
        run=dict(status='completed',head_sha=self.q['head'],conclusion='success',event='pull_request',path=path)
        for case in ([],[dict(run,head_sha=self.base)],[dict(run,path='other')],[dict(run,conclusion='skipped')]):
            self.runs=case
            with self.assertRaisesRegex(g.Refused,'project_ci_required'):
                g.dispatch(request)
        self.runs=[run]
        self.assertEqual(g.dispatch(request)['workflows'],1)
        with self.assertRaisesRegex(g.Refused,'repository_not_allowed'):
            g.policy('example/other')

    def test_preflight_before_publish_and_resume(self):
        tree=Path(self.q['path'])
        source,test='src/echo.mjs','tests/echo.test.mjs'
        text='export function echo(x){return x}'
        (tree/source).write_text(text)
        (tree/test).write_text('export {}')
        cases={role:dict(args=[i],expected=i) for i,role in enumerate(('muse','claw','dot','dot2'))}
        query=dict(op='build',repo=self.repo,session=self.q['session'],base='main',baseSha=self.base,repoId=77,
                   developer='codex',tester='antigravity',source=source,test=test,proposal='add',
                   preflight=dict(exportName='echo',cases=cases))
        pair=supervisor.digest(tree,source,test)[0]
        result=dict(ok=True,digest=pair,tests=2,reviews=dict(codex='PASS',antigravity='PASS'))
        self.trusted_echo_fixture()
        with patch.object(supervisor,'ROOT',Path(self.q['root'])),patch.object(supervisor,'git',return_value=self.q), \
             patch('duo.develop',return_value=result) as dev,patch.object(supervisor,'publish',side_effect=lambda *a:dict(ok=True)) as pub:
            with patch('duo.checked_run',return_value=dict(ok=False,tests=0)),self.assertRaisesRegex(Stop,'acceptance_failed'):
                supervisor.main(query)
            pub.assert_not_called()
            self.assertEqual(supervisor.main(query)['preflightTests'],4)
            query['op']='resume'
            for change in (None,dict(exportName='other',cases=cases)):
                with self.assertRaisesRegex(Stop,'approval_changed'):
                    supervisor.main(dict(query,preflight=change))
            with patch('duo.checked_run',return_value=dict(ok=False,tests=0)),self.assertRaisesRegex(Stop,'acceptance_failed'):
                supervisor.main(query)
            pub.assert_called_once()
            self.assertEqual(supervisor.main(query)['preflightTests'],4)
            self.assertEqual(pub.call_count,2)
            dev.assert_called_once()

    def test_resume_reviewed_without_models(self):
        query=dict(op='build',repo=self.repo,session=self.q['session'],base='main',baseSha=self.base,repoId=77,
                   developer='codex',tester='antigravity',source=self.names[0],test=self.names[1],proposal='add')
        pair=supervisor.digest(self.q['path'],*self.names)[0]
        result=dict(ok=True,digest=pair,tests=2,reviews=dict(codex='PASS',antigravity='PASS'))
        def call(op,req):
            if op=='prepare':
                return self.q
            try:
                return g.dispatch(dict(req,action=op,root=self.q['root']))
            except g.Refused as e:
                raise Stop(str(e))
        with patch.object(supervisor,'ROOT',Path(self.q['root'])),patch.object(supervisor,'git',side_effect=call), \
             patch.object(supervisor,'gh',return_value={'workflow_runs':[]}),patch('duo.develop',return_value=result) as dev:
            self.lose_reply=True
            self.assertTrue(supervisor.main(query)['resumable'])
            query['op']='resume'
            with self.assertRaisesRegex(Stop,'approval_changed'):
                supervisor.main(dict(query,proposal='different'))
            resumed=supervisor.main(query)
            self.assertTrue(resumed['ok'])
            self.assertIn('暂未',resumed['ciSummary'])
            self.assertEqual(self.posts,1)
            dev.assert_called_once()

    def test_publish_and_merge(self):
        self.q.update(g.dispatch(dict(self.q,action='publish')))
        self.assertEqual(self.setup_git('rev-parse',self.q['branch']+'~2'),self.base)
        self.assertEqual(self.setup_git('rev-parse','main'),self.base)
        self.assertEqual(self.setup_git('show',self.q['branch']+':src/demo.ts'),'export const n=3')
        self.assertNotIn(self.q['session'],self.q['branch'])
        self.assertEqual(len(self.q['commits']),2)
        self.assertTrue(g.dispatch(dict(self.q,action='check'))['ok'])
        self.assertFalse(self.merged)
        self.assertTrue(g.dispatch(dict(self.q,action='merge'))['merged'])
        with self.assertRaises(g.Refused): g.dispatch(dict(self.q,action='merge'))

    def test_latest_review_per_user_across_pages(self):
        self.q.update(g.dispatch(dict(self.q,action='publish')))
        def review(i,actor,state):
            return dict(id=i,user=dict(id=actor),state=state)
        deny=review(1,42,'CHANGES_REQUESTED')
        approve=review(101,42,'APPROVED')
        first=[deny]+[review(i,42,'COMMENTED') for i in range(2,101)]
        for later in ([],[review(101,43,'APPROVED')],[review(101,42,'PENDING')],
                      [approve,review(102,43,'CHANGES_REQUESTED')],
                      [approve,review(102,42,'CHANGES_REQUESTED')]):
            self.review_pages=[first,later]
            with self.assertRaisesRegex(g.Refused,'changes_requested'):
                g.dispatch(dict(self.q,action='merge'))
            self.assertFalse(self.merged)
        self.review_pages=[first,[approve,review(102,42,'COMMENTED'),review(103,43,'DISMISSED')]]
        self.assertTrue(g.dispatch(dict(self.q,action='merge'))['merged'])

    def test_incomplete_review_history_fails_closed(self):
        self.q.update(g.dispatch(dict(self.q,action='publish')))
        page=[dict(id=i,user=dict(id=42),state='COMMENTED') for i in range(1,101)]
        for tail in (page,{},[dict(id=101,user=None,state='CHANGES_REQUESTED')],
                     [dict(id=101,user=dict(id=42),state='UNKNOWN')]):
            self.review_pages=[page,tail]
            with self.assertRaisesRegex(g.Refused,'invalid_review_history'):
                g.dispatch(dict(self.q,action='merge'))
            self.assertFalse(self.merged)

    def test_frozen(self):
        self.q.update(g.dispatch(dict(self.q,action='publish')))
        for key in ('failed','changed','other'):
            setattr(self,key,True)
            with self.assertRaises(g.Refused): g.dispatch(dict(self.q,action='merge'))
            self.assertFalse(self.merged)
            setattr(self,key,False)
        for key,value in [('baseSha','a'*40),('head','b'*40),('repoId',3),('branch','main')]:
            with self.assertRaises(g.Refused): g.dispatch(dict(self.q,action='merge',**{key:value}))
        self.assertFalse(self.merged)

    def test_rejects(self):
        other=Path(self.q['path'])/'.env'
        other.write_text('hello')
        with self.assertRaises(g.Refused):g.dispatch(dict(self.q,action='publish'))
        other.unlink()
        with self.assertRaises(g.Refused):g.dispatch(dict(self.q,action='publish',body='https://discord.com/channels/1/2'))
        with self.assertRaises(g.Refused):g.dispatch(dict(self.q,action='publish',session='../demo'))
        with self.assertRaises(g.Refused):g.dispatch(dict(self.q,action='publish',repo='another/demo'))
        (Path(self.q['path'])/self.names[0]).write_text('altered')
        with self.assertRaises(g.Refused):g.dispatch(dict(self.q,action='publish'))
        self.assertEqual(self.setup_git('branch','--list'),' * main'.strip())
if __name__=='__main__': main()
