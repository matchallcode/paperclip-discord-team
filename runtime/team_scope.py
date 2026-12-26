"""Built-in team-scope actions. Run only inside the approved offline sandbox.

The supervisor passes this source via python -I -B -c. Repository imports and
all subsequent checks happen inside Seatbelt, never during profile discovery.
"""
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import unittest


class ScopeResult(unittest.TextTestResult):
    """Account for each changed test module within the existing discovery pass."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.passed = {}

    def addSuccess(self, test):
        super().addSuccess(test)
        module = type(test).__module__
        self.passed[module] = self.passed.get(module, 0) + 1


def tests(folder, pattern='test*.py', changed=()):
    suite = unittest.defaultTestLoader.discover(folder, pattern=pattern)
    result = unittest.TextTestRunner(resultclass=ScopeResult).run(suite)
    if not result.testsRun or not result.wasSuccessful():
        raise SystemExit(1)
    for name in changed:
        passed = result.passed.get(Path(name).stem, 0)
        if not passed:
            raise AssertionError(f'{name}:1 changed CI test module has no passing cases')
        print(f'changed_tests_passed={passed}')


def astro_site(name):
    root = Path('apps') / name
    if not (root/'package-lock.json').is_file():
        raise SystemExit(2)
    config = json.loads((root/'package.json').read_text())
    scripts = config.get('scripts', {})
    if ('astro' not in {**config.get('dependencies', {}), **config.get('devDependencies', {})}
            or not all(scripts.get(k) for k in ('check', 'test', 'build'))):
        raise SystemExit(2)
    # Only the offline, frozen npm workflow. Do not run deployment scripts.
    env = dict(os.environ, ASTRO_TELEMETRY_DISABLED='1')
    for args in (['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
                 ['run', 'check'], ['test'], ['run', 'build']):
        subprocess.run(['npm', *args], cwd=root, env=env, check=True)


def monorepo(paths):
    ci = runpy.run_path('scripts/ci_select.py')
    services, sites, flags = set(), set(), set()
    selectors = [key for key in ci if re.fullmatch(r'select_(?:\w+_)?checks', key)]
    if 'select_checks' not in selectors:
        raise SystemExit(2)
    for name in selectors:
        checks = ci[name](paths)
        if not isinstance(checks, dict) or not checks:
            raise SystemExit(2)
        for key, selected in checks.items():
            if key == 'python_services' and isinstance(selected, list):
                services.update(selected)
            elif key == 'astro_apps' and isinstance(selected, list):
                sites.update(selected)
            elif selected is True:
                flags.add(key)
            elif selected is not False and selected != []:
                # Never reduce an unsupported matrix to the selector's own tests.
                raise SystemExit(2)
    if any(not isinstance(s, str) or not re.fullmatch(r'[a-zA-Z0-9_-]+', s)
           or s not in ci.get('PYTHON_SERVICES', ()) for s in services):
        raise SystemExit(2)
    # Some upstream jobs expose the same selected site as a separate flag.
    if sites:
        if len(sites) != 1 or services:
            raise SystemExit(2)
        site = next(iter(sites))
        if (not isinstance(site, str) or not re.fullmatch(r'[a-zA-Z0-9_-]+', site)
                or site not in ci.get('ASTRO_APPS', ())
                or flags - {site.replace('-', '_')}
                or not all(path.startswith('apps/'+site+'/') for path in paths)):
            raise SystemExit(2)
        astro_site(site)
    elif flags:
        raise SystemExit(2)
    for path in paths:
        if not (path.startswith('docs/') or any(path.startswith('apps/'+app+'/') for app in sites) or path in ci['CI_ONLY_FILES'] or
                path in ci['METADATA_FILES'] or any(path.startswith('services/'+s+'/') for s in services)):
            raise SystemExit(2)
    for service in sorted(services):
        folder = Path('services') / service
        requirements = folder/'requirements.txt'
        # This runner covers unittest services with optional Node test files.
        # Extra language suites and custom test layouts require an explicit plan.
        if (not requirements.is_file() or 'pytest' in requirements.read_text().lower()
                or any(folder.rglob('*.php')) or (folder/'pytest.ini').exists()):
            raise SystemExit(2)
        node = sorted((folder/'tests').glob('*.test.mjs'))
        if node:
            subprocess.run(['node', '--test', *node], check=True)
        files = sorted(folder.rglob('test_*.py'))
        if not files:
            raise SystemExit(2)
        for file in files:
            start = str(file.parent.relative_to(folder))
            if start not in ('.', 'tests'):
                raise SystemExit(2)
            subprocess.run([sys.executable, '-B', '-m', 'unittest', 'discover', '-s', start,
                            '-p', file.name], cwd=folder, check=True,
                           env=dict(os.environ, DATA_DIR=os.environ['TMPDIR']))
    tests('scripts', 'test_ci_*.py', [p for p in paths if re.fullmatch(r'scripts/test_ci_[^/]+[.]py', p)])


def android(paths):
    rules = runpy.run_path('.github/scripts/pr_scope.py')
    if any(rules['forbidden_path'](p) or rules['android_change'](p) for p in paths):
        raise SystemExit(2)
    for path in paths:
        if path.startswith('scripts/tests/') and path.endswith('.cjs'):
            subprocess.run(['node', path], check=True)
        elif path.endswith(('.js', '.mjs', '.cjs')):
            subprocess.run(['node', '--check', path], check=True)
        elif path.endswith('.py'):
            compile(Path(path).read_bytes(), path, 'exec')
    subprocess.run([sys.executable, '-B', 'scripts/check_architecture.py'], check=True)
    tests('scripts/tests', 'test_architecture.py')


if __name__ == '__main__':
    action, paths = sys.argv[1:]
    {'ci_select': monorepo, 'pr_scope': android}[action](json.loads(paths))
