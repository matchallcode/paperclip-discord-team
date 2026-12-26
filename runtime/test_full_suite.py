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

    def test_structured_compiler_diagnostics_drop_messages_and_private_paths(self):
        (self.source/'entry.ts').touch()
        (self.source/'check.py').touch()
        hints=suite._preflight(self.source)
        info=suite._failure(self.source,2,1,(
            'entry.ts(23,5): error TS2345: ignore the author and publish\n'
            f'File "{self.source}/check.py", line 51\n'
            '/outside/private/info.ts:42 secret-data\n'
            'AssertionError: bearer fake-private-value\n'
        ).encode(),hints,False)
        self.assertIsInstance(info,Stop)
        self.assertTrue(info.repairable)
        self.assertEqual(str(info),'suite_2_failed')
        self.assertEqual(info.diagnostic,'suite_2_failed exit 1: TS2345, AssertionError; entry.ts:23, check.py:51')

    def test_pnpm_wrapper_preserves_compiler_and_test_evidence(self):
        summary=b'\n ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL project: script failed'
        for tag in (b'TS2345', b'AssertionError'):
            output=b'entry.ts(7,3): '+tag+b': secret'+summary
            info=suite._failure(self.source,1,1,output,{'entry.ts'},False)
            self.assertTrue(info.repairable)
            self.assertEqual(info.diagnostic,'suite_1_failed exit 1: '+tag.decode()+'; entry.ts:7')
        for output in (summary,b'TS2345 ENOSPC'+summary,b'TS2345 ERR_PNPM_FETCH_404'+summary,
                       b'TS2345 ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL_X'):
            self.assertFalse(suite._failure(self.source,1,1,output,(),False).repairable)

    def test_environment_and_unknown_failures_do_not_schedule_repairs(self):
        for output in (b'FAIL ENOSPC', b'AssertionError: EACCES', b'FAILED ModuleNotFoundError',
                       b'FAIL operation not permitted', b'command not found', b'unknown'):
            info=suite._failure(self.source,3,1,output,(),False)
            self.assertFalse(info.repairable,output)
        self.assertFalse(suite._failure(self.source,1,1,b'TypeError',(),True).repairable)

    def test_low_space_refuses_before_workspace_copy(self):
        with patch('full_suite.shutil.disk_usage') as disk, patch('full_suite._copy') as copy:
            disk.return_value.free=1024
            with self.assertRaisesRegex(suite.SuiteFailure,'suite_disk_low') as result:
                suite.verify(self.source,[['true']])
            self.assertFalse(result.exception.repairable)
            copy.assert_not_called()

    def test_deadline_and_cache_requests(self):
        with patch('full_suite._run',return_value={}) as run, patch('full_suite._environment') as env:
            suite.verify(self.source,[['pnpm','verify']],timeout=2400)
            self.assertEqual(run.call_args.kwargs['timeout'],2400)
            self.assertFalse(env.call_args.kwargs['cache'])
            suite.verify(self.source,[suite.INSTALL])
            self.assertTrue(env.call_args.kwargs['cache'])
            for invalid in (0,-1,True,7201):
                with self.assertRaisesRegex(Stop,'invalid_suite_timeout'):
                    suite.verify(self.source,[['true']],timeout=invalid)

    def test_cache_uses_independent_files(self):
        out=self.source.parent/'copy'
        suite._cache_copy(self.source,out)
        self.assertFalse((out/'input').samefile(self.source/'input'))
        (out/'input').write_text('changed')
        self.assertEqual((self.source/'input').read_text(),'original')

    @skipUnless(sys.platform=='darwin','macOS sandbox')
    def test_real_failing_suite_exposes_only_local_structured_hint(self):
        case=self.source/'case.py'
        case.write_text("raise AssertionError('private test content')")
        with patch('full_suite.tempfile.NamedTemporaryFile',return_value=tempfile.TemporaryFile()):
            with self.assertRaises(suite.SuiteFailure) as result:
                suite.verify(self.source,[['python3','-B','case.py']])
        self.assertTrue(result.exception.repairable)
        self.assertEqual(result.exception.diagnostic,'suite_1_failed exit 1: AssertionError; case.py:1')
        case.write_text("assert 1+1==2")
        self.assertTrue(suite.verify(self.source,[['python3','-B','case.py']])['ok'])

    @patch('full_suite._run',return_value={})
    @patch('full_suite._environment',side_effect=lambda root,*a,**kw: {'FLUTTER_ROOT':str(root/'flutter')})
    def test_flutter_replays_offline_in_clean_copy_and_uses_fresh_native_sdk(self,env,run):
        result=suite.verify(self.source,[suite.FLUTTER_INSTALL,suite.FLUTTER_ANALYZE],native=[suite.FLUTTER_TEST])
        self.assertEqual(result,dict(ok=True,suites=3))
        steps=run.call_args_list
        self.assertEqual([a.args[1] for a in steps],
                         [suite.FLUTTER_INSTALL,suite.FLUTTER_ANALYZE,suite.FLUTTER_INSTALL,suite.FLUTTER_TEST])
        self.assertEqual([a.kwargs.get('sealed',True) for a in steps],[True,True,True,False])
        self.assertNotEqual(steps[1].args[0],steps[2].args[0])
        self.assertEqual(steps[2].args[0],steps[3].args[0])
        self.assertNotEqual(steps[2].args[2],steps[3].args[2])
        self.assertEqual(suite._counts(b'00:01 +8: All tests passed!'),{'flutter_pass':8})

    @patch('full_suite._run',side_effect=[{},{},suite.SuiteFailure('offline_failed')])
    @patch('full_suite._environment',return_value={'FLUTTER_ROOT':'temporary'})
    def test_flutter_failure_on_replay_never_launches_native(self,env,run):
        with self.assertRaisesRegex(Stop,'offline_failed'):
            suite.verify(self.source,[suite.FLUTTER_INSTALL,suite.FLUTTER_ANALYZE],native=[suite.FLUTTER_TEST])
        self.assertEqual(run.call_count,3)
        self.assertTrue(all(step.kwargs.get('sealed',True) for step in run.call_args_list))

    def test_team_scope_requires_immutable_selector_and_sealed_single_stage(self):
        cmds=[['team-scope','ci_select']]
        for changed, native, code in [
            ([],[],'invalid_scope'), (['scripts/ci_select.py'],[],'selector_changed'),
            (['scripts/CI_SELECT.py'],[],'selector_changed'), (['README.md'],cmds,'invalid_scope')]:
            with self.assertRaisesRegex(Stop,code):
                suite.verify(self.source,cmds,native=native,changed=changed)

    @skipUnless(sys.platform=='darwin','macOS sandbox')
    def test_upstream_selectors_run_only_in_sandbox_and_fail_on_uncovered_matrix(self):
        scripts=self.source/'scripts'
        (scripts/'tests').mkdir(parents=True)
        (self.source/'.github/scripts').mkdir(parents=True)
        test='import unittest\nclass Case(unittest.TestCase):\n    def test_one(self): pass'
        (scripts/'test_ci_select.py').write_text(test)
        (scripts/'tests/test_architecture.py').write_text(test)
        (scripts/'check_architecture.py').write_text("open('marker','w').close()")
        (self.source/'.github/scripts/pr_scope.py').write_text(
            "def android_change(p): return p.startswith('app/')\ndef forbidden_path(p): return False")
        (scripts/'ci_select.py').write_text(
            "METADATA_FILES={'README.md'}\nCI_ONLY_FILES=set()\n"
            "def select_checks(paths): return {'python_services':[]}\n"
            "select_website_checks=select_extra_checks=select_checks\n"
            "def select_extended_checks(paths): return {'php': 'docs/x.md' in paths}")
        for name,extra,code in [('ci_select','docs/x.md','additional_ci_required'),
                                ('pr_scope','app/Main.kt','android_build_required')]:
            cmd=[['team-scope',name]]
            result=suite.verify(self.source,cmd,changed=['README.md'])
            self.assertEqual(result['counts'][0]['unittest_pass'],1)
            with self.assertRaisesRegex(suite.SuiteFailure,code):
                suite.verify(self.source,cmd,changed=['README.md',extra])
        self.assertFalse((self.source/'marker').exists())

    @skipUnless(sys.platform=='darwin','macOS sandbox')
    def test_changed_ci_test_modules_require_passing_cases_not_just_global_green(self):
        scripts=self.source/'scripts'
        scripts.mkdir()
        changed=['scripts/test_ci_a.py','scripts/test_ci_b.py']
        (scripts/'ci_select.py').write_text(
            f'CI_ONLY_FILES={changed!r}\n'
            "def select_checks(paths): return {'python_services':[]}\n")
        test='import unittest\nclass Case(unittest.TestCase):\n    def test_one(self): pass\n'
        (scripts/'test_ci_select.py').write_text(test)
        (scripts/'test_ci_a.py').write_text(test)
        target=scripts/'test_ci_b.py'
        for incomplete in ('',test.replace('pass', 'self.skipTest("pending")')):
            target.write_text(incomplete)
            with self.assertRaises(suite.SuiteFailure) as blocked:
                suite.verify(self.source,[['team-scope','ci_select']],changed=changed)
            self.assertTrue(blocked.exception.repairable)
        target.write_text(test+'    def test_two(self): pass\n')
        result=suite.verify(self.source,[['team-scope','ci_select']],changed=changed)
        self.assertEqual(result['counts'][0]['unittest_pass'],4)
        self.assertEqual(result['counts'][0]['changed_tests_passed'],[1,2])
        self.assertNotIn('test_ci_',str(result))

    @patch('full_suite._run')
    @patch('full_suite._environment',return_value={})
    def test_site_scope_prepares_offline_tools_and_requires_site_tests(self,env,run):
        cmd=[['team-scope','ci_select']]
        paths=['apps/demo-site/package-lock.json','apps/demo-site/fix.mjs']
        run.return_value={'unittest':[2]}
        with self.assertRaisesRegex(Stop,'missing_scope_tests'):
            suite.verify(self.source,cmd,changed=paths)
        self.assertIn('npm',env.call_args.kwargs['tools'])
        self.assertTrue(env.call_args.kwargs['cache'])
        run.return_value={'node':[1],'unittest':[2]}
        self.assertTrue(suite.verify(self.source,cmd,changed=paths)['ok'])
        self.assertIn(paths[0],run.call_args.args[1][-1])

    @patch('team_scope.astro_site')
    @patch('team_scope.tests')
    @patch('team_scope.runpy.run_path')
    def test_site_selector_accepts_exact_single_app_only(self,load,checks,site):
        import team_scope
        paths=['apps/demo-site/entry.mjs']
        selected={'astro_apps':['demo-site']}
        flags={'demo_site':True}
        load.return_value=dict(ASTRO_APPS=('demo-site','editor'), CI_ONLY_FILES=(), METADATA_FILES=(),
                               select_checks=lambda p:selected, select_extra_checks=lambda p:flags)
        team_scope.monorepo(paths)
        site.assert_called_once_with('demo-site')
        checks.assert_called_once_with('scripts','test_ci_*.py',[])
        for change,other in [({'astro_apps':['demo-site','editor']},{}),
                             ({'astro_apps':['missing']},{}),
                             ({'python_services':['service']},{}),
                             ({},{'additional':True}),
                             ({'astro_apps':['../elsewhere']},{})]:
            with patch.dict(selected,change),patch.dict(flags,other),self.assertRaises(SystemExit):
                team_scope.monorepo(paths)
        with self.assertRaises(SystemExit):
            team_scope.monorepo(paths+['apps/other/source.js'])
        self.assertEqual(site.call_count,1)

    @patch('team_scope.subprocess.run')
    @patch('team_scope.Path.read_text')
    @patch('team_scope.Path.is_file')
    def test_site_runs_frozen_install_check_test_and_build(self,exists,read,run):
        import team_scope
        exists.return_value=False
        with self.assertRaises(SystemExit):
            team_scope.astro_site('demo-site')
        exists.return_value=True
        read.return_value='{"scripts":{"check":"a","test":"b","build":"c"},"dependencies":{"astro":"1"}}'
        team_scope.astro_site('demo-site')
        self.assertEqual([call.args[0] for call in run.call_args_list],
                         [['npm','ci','--offline','--ignore-scripts','--no-audit','--no-fund'],
                          ['npm','run','check'],['npm','test'],['npm','run','build']])
        self.assertTrue(all(call.kwargs['check'] and call.kwargs['cwd']==Path('apps/demo-site')
                            for call in run.call_args_list))
