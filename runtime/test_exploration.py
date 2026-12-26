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

    def test_follows_imports_and_discovers_reverse_test_beyond_sample(self):
        self.write('service/codec.py','from .helpers import normalize\ndef decode(data):\n    return normalize(data)\n')
        self.write('service/helpers.py','def normalize(value):\n    return value.strip()\n')
        self.write('elsewhere/test_integration.py','import service.public as feature\n')
        for n in range(142):
            self.write(f'z{n}.py','def unrelated(): pass\n')
        self.git('add','.')
        self.git('commit','-m','graph')
        r=explore(self.repo,self.git('rev-parse','HEAD'),'优化 displaySummary')
        for p in ['service/codec.py','service/helpers.py','elsewhere/test_integration.py [test]']:
            self.assertIn(p,r['outline'])
        self.assertIn('service/public.py -> service/codec.py',r['context'])
        self.assertIn('service/codec.py -> service/helpers.py',r['context'])
        self.assertIn('displaySummary(data)',r['context'])
        self.assertIn('normalize(data)',r['context'])
        self.assertNotIn('displaySummary(data)',r['outline'])

    def test_ecmascript_relative_js_suffix_and_no_unfiltered_excerpts(self):
        self.write('src/front.ts','import { encodeRow } from "./lib/codec.js"\n'
                   'export function renderBoard(value: string) {\n'
                   '    return encodeRow(value, "never_visible") // raw_message\n}\n')
        self.write('src/lib/codec.ts','export function encodeRow(value: string, label: string) {}\n')
        self.write('src/secret.ts','export function encodeRow() {}\n')
        self.git('add','.')
        self.git('commit','-m','typescript')
        r=explore(self.repo,self.git('rev-parse','HEAD'),'优化 renderBoard')
        self.assertIn('src/front.ts -> src/lib/codec.ts',r['context'])
        for marker in ['never_visible','raw_message','secret.ts']:
            self.assertNotIn(marker,str(r))

    def test_chinese_task_finds_transport_and_test_without_alias_noise(self):
        self.write('src/video_qos.rs','pub fn update_bitrate(delay: u32) {}\n')
        self.write('src/tests/budget.rs','use crate::video_qos::update_bitrate;\n')
        for i in range(120):
            self.write('demo/file%d.rs'%i,'pub fn demo() {}\n')
        self.git('add','.')
        self.git('commit','-m','chinese')
        r=explore(self.repo,self.git('rev-parse','HEAD'),'本机团队 demo 优化视频弱网码率控制和延迟')
        self.assertIn('src/video_qos.rs',r['outline'].splitlines()[0])
        self.assertIn('src/tests/budget.rs [test]',r['outline'])
        self.assertIn('src/tests/budget.rs -> src/video_qos.rs',r['context'])

    def test_explicit_file_ranked_above_common_path_matches(self):
        for n in range(0,120):
            self.write(f'service/file{n}.py','def service_handler(): pass')
        self.write('service/test_feature_detail.py','def test_sample(): pass')
        self.git('add','.')
        self.git('commit','-m','test ranking')
        result=explore(self.repo,self.git('rev-parse','HEAD'),'请只读检查 service/test_feature_detail.py 相关测试')
        self.assertTrue(result['outline'].startswith('service/test_feature_detail.py [test]'))
