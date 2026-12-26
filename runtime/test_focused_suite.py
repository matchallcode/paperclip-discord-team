from unittest import TestCase
from unittest.mock import patch
from pathlib import Path
import tempfile
from execute import Stop
import focused_suite as fs


class FocusedSuite(TestCase):
    def test_fixed_paths_and_repo_only(self):
        opts=dict(repo='matchallcode/paperclip-discord-team',visibility='public')
        for name in ['runtime/test_*.py','runtime/test_[abc].py','runtime/test_a.py\n',
                     '../tests/a.test.ts','tests/--run.test.ts','tests/a?.test.ts',
                     'tests/../../foo.test.ts','tests/*.test.ts','tests/a b.test.ts']:
            with self.assertRaisesRegex(Stop,'focused_path'):
                fs.verify('.', [name], **opts)
        for changes in (dict(visibility='private'),dict(repo='other/team')):
            with self.assertRaisesRegex(Stop,'focused_repo'):
                fs.verify('.', ['tests/a.test.ts'], **dict(opts,**changes))

    def test_numeric_counts_only(self):
        for framework,data in [('unittest',b'secret\nRan 4 tests in 0.1s\n\nFAILED (failures=1, skipped=1)\n'),
                               ('vitest',b'secret\n   Tests  1 failed | 2 passed | 1 skipped (4)\n')]:
            self.assertEqual(fs._summary(framework,data,1),dict(framework=framework,passed=2,failed=1,skipped=1))
            with self.assertRaises(Stop):
                fs._summary(framework,data,0)
        for data in (b'',b'Tests 0 passed (0)',b'Tests 1 passed (3)',b'Tests 2 passed (2)\nTests 2 passed (2)'):
            with self.assertRaises(Stop):
                fs._summary('vitest',data,0)

    @patch('focused_suite.suite._run')
    @patch('focused_suite.suite._environment',return_value={'PATH':'/usr/bin'})
    @patch('focused_suite._test')
    def test_fresh_trees_with_single_offline_install(self,execute,env,install):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            paths=['runtime/test_a.py','tests/a.test.ts']
            for name in paths:
                (root/name).parent.mkdir()
                (root/name).touch()
            fs.verify(root,paths,repo='matchallcode/paperclip-discord-team',visibility='public')
            a,b=execute.call_args_list
            self.assertNotEqual(a.args[0],b.args[0])
            self.assertEqual(a.args[2],['python3','-B','-m','unittest','discover','-s','runtime','-p','test_a.py'])
            self.assertEqual(b.args[2],['pnpm','exec','vitest','run','tests/a.test.ts'])
            install.assert_called_once_with(b.args[0],fs.suite.INSTALL,env.return_value,'install')
