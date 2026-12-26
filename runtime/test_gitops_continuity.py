"""Exercise actual bare Git and linked submodule snapshots without network."""
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
import tempfile

import gitops as g
import local_snapshot as local
import test_gitops_multi as fixtures


def git(cwd,*args):
    return g.run([g.GIT,'-C',str(cwd),*args]).decode().strip()


def setup_link(root,checkout):
    lib=root/'lib'
    lib.mkdir()
    git(lib,'init','-b','main','--template=')
    (lib/'lib.py').write_text('upstream')
    git(lib,'add','lib.py')
    git(lib,'commit','-m','upstream')
    git(checkout,'-c','protocol.file.allow=always','submodule','add','-q',str(lib),'lib/module')
    git(checkout,'commit','-m','gitlink')
    path=checkout/'lib/module'
    git(path,'checkout','--detach')
    (path/'lib.py').write_text('uncommitted')
    return path


class LinkTests(TestCase):
    setUp=fixtures.TestMulti.setUp
    setup_git=fixtures.TestMulti.setup_git
    mock_api=fixtures.TestMulti.mock_api
    local=fixtures.TestMulti.local

    def setup_links(self):
        self.link=setup_link(self.root,self.remote)
        self.q['baseSha']=self.base=self.setup_git('rev-parse','HEAD')
        self.tree=self.root/'local'
        self.sid='1234567890123456789'
        self.assignments={'codex':['app/index.ts'],'antigravity':['tests/basic.py']}

    def test_local_branch_preserves_gitlink(self):
        self.setup_links()
        self.assertEqual(local.check_scope(self.remote,self.base,[]),['lib/module/'])
        local.prepare(self.remote,self.tree,self.base)
        self.assertEqual((self.tree/'lib/module/lib.py').read_text(),'upstream')
        self.assertFalse((self.tree/'lib/module/.git').exists())
        hashes={}
        for (name,) in self.assignments.values():
            (self.tree/name).parent.mkdir()
            (self.tree/name).write_text('test')
            hashes[name]=g.digest(b'test')
        out=local.deliver(self.remote,self.tree,self.base,self.sid,self.assignments,hashes)
        self.assertEqual(self.setup_git('rev-parse',out['head']+':lib/module'),
                         self.setup_git('rev-parse',self.base+':lib/module'))
        self.assertEqual((self.link/'lib.py').read_text(),'uncommitted')
        self.assertEqual(self.setup_git('rev-parse','HEAD'),self.base)

    def test_local_scope_rejects_edits_drift_and_missing_modules(self):
        self.setup_links()
        for bad in ('lib/module/lib.py','Lib/module/new.py','lib/MODULE/other.ts'):
            with self.assertRaisesRegex(g.Refused,'submodule_read_only'):
                local.check_scope(self.remote,self.base,[bad])
        git(self.link,'commit','--allow-empty','-m','drift')
        with self.assertRaisesRegex(g.Refused,'submodule_commit_mismatch'):
            local.prepare(self.remote,self.tree,self.base)
        self.link.rename(self.root/'moved')
        with self.assertRaisesRegex(g.Refused,'submodule_not_initialized'):
            local.prepare(self.remote,self.tree,self.base)

    def test_github_snapshot_includes_module_but_disallows_writes(self):
        self.setup_links()
        info=self.local()
        work=Path(info['path'])
        self.assertEqual((work/'lib/module/lib.py').read_text(),'upstream')
        self.q.update(info,session='1234567890123456790',action='publish')
        self.q['hashes']={}
        for item,name in zip(self.q['files'],('lib/module/change.py','main.py')):
            item['paths']=[name]
            (work/name).write_text('sample')
            self.q['hashes'][name]=g.digest(b'sample')
        with self.assertRaisesRegex(g.Refused,'submodule_read_only'):
            g.dispatch(self.q)


