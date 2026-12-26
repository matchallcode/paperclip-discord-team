"""Real Git fast-forward, stale-head refusal and lost push recovery."""
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

import gitops as g
import test_gitops as fixtures


class TestRepair(TestCase):
    setup_git=fixtures.TestGit.setup_git

    def mock_api(self,route,*args,**kwargs):
        reply=fixtures.TestGit.mock_api(self,route,*args,**kwargs)
        if route.endswith('/pulls/4'):
            reply['commits']=int(self.setup_git('rev-list','--count',self.base+'..'+self.q['branch']))
        return reply

    def setUp(self):
        fixtures.TestGit.setUp(self)
        self.q['action']='publish'
        self.old=dict(g.dispatch(self.q),hashes=self.q['hashes'].copy())
        self.q['previousDelivery']=self.old
        self.change(0,'export const n=4')

    def change(self,index,text):
        f=self.names[index]
        (Path(self.q['path'])/f).write_text(text)
        self.q['hashes'][f]=g.digest(text.encode())

    def test_repairs_follow_same_pr_and_commit_chain(self):
        second=g.dispatch(self.q)
        self.assertEqual(second,g.dispatch(self.q))
        self.assertEqual(second['number'],self.old['number'])
        self.assertEqual(self.setup_git('rev-parse',second['head']+'~'),self.old['head'])
        self.assertEqual(len(second['commits']),3)
        self.q['previousDelivery']=dict(second,hashes=self.q['hashes'].copy())
        self.change(1,'test1')
        self.change(0,'export const n=5')
        third=g.dispatch(self.q)
        self.assertEqual(self.setup_git('rev-parse',third['head']+'~2'),second['head'])
        self.assertEqual(len(third['commits']),5)
        self.assertEqual(self.posts,1)
        self.assertTrue(g.dispatch(dict(self.q,**third,action='merge'))['merged'])

    def test_unrelated_or_stale_changes_refused(self):
        self.changed=True
        with self.assertRaisesRegex(g.Refused,'pr_changed_or_closed'):
            g.dispatch(self.q)
        self.changed=False
        self.old['number']+=1
        with self.assertRaisesRegex(g.Refused,'invalid_prior_delivery'):
            g.dispatch(self.q)
        self.old['number']-=1
        self.setup_git('update-ref','refs/heads/'+self.q['branch'],self.base)
        with self.assertRaisesRegex(g.Refused,'pr_changed_or_closed'):
            g.dispatch(self.q)
        self.assertEqual(self.setup_git('rev-parse',self.q['branch']),self.base)

    def test_lost_push_response(self):
        original=g.Job.git
        def lose(job,*args,**kw):
            result=original(job,*args,**kw)
            if args[0]=='push':
                raise g.Refused('reply_lost')
            return result
        with patch.object(g.Job,'git',lose),self.assertRaisesRegex(g.Refused,'reply_lost'):
            g.dispatch(self.q)
        remote=self.setup_git('rev-parse',self.q['branch'])
        self.assertNotEqual(remote,self.old['head'])
        self.assertEqual(g.dispatch(self.q)['head'],remote)
        self.assertEqual(self.posts,1)

    def test_concurrent_rewind_cannot_be_overwritten(self):
        original=g.Job.git
        def rewind(job,*args,**kw):
            if args[0]=='push':
                self.setup_git('update-ref','refs/heads/'+self.q['branch'],self.base)
            return original(job,*args,**kw)
        with patch.object(g.Job,'git',rewind),self.assertRaisesRegex(g.Refused,'git_push_failed'):
            g.dispatch(self.q)
        self.assertEqual(self.setup_git('rev-parse',self.q['branch']),self.base)
        self.assertEqual(self.posts,1)
