"""Discovery must only read pinned project metadata, never run a test."""
import json
from pathlib import Path
import tempfile
from unittest import TestCase
from unittest.mock import patch

from gitops import GIT, Refused, run
import multiproject
import project_profiles as profiles
import workspace


class TestProjectProfiles(TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.repo = self.base/'project'
        self.repo.mkdir()
        self.git('init', '-b', 'main', '--template=')
        for module, attr in ((profiles, 'HERE'), (workspace, 'ROOT'), (multiproject, 'HERE')):
            change = patch.object(module, attr, self.base)
            change.start()
            self.addCleanup(change.stop)
        self.write_config('projects', {'demo': str(self.repo)})

    def write_config(self, name, value):
        path = self.base/(name+'.json')
        path.write_text(json.dumps(value))
        path.chmod(0o600)
        return path

    def git(self, *args):
        return run([GIT, '-C', str(self.repo), *args])

    def commit(self, files):
        for name, contents in files.items():
            path = self.repo/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents)
        self.git('add', '.')
        self.git('commit', '-m', 'fixture')

    def test_pinned_pnpm_and_dirty_worktree(self):
        manifest = {'scripts': {'verify': 'touch should-not-run', 'test': 'node --test'}}
        self.commit({'package.json':json.dumps(manifest),'pnpm-lock.yaml':'lock'})
        (self.repo/'package.json').write_text('{}')
        spec = profiles.discover(self.repo)
        self.assertEqual(spec['commands'], [
            ['pnpm','install','--offline','--frozen-lockfile','--ignore-scripts'],
            ['pnpm','run','verify']])
        self.assertNotIn('native', spec)
        results = profiles.inventory()
        self.assertIn('未提交', results['demo']['reason'])
        self.assertNotIn('should-not-run', str(results))
        self.assertNotIn(str(self.base), str(results))
        self.assertFalse((self.repo/'should-not-run').exists())

    def test_explicit_profile_overrides_unknown_stack(self):
        self.commit({'README.md':'ok'})
        self.assertEqual(profiles.inventory()['demo']['mode'],'单人')
        config = dict(commands=[['python3','-V']])
        self.write_config('team-projects', {'demo':config})
        self.assertEqual(profiles.inventory()['demo']['mode'],'团队本地')
        self.write_config('team-projects', {'demo':dict(config,repo='example/repo')})
        self.assertEqual(profiles.inventory()['demo']['mode'],'团队GitHub')

    def test_missing_binding_and_nonroots_isolated(self):
        self.assertEqual(profiles.inventory()['demo']['mode'], '单人')
        self.commit({'nested/file':'ok'})
        self.write_config('projects', {'nested':str(self.repo/'nested'), 'missing':str(self.repo/'missing')})
        rows = profiles.inventory()
        self.assertEqual(rows['nested']['mode'], '单人')
        self.assertIn('根目录', rows['nested']['reason'])
        self.assertEqual(rows['missing']['mode'], '不可用')

    def test_unsafe_profile_does_not_silently_enable_discovery(self):
        self.commit({'go.mod':'module example'})
        profile = self.write_config('team-projects', {})
        profile.chmod(0o644)
        with self.assertRaises(Refused):
            profiles.inventory()

    def test_python_discovery_and_placeholder_refusal(self):
        self.commit({'tests/test_module.py':'import unittest\n'})
        self.assertEqual(profiles.discover(self.repo)['commands'],
                         [['python3','-B','-m','unittest','discover','-s','tests']])
        self.commit({'pyproject.toml':'[tool.pytest.ini_options]'})
        self.assertEqual(profiles.discover(self.repo)['commands'],[['python3','-B','-m','pytest']])
        self.commit({'package.json':json.dumps({'scripts':{'test':'echo "no test specified"'}})})
        self.assertFalse(profiles.discover(self.repo)['commands'])

    def test_no_auto_install_without_lock_or_conflicting_managers(self):
        manifest = dict(dependencies={'lib':'*'},scripts={'test':'node --test'})
        self.commit({'package.json':json.dumps(manifest)})
        self.assertFalse(profiles.discover(self.repo)['commands'])
        self.commit({'package-lock.json':'{}'})
        commands = profiles.discover(self.repo)['commands']
        self.assertIn('--offline',commands[0])
        self.assertIn('--ignore-scripts',commands[0])
        self.assertEqual(commands[1],['npm','run','test'])
        self.commit({'pnpm-lock.yaml':'lock'})
        self.assertFalse(profiles.discover(self.repo)['commands'])

    def test_mixed_stack_uses_fixed_argv(self):
        self.commit({'Cargo.toml':'[workspace]','Cargo.lock':'','go.mod':'module example',
                     'pubspec.yaml':'sdk: flutter','test/component_test.dart':''})
        info=profiles.discover(self.repo)
        self.assertEqual(info['stack'], 'Rust+Go+Flutter')
        self.assertEqual(info['commands'],[
            ['cargo','test','--offline','--locked','--workspace'],
            ['go','test','-mod=readonly','./...'],
            ['flutter','pub','get','--offline'],['flutter','test','--no-pub']])

    def test_never_run_clean_filters_in_inventory(self):
        self.commit({'folder/file':'ok','.gitattributes':'* filter=sample'})
        self.git('config','filter.sample.clean','touch should-not-run && cat')
        (self.repo/'folder/file').write_text('changed')
        self.assertIn('仅取提交',profiles.inventory()['demo']['reason'])
        self.assertFalse((self.repo/'should-not-run').exists())

    def test_missing_tool_and_auto_config_is_local_only(self):
        self.commit({'go.mod':'module example'})
        with patch('project_profiles.shutil.which',return_value=None):
            info = profiles.inventory()['demo']
            self.assertEqual(info['mode'], '团队待准备')
            self.assertIn('go', info['reason'])
        settings = multiproject.config('demo',self.repo)
        self.assertEqual(settings['commands'],[['go','test','-mod=readonly','./...']])
        self.assertFalse(settings['github'])
        self.assertEqual(settings['native'],[])

    def test_read_only_planning_without_git_or_tool(self):
        (self.repo/'secret.py').write_text('raise RuntimeError()')
        (self.repo/'package.json').symlink_to(self.repo/'secret.py')
        info=profiles.planning(self.repo,'demo')
        self.assertIn('Python',info['outline'])
        self.assertNotIn('Node',info['outline'])
        self.assertNotIn('secret',str(info))
        self.assertNotIn('commands',info)
        (self.repo/'package.json').unlink()
        self.commit({'build.gradle':'anything'})
        with patch('project_profiles.shutil.which',return_value=None):
            self.assertIn('gradle',profiles.planning(self.repo,'demo')['reason'])
        self.write_config('team-projects',{'demo':dict(commands=[['python3','-V']])})
        self.assertIsNone(profiles.planning(self.repo,'demo'))

    def test_locked_uv_and_optional_dev(self):
        self.commit({'pyproject.toml':'[project.optional-dependencies]\ndev = ["pytest"]','uv.lock':'fixture'})
        commands=profiles.discover(self.repo)['commands']
        self.assertEqual([cmd[:2] for cmd in commands],[['uv','sync'],['uv','run']])
        self.assertTrue(all('--offline' in cmd and '--no-python-downloads' in cmd for cmd in commands))
        self.assertEqual(commands[0][-2:],['--extra','dev'])
        self.assertIn('--frozen',commands[0])
        self.assertEqual(commands[1][-1],'pytest')

    def test_nested_suite_and_flutter_sdk(self):
        self.commit({'coursework/tests/test_code.py':'from unittest import TestCase'})
        self.assertEqual(profiles.discover(self.repo)['commands'],[
            ['python3','-B','-m','unittest','discover','-s','coursework/tests']])
        with patch('full_suite.flutter_sdk',return_value=self.repo),patch('project_profiles.shutil.which',return_value=None):
            self.assertIn('套接字',profiles._missing_tools([['flutter','test']])[0])

    def test_flutter_plan_needs_two_approvals_and_no_inferred_arbitrary_native(self):
        from execute import Stop
        self.commit({'pubspec.yaml':'sdk: flutter','test/widget_test.dart':'void main() {}'})
        proposal=profiles.discover(self.repo)
        self.assertEqual(proposal['native'],[['flutter','test','--no-pub']])
        self.assertEqual(proposal['commands'],[['flutter','pub','get','--offline'],['flutter','analyze','--no-pub']])
        self.assertEqual(multiproject.config('demo',self.repo)['native'],proposal['native'])
        for bad in (dict(native=[['flutter','test']]),dict(native=[['flutter','test','--no-pub'],['node','test']]),
                    dict(stack='Node'),dict(commands=[['flutter','pub','get']])):
            with patch('project_profiles.discover',return_value=dict(proposal,**bad)):
                with self.assertRaisesRegex(Stop,'missing_suite'):
                    multiproject.config('demo',self.repo)

    def test_ci_select_and_android_discovery_never_import_repo(self):
        for selector, files, stack, action in (
            ('scripts/ci_select.py', ['scripts/test_ci_select.py','services/sample/requirements.txt'], 'Monorepo', 'ci_select'),
            ('.github/scripts/pr_scope.py',['scripts/check_architecture.py','scripts/tests/test_architecture.py',
                'gradle/wrapper/gradle-wrapper.properties','.github/workflows/pr-checks.yml','gradlew'],
                'Android', 'pr_scope')):
            self.commit({selector:'raise SystemExit(99)', **dict.fromkeys(files,'fixture')})
            found = profiles.inventory()['demo']
            self.assertEqual((found['stack'],found['mode']),(stack,'团队本地'))
            self.assertEqual(multiproject.config('demo',self.repo)['commands'],[['team-scope',action]])
            self.git('rm',selector)
            self.git('commit','-m','remove selector')
