"""Read-only project inventory and proposals for the existing approval flow.

Only fixed argv are inferred from committed manifests. Never import repository
code, invoke package managers or write profiles during discovery.
"""
import json
import os
from pathlib import Path
import re
import shutil
import stat

from gitops import Refused, digest, require
import local_snapshot as git
from workspace import directory
from execute import Stop

HERE = Path(__file__).resolve().parent


def _read(cwd, sha, name):
    spec = sha + ':' + name
    require(int(git._git(cwd, 'cat-file', '-s', spec)) <= 512 * 1024, 'manifest_size')
    return git._git(cwd, 'cat-file', 'blob', spec).decode('utf-8')


def _node(data, names):
    scripts = data.get('scripts') or {}
    require(isinstance(scripts, dict), 'bad_scripts')
    target = next((key for key in ('verify', 'test:all', 'test:ci', 'test')
                   if isinstance(scripts.get(key), str) and scripts[key].strip()
                   and 'no test specified' not in scripts[key].lower()), None)
    require(target is not None, 'no_test')
    locks = {'pnpm-lock.yaml': 'pnpm', 'package-lock.json': 'npm',
             'npm-shrinkwrap.json': 'npm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun'}
    managers = {value for file, value in locks.items() if file in names}
    if data.get('packageManager'):
        managers.add(str(data['packageManager']).split('@')[0])
    require(len(managers) <= 1, 'conflicting_locks')
    tool = next(iter(managers), 'npm')
    require(tool in ('npm', 'pnpm'), 'other_manager')
    commands = []
    if 'pnpm-lock.yaml' in names:
        from full_suite import INSTALL
        commands.append(INSTALL.copy())
    elif {'package-lock.json', 'npm-shrinkwrap.json'} & names:
        commands.append(['npm', 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'])
    elif any(data.get(k) for k in ('dependencies', 'devDependencies', 'optionalDependencies', 'workspaces')):
        raise Refused('missing_lock')
    if target != 'verify' and scripts.get('typecheck'):
        commands.append([tool, 'run', 'typecheck'])
    return commands + [[tool, 'run', target]]


def _python(cwd, sha, names):
    config = _read(cwd, sha, 'pyproject.toml') if 'pyproject.toml' in names else ''
    tests = sorted(n for n in names if re.search(r'(?:^|/)(?:test[^/]*|[^/]+_test)\.py$', n))
    if 'pytest' in config or {'pytest.ini', 'conftest.py'} & names:
        return ['python3', '-B', '-m', 'pytest']
    require(tests, 'no_test')
    # unittest discovery does not recurse into unimportable subdirectories.
    # Prefer pytest for mixed or non-package suites to avoid a false zero pass.
    roots = {n.split('/')[0] if '/' in n else '.' for n in tests}
    if len(roots) == 1 and all(n.count('/') <= 1 and Path(n).name.startswith('test') for n in tests):
        start = next(iter(roots))
        if start in {'.', 'test', 'tests'} and all(
                re.search(r'(?m)^\s*(?:from unittest|import unittest)', _read(cwd, sha, n))
                for n in tests[:3]):
            return ['python3', '-B', '-m', 'unittest', 'discover', '-s', start]
    return ['python3', '-B', '-m', 'pytest']


def _infer(cwd, sha, names, stacks):
    commands = []
    if 'Node' in stacks:
        data = json.loads(_read(cwd, sha, 'package.json'))
        require(isinstance(data, dict), 'bad_manifest')
        commands += _node(data, names)
    if 'Python' in stacks:
        commands.append(_python(cwd, sha, names))
    if 'Rust' in stacks:
        require('Cargo.lock' in names, 'missing_lock')
        commands.append(['cargo', 'test', '--offline', '--locked', '--workspace'])
    if 'Go' in stacks:
        mode = '-mod=vendor' if 'vendor/modules.txt' in names else '-mod=readonly'
        commands.append(['go', 'test', mode, './...'])
    if 'Flutter' in stacks or 'Dart' in stacks:
        require(any(n.startswith('test/') and n.endswith('_test.dart') for n in names), 'no_test')
        tool = 'flutter' if 'Flutter' in stacks else 'dart'
        commands += [[tool, 'pub', 'get', '--offline'],
                     ['flutter', 'test', '--no-pub'] if tool == 'flutter' else ['dart', 'test']]
    if 'Swift' in stacks:
        commands.append(['swift', 'test', '--skip-update'])
    if 'Maven' in stacks:
        commands.append(['mvn', '--offline', 'verify'])
    if 'Gradle' in stacks:
        commands.append(['gradle', '--offline', 'check'])
    if not stacks and 'Makefile' in names:
        stacks.append('Make')
        makefile = _read(cwd, sha, 'Makefile')
        key = next((k for k in ('verify', 'test') if re.search(r'(?m)^'+k+r'\s*:', makefile)), None)
        if key:
            commands.append(['make', key])
    require(commands, 'no_test')
    return commands


_REASONS = {
    'submodule_not_initialized': '子模块尚未初始化',
    'submodule_commit_mismatch': '子模块版本不符',
    'unsupported_symlink_or_submodule': '含不支持的链接',
    'missing_lock': '缺少离线锁文件',
    'conflicting_locks': '包管理器冲突',
    'other_manager': '需指定包管理器与离线命令',
    'no_test': '需配置完整测试入口',
    'not_project_root': '请绑定仓库根目录',
    'bad_branch': '需有效本机分支',
    'invalid_local_project': '项目绑定无效',
    'base_changed': '提交已变更，请重新探测',
    'local_git_failed': '需 Git 根目录、分支及初始提交',
}


def _scan(cwd, sha):
    entries = git._git(cwd, 'ls-tree', '-rz', '--name-only', sha).decode().split('\0')
    names = set(entries)
    stacks = [label for manifest, label in (
        ('package.json', 'Node'), ('pyproject.toml', 'Python'), ('Cargo.toml', 'Rust'),
        ('go.mod', 'Go'), ('Package.swift', 'Swift'), ('pom.xml', 'Maven')) if manifest in names]
    if 'Python' not in stacks and (not stacks or 'requirements.txt' in names) and any(
            re.match(r'^(?:tests?/)?(?:test[^/]*|[^/]+_test)\.py$', n) for n in names):
        stacks.append('Python')
    if {'gradlew', 'build.gradle', 'build.gradle.kts'} & names:
        stacks.append('Gradle')
    if 'pubspec.yaml' in names:
        stacks.append('Flutter' if re.search(r'sdk:\s*flutter', _read(cwd, sha, 'pubspec.yaml')) else 'Dart')
    if not stacks and any('.xcodeproj/' in n for n in names):
        stacks.append('Xcode')
    try:
        commands = _infer(cwd, sha, names, stacks)
        reason = '自动建议，需离线依赖和工具链'
    except (Refused, ValueError, RecursionError) as exc:
        commands = []
        reason = _REASONS.get(str(exc), '请检查项目清单')
    return dict(stack='+'.join(stacks) or 'Git', commands=commands, reason=reason)


def discover(cwd):
    """Return a sandbox-only proposal for an alias without an explicit profile."""
    if not cwd:
        return dict(stack='—', commands=[], reason='需绑定 Git 项目')
    try:
        base = git.inspect(cwd)['baseSha']
        return _scan(Path(cwd), base)
    except (Refused, ValueError, OSError) as exc:
        return dict(stack='—', commands=[], reason=_REASONS.get(str(exc), '无法核验 Git 项目'))


def _load(name):
    with os.fdopen(os.open(HERE / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and not st.st_mode & 0o077 and st.st_uid == os.getuid(), 'config')
        data = json.load(f)
    require(isinstance(data, dict), 'config')
    return data


def _dirty(cwd):
    # Do not let a repository-defined clean filter run during inventory.
    keys = git._git(cwd, 'config', '--name-only', '--list')
    if re.search(rb'(?im)^filter\..*\.(?:clean|process)$', keys):
        return '仅取提交'
    if git._git(cwd, 'status', '--porcelain', '--ignore-submodules=all', '-unormal'):
        return '未提交内容不参与'
    return ''


def _missing_tools(commands):
    from full_suite import SUITE_PATH, rust_toolchain
    tools = {cmd[0] for cmd in commands}
    if any(cmd[-2:] == ['-m', 'pytest'] for cmd in commands):
        tools.add('pytest')
    if 'cargo' in tools and (rust_toolchain()/'bin/cargo').is_file():
        tools.remove('cargo')
    if 'pnpm' in tools and (Path.home()/'.local/lib/node_modules/pnpm/bin/pnpm.cjs').is_file():
        tools.remove('pnpm')
    return sorted(t for t in tools if not shutil.which(t, path=SUITE_PATH))


def _entry(alias, path, profiles):
    require(isinstance(path, str) and path.startswith('/') and not path.startswith('/Volumes/'), 'scope')
    st = Path(path).stat()
    pin = digest('\0'.join((path, str(st.st_dev), str(st.st_ino))).encode())
    cwd = directory(dict(alias=alias, pin=pin))
    mode, stack, reason = '单人', '—', ''
    try:
        sha = git.inspect(cwd)['baseSha']
        info = _scan(cwd, sha)
        stack = info['stack']
        links = git.check_scope(cwd, sha, [])
        dirty = _dirty(cwd)
        if alias in profiles:
            from multiproject import config
            profile = config(alias, cwd)
            mode = '团队GitHub' if profile['github'] else '团队本地'
            reason = '已配置'
        else:
            reason = info['reason']
            if info['commands']:
                missing = _missing_tools(info['commands'])
                mode = '团队待准备' if missing else '团队本地'
                if missing:
                    reason = '沙箱需准备 ' + '、'.join(missing)
        reason = '，'.join(v for v in ('子模块' if links else '', dirty, reason) if v)
    except Refused as exc:
        reason = _REASONS.get(str(exc), '待核验')
    return dict(stack=stack, mode=mode, reason=reason)


def inventory():
    """Only display aliases, stack labels and static diagnostics in Discord."""
    bindings = _load('projects.json')
    try:
        profiles = _load('team-projects.json')
    except FileNotFoundError:
        profiles = {}
    result = {}
    for alias, path in bindings.items():
        if not re.fullmatch(r'[\w.-]{1,64}', alias):
            continue
        try:
            result[alias] = _entry(alias, path, profiles)
        except (ValueError, OSError, KeyError, TypeError, Stop, Refused, AttributeError):
            result[alias] = dict(stack='—', mode='不可用', reason='请检查绑定或项目配置')
    return result
