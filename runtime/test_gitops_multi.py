"""GitHub is mocked; snapshots, grouped commits and recovery use local Git."""
from pathlib import Path
from unittest import TestCase
import gitops as g
import test_gitops as fixtures


class TestMulti(TestCase):
    setup_git=fixtures.TestGit.setup_git
    setUp=fixtures.TestGit.setUp

    def mock_api(self,route,*args,**kwargs):
        result=fixtures.TestGit.mock_api(self,route,*args,**kwargs)
        if isinstance(result,dict) and 'changed_files' in result:
            result['changed_files']=getattr(self,'count',4)
        return result

    def local(self):
        query=dict(self.q,session='1234567890123456790',action='prepare')
        return g.Job(query).prepare_local(self.remote)

    def test_detached_local_commit(self):
        self.setup_git('commit','--allow-empty','-m','second')
        self.q['baseSha']=self.base=self.setup_git('rev-parse','HEAD')
        (self.remote/'README.md').write_text('unpublished')
        self.setup_git('add','README.md')
        (self.remote/'private.txt').write_text('untracked')
        self.setup_git('config','core.hooksPath',str(self.root/'hooks'))
        hook=self.root/'hooks/post-checkout'
        hook.parent.mkdir()
        hook.write_text('#!/bin/sh\ntouch hook-ran\n')
        hook.chmod(0o755)
        info=self.local()
        tree=Path(info['path'])
        self.assertEqual((tree/'README.md').read_text(),'base')
        self.assertEqual([p.name for p in tree.iterdir()],['README.md'])
        self.assertFalse((self.remote/'hook-ran').exists())
        self.assertEqual(self.setup_git('show',':README.md'),'unpublished')
        self.assertEqual(self.setup_git('rev-parse','HEAD'),self.base)
        self.assertFalse((tree.parent/'.gitops'/tree.name/'objects.git/objects/info/alternates').exists())

    def test_stale_local_base(self):
        self.q['baseSha']='f'*40
        with self.assertRaisesRegex(g.Refused,'base_changed'):
            self.local()

    def test_publish_retry_and_merge(self):
        info=self.local()
        self.q.update(info,session='1234567890123456790')
        root=Path(info['path'])
        groups=[['src/clock.ts','tests/clock.test.ts'],['runtime/clock.py','runtime/test_clock.py']]
        self.q['hashes']={}
        for f,paths in zip(self.q['files'],groups):
            f['paths']=paths
            for name in paths:
                p=root/name
                p.parent.mkdir(exist_ok=True)
                p.write_text('sample')
                self.q['hashes'][name]=g.digest(p.read_bytes())
        request=dict(self.q,action='publish')
        self.lose_reply=True
        with self.assertRaisesRegex(g.Refused,'pr_creation_unknown'):
            g.dispatch(request)
        result=g.dispatch(request)
        self.assertEqual(self.posts,1)
        for commit,paths in zip(result['commits'],groups):
            self.assertEqual(commit['paths'],paths)
            self.assertEqual(self.setup_git('diff','--name-only',commit['sha']+'~',commit['sha']).splitlines(),paths)
        self.q.update(result)
        self.count=2
        with self.assertRaisesRegex(g.Refused,'pr_changed_or_closed'):
            g.dispatch(dict(self.q,action='check'))
        self.count=4
        self.assertTrue(g.dispatch(dict(self.q,action='merge'))['merged'])

    def test_assignment_overlap_and_non_source(self):
        for path in ['docs/example.md','lib/core.dart','app/widget.swift','tests/io.rs']:
            self.assertEqual(g.source_path(path),path)
        for path in ['.github/workflows/a.yml','../dir/a.ts','secrets/example.py','lib/.env','vendor/pkg/source.rs']:
            with self.assertRaises(g.Refused):
                g.source_path(path)
        self.q['files'][0]['paths'].append(self.names[1].upper().replace('.TS','.ts'))
        with self.assertRaisesRegex(g.Refused,'invalid_paths'):
            g.dispatch(dict(self.q,action='publish'))