class FollowTests(TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()
        self.remote=self.root/'upstream'
        self.remote.mkdir()
        self.cwd=self.root/'work'
        self.repo='owner/demo'
        self.url='https://github.com/'+self.repo+'.git'
        git(self.remote,'init','-b','main','--template=')
        (self.remote/'main.py').write_text('base')
        (self.remote/'.gitignore').write_text('cache.py\n')
        git(self.remote,'add','.')
        git(self.remote,'commit','-m','base')
        self.base=git(self.remote,'rev-parse','HEAD')
        git(self.root,'clone','--no-local','--template=',str(self.remote),str(self.cwd))
        git(self.cwd,'remote','set-url','origin',self.url)
        (self.remote/'main.py').write_text('merged')
        git(self.remote,'commit','-am','change')
        self.tip=git(self.remote,'rev-parse','HEAD')

    def follow(self):
        # Only rewrite the exact verified URL to the local fixture.
        def run(args,*a,**kw):
            if self.url in args:
                args=[g.GIT,'-c','protocol.file.allow=always',*[
                    self.remote.as_uri() if s==self.url else s for s in args[1:]]]
            return g.run(args,*a,**kw)
        with patch.object(local,'run',side_effect=run):
            return local.follow(self.cwd,'main',self.base,self.tip,self.repo)

    def test_exact_ff_and_no_hooks(self):
        marker=self.root/'hook-ran'
        hooks=self.cwd/'.git/hooks'
        hooks.mkdir(exist_ok=True)
        for name in ('post-merge','reference-transaction'):
            hook=hooks/name
            hook.write_text(f'#!/bin/sh\ntouch "{marker}"\nexit 1\n')
            hook.chmod(0o755)
        self.assertIn('已快进',self.follow())
        self.assertEqual(git(self.cwd,'rev-parse','HEAD'),self.tip)
        self.assertEqual((self.cwd/'main.py').read_text(),'merged')
        self.assertFalse(marker.exists())

    def test_preserve_dirty_index_and_untracked(self):
        new=self.cwd/'local.py'
        new.write_text('mine')
        self.assertIn('未提交',self.follow())
        git(self.cwd,'add','local.py')
        new.write_text('later')
        self.assertIn('未提交',self.follow())
        self.assertEqual(git(self.cwd,'rev-parse','HEAD'),self.base)
        self.assertEqual(git(self.cwd,'show',':local.py'),'mine')
        self.assertEqual(new.read_text(),'later')

    def test_preserve_hidden_and_ignored_files(self):
        git(self.cwd,'update-index','--assume-unchanged','main.py')
        self.assertIn('索引',self.follow())
        git(self.cwd,'update-index','--no-assume-unchanged','main.py')
        (self.cwd/'cache.py').write_text('local')
        (self.remote/'cache.py').write_text('upstream')
        git(self.remote,'add','-f','cache.py')
        git(self.remote,'commit','-m','conflict')
        self.tip=git(self.remote,'rev-parse','HEAD')
        self.assertIn('未确认',self.follow())
        self.assertEqual((self.cwd/'cache.py').read_text(),'local')
        self.assertEqual(git(self.cwd,'rev-parse','HEAD'),self.base)

    def test_refuse_other_branch_remote_or_advanced_target(self):
        git(self.cwd,'checkout','-b','feature')
        self.assertIn('分支',self.follow())
        git(self.cwd,'checkout','main')
        git(self.cwd,'remote','set-url','origin',self.url+'other')
        self.assertIn('来源',self.follow())
        git(self.cwd,'remote','set-url','origin',self.url)
        git(self.remote,'commit','--allow-empty','-m','advanced')
        self.assertIn('再次变化',self.follow())
        self.assertEqual(git(self.cwd,'rev-parse','HEAD'),self.base)


class ManifestSafety(TestCase):
    def test_known_build_manifests_only(self):
        for name in ('package.json','client/pubspec.yaml','pyproject.toml','Cargo.toml',
                     'server/pom.xml','build.gradle','packages/ui/tsconfig.build.json'):
            self.assertEqual(g.source_path(name),name)
        for name in ('service-account.json','api.yaml','deployment.toml','local.properties',
                     'secrets/package.json','runtime/trial.json','private/pom.xml'):
            with self.assertRaises(g.Refused):
                g.source_path(name)
        with self.assertRaises(g.Refused):
            g.public_text('{"my_access_token": "example-value"}',200)
