"""Approved test runner. No credentials, repository access or real network."""
from pathlib import Path
import sys
import tempfile
from unittest import TestCase, skipUnless
from unittest.mock import patch

import full_suite as suite
from execute import Stop


class FullSuite(TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source=Path(temp.name)/'project'
        self.source.mkdir()
        (self.source/'input').write_text('original')

    def test_rejects_empty_or_nonargv(self):
        for cmds in ([], [['']], ['pnpm verify'], [['/bin/sh']], [['../x']], [['x','bad\n']]):
            with self.assertRaisesRegex(Stop,'invalid_suite'):
                suite.verify(self.source,cmds)

    def test_rejects_link(self):
        (self.source/'link').symlink_to('input')
        with self.assertRaisesRegex(Stop,'invalid_suite_tree'):
            suite.verify(self.source,[['true']])

    @patch('full_suite._run')
    @patch('full_suite._environment',return_value={})
    def test_repeat_only_install_in_sandbox_for_native(self,env,run):
        native=[['pnpm','test:mac']]
        result=suite.verify(self.source,[suite.INSTALL,['pnpm','verify']],native=native)
        self.assertEqual(result,dict(ok=True,suites=3))
        self.assertEqual([a.args[1] for a in run.call_args_list],
                         [suite.INSTALL,['pnpm','verify'],suite.INSTALL,*native])
        self.assertEqual([a.kwargs.get('sealed',True) for a in run.call_args_list],
                         [True,True,True,False])
        self.assertNotEqual(run.call_args_list[1].args[0],run.call_args_list[2].args[0])

    @skipUnless(sys.platform=='darwin','macOS sandbox')
    def test_fresh_tree_and_private_environment(self):
        marker=self.source.parent/'marker'
        marker.write_text('offline')
        probe="""
const fs=require('node:fs'),assert=require('node:assert/strict')
assert.equal(process.env.TEST_OWNER_PRIVATE,undefined)
assert.throws(()=>fs.readFileSync(process.argv[1]),{code:'EPERM'})
assert.throws(()=>fs.writeFileSync(process.argv[1],'bad'),{code:'EPERM'})
fs.writeFileSync('input','test')
"""
        with patch.dict('os.environ',TEST_OWNER_PRIVATE='must stay private'):
            self.assertEqual(suite.verify(self.source,[['node','-e',probe.replace('\n',';'),str(marker)]]),
                             dict(ok=True,suites=1))
        self.assertEqual((self.source/'input').read_text(),'original')
        self.assertEqual(marker.read_text(),'offline')

    def test_only_numeric_summary_leaves_runner(self):
        output='ℹ fail 0\nℹ skipped 2\nOK\nsecret\n Tests  123 passed (123)\nℹ pass 17\n# pass 10\nRan 32 tests in 4s\n'
        self.assertEqual(suite._counts(output.encode()), {'vitest':[123],'vitest_all_passed':123,'node':[17,10],'unittest':[32],
                           'node_fail':[0],'node_skipped':[2],'unittest_ok':True,
                           'unittest_pass':32,'unittest_fail':0,'unittest_skipped':0})
