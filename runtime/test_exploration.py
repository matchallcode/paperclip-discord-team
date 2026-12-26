"""No credentials, checkout, network or model calls."""
from pathlib import Path
import tempfile
from unittest import TestCase

from exploration import explore
from gitops import GIT, Refused, run


class Exploration(TestCase):
    def git(self,*args):
        return run([GIT,'-C',str(self.repo),*args]).decode().strip()

    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo=Path(temp.name).resolve()
        self.git('init','--template=','-b','main')
        self.write('AGENTS.md','Prefer the existing suite.\nAPI_KEY: blocked_value\n')
        self.write('service/AGENTS.md','Run client checks.\n')
        self.write('service/public.py','from service.codec import decode\ndef displaySummary(data):\n    return decode(data)\n')
        self.write('service/tests/test_output.py','from service.public import displaySummary\n')
        self.write('service/package.json','{"dependencies":{"vitest":"*"},"scripts":{"test":"do not execute"}}')
        self.write('private/example.ts','export function displaySummary() {}\n')
        self.write('service/config.ts','const PASSWORD = "blocked_value"\n')
        self.write('.env','displaySummary=blocked_value')
        self.write('bad\nname.ts','export function displaySummary() {}\n')
        (self.repo/'linked.ts').symlink_to(self.repo/'service/config.ts')
        self.git('add','.')
        self.git('commit','-m','fixture')
        self.head=self.git('rev-parse','HEAD')

    def write(self,path,body):
        p=self.repo/path
        p.parent.mkdir(exist_ok=True,parents=True)
        p.write_text(body)

    def test_reads_only_pinned_source_conventions_tests_and_imports(self):
        self.write('service/public.py','def staged_value(): pass\n')
        self.git('add','service/public.py')
        self.write('service/public.py','def unstaged_value(): pass\n')
        self.write('untracked.ts','const displaySummary=1\n')
        index=self.repo/'.git/index'
        before=index.read_bytes()
        r=explore(self.repo,self.head,'fix displaySummary')
        self.assertEqual(before,index.read_bytes())
        self.assertEqual(set(r),{'outline','context'})
        self.assertIn('service/public.py displaySummary:2',r['outline'])
        self.assertIn('service/tests/test_output.py [test]',r['outline'])
        self.assertNotIn('existing suite',r['outline'])
        for term in ['service.codec','existing suite','Run client checks','vitest','scripts test']:
            self.assertIn(term,r['context'])
        for term in ['blocked_value','PASSWORD','private/','linked.ts','untracked','staged_value',
                     'bad\nname.ts','.env','do not execute',str(self.repo)]:
            self.assertNotIn(term,str(r))

    def test_bad_commit_and_revision_syntax_rejected(self):
        for ref in ('HEAD~1','--help','0'*40):
            with self.assertRaisesRegex(Refused,'base_changed'):
                explore(self.repo,ref,'fix displaySummary')

    def test_large_tree_symbol_matches_outrank_incidental_paths(self):
        for i in range(125):
            self.write('report%d.ts'%i,'export function render%d() {}\n'%i)
        self.git('add','.')
        self.git('commit','-m','extra')
        sha=self.git('rev-parse','HEAD')
        r=explore(self.repo,sha,'修复 displaySummary 报告')
        self.assertIn('service/public.py',r['outline'].splitlines()[0])
        self.assertIn('service/tests/test_output.py',r['outline'].splitlines()[1])
        self.assertLessEqual(len(r['outline']),1600)
        self.assertLessEqual(len(r['context']),12000)
        self.assertEqual(explore(self.repo,sha,'修复 displaySummary 报告'),r)

    def test_cjk_path_hints_and_binary_omission(self):
        self.write('lib/connection.rs','pub fn establish() {}\n')
        self.write('lib/connection.py','\0binary')
        self.git('add','.')
        self.git('commit','-m','more')
        r=explore(self.repo,self.git('rev-parse','HEAD'),'修复连接')
        self.assertIn('lib/connection.rs establish:1',r['outline'].splitlines()[0])
        self.assertNotIn('lib/connection.py',r['outline'])
