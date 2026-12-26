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
        python = _python(cwd, sha, names)
        if 'uv.lock' in names and 'pyproject.toml' in names and python[-1]=='pytest':
            config = _read(cwd, sha, 'pyproject.toml')
            extras = ['--extra','dev'] if ('[project.optional-dependencies]' in config and
                     re.search(r'(?m)^dev\s*=', config)) else []
            commands += [['uv','sync','--offline','--frozen','--no-python-downloads',
                          '--no-build','--no-install-project',*extras],
                         ['uv','run','--offline','--no-sync','--no-python-downloads',
                          'python','-B','-m','pytest']]
        else:
            commands.append(python)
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
    if not stacks:
        # A single nested unittest suite is safe to infer. Mixed monorepos
        # need an explicit full suite, never a token root smoke check.
        tests = sorted(n for n in names if re.search(r'(?:^|/)(?:test[^/]*|[^/]+_test)\.py$', n))
        dirs = {str(Path(n).parent) for n in tests}
        if len(dirs)==1 and len(tests)<=64:
            folder=next(iter(dirs))
            if (re.fullmatch(r'(?:[A-Za-z0-9_-]+/){1,4}tests?',folder)
                    and all(Path(n).name.startswith('test') and re.search(
                        r'(?m)^\s*(?:from unittest|import unittest)',_read(cwd,sha,n)) for n in tests)):
                commands.append(['python3','-B','-m','unittest','discover','-s',folder])
                stacks.append('Python')
                node=sorted(n for n in names if n.endswith('.test.mjs'))
                for scope in sorted({str(Path(n).parent) for n in node}):
                    require(re.fullmatch(r'[A-Za-z0-9_-]+/tests?',scope),'no_test')
                    mod=scope.split('/')[0]
                    prefix=mod+'/'
                    members={n[len(prefix):] for n in names if n.startswith(prefix)}
                    package=json.loads(_read(cwd,sha,prefix+'package.json'))
                    require(isinstance(package,dict),'bad_manifest')
                    scripts=package.get('scripts') or {}
                    require(isinstance(scripts,dict),'bad_scripts')
                    raw=not any(key in scripts for key in ('verify','test:all','test:ci','test'))
                    if raw:
                        require('check' in scripts,'no_test')
                        package=dict(package,scripts={**scripts,'test':scripts['check']})
                    for tool,*args in _node(package,members):
                        require(tool=='npm','other_manager')
                        if raw and args==['run','test']:
                            args=['run','check']
                        commands.append([tool,'--prefix',mod,*args])
                    if raw:
                        tests=[n for n in node if n.startswith(scope+'/')]
                        require(len(tests)<=32 and all(re.fullmatch(r'[\w./-]+',n) and '..' not in n for n in tests),'no_test')
                        commands.append(['node','--test',*tests])
                if node:
                    stacks.append('Node')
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


def _android_needs(cwd, sha, names):
    # Presence hints only. Never mount SDKs, credentials or Gradle caches into
    # the sandbox, or implicitly opt into an unsealed native build.
    home = Path.home()
    workflow = _read(cwd, sha, '.github/workflows/pr-checks.yml')
    wrapper = _read(cwd, sha, 'gradle/wrapper/gradle-wrapper.properties')
    settings = _read(cwd, sha, 'settings.gradle.kts') if 'settings.gradle.kts' in names else ''
    missing = []
    java = re.search(r"""java-version:\s*['"]?(\d{1,2})\b""", workflow)
    if java:
        version = java[1]
        if not any(p.is_file() for p in (
            Path(f'/opt/homebrew/opt/openjdk@{version}/bin/java'),
            Path(f'/Library/Java/JavaVirtualMachines/temurin-{version}.jdk/Contents/Home/bin/java'))):
            missing.append('JDK'+version)
    for sdk in sorted(set(re.findall(r'platforms;android-(\d+(?:\.\d+)?)',workflow))):
        if not (home/f'Library/Android/sdk/platforms/android-{sdk}/android.jar').is_file():
            missing.append('SDK'+sdk)
    gradle = re.search(r'gradle-(\d+(?:\.\d+){1,3})-(bin|all)\.zip',wrapper)
    if gradle:
        version = gradle[1]
        cache = home/f'.gradle/wrapper/dists/gradle-{version}-{gradle[2]}'
        if not any(cache.glob(f'*/gradle-{version}/bin/gradle')):
            missing.append('Gradle'+version)
    extra = re.findall(r'(?m)^\s*path: (\.ci/[a-zA-Z0-9_-]+)\s*$', workflow)
    siblings = re.findall(r'file\("\.\./([a-zA-Z0-9_-]+)"\)', settings)
    if extra and not all((cwd/n).is_dir() for n in extra) and not any(
            (cwd.parent/n).is_dir() for n in siblings):
        missing.append('外部补丁源')
    return '常规位置未找到'+'、'.join(missing) if missing else '仍需核对版本和补丁'


def _scan(cwd, sha):
    entries = git._git(cwd, 'ls-tree', '-rz', '--name-only', sha).decode().split('\0')
    names = set(entries)
    if {'scripts/ci_select.py', 'scripts/test_ci_select.py'} <= names and any(
            n.startswith('services/') and n.endswith('/requirements.txt') for n in names):
        return dict(stack='Monorepo',commands=[['team-scope','ci_select']],
                    reason='上游 CI 路由和测试，限离线可验证的单个 Astro 站点、Python 服务、CI 工具及文档')
    if {'.github/scripts/pr_scope.py','scripts/check_architecture.py',
        'scripts/tests/test_architecture.py','gradle/wrapper/gradle-wrapper.properties',
        '.github/workflows/pr-checks.yml','gradlew'} <= names:
        return dict(stack='Android', commands=[['team-scope','pr_scope']],
                    reason='限非 Android 范围及架构测试，编译另配。'+_android_needs(cwd,sha,names))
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
    if stacks==['Flutter'] and commands:
        from full_suite import FLUTTER_INSTALL,FLUTTER_ANALYZE,FLUTTER_TEST
        return dict(stack='Flutter',commands=[FLUTTER_INSTALL.copy(),FLUTTER_ANALYZE.copy()],
                    native=[FLUTTER_TEST.copy()],reason='离线依赖和分析，Flutter 测试另需单次命令许可')
    return dict(stack='+'.join(stacks) or 'Git', commands=commands, reason=reason)


def discover(cwd):
    """Only standalone Flutter may propose a separately approved native command."""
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
    from full_suite import SUITE_PATH, rust_toolchain, flutter_sdk
    tools = {cmd[0] for cmd in commands}
    if any(cmd[0]=='python3' and cmd[-2:] == ['-m', 'pytest'] for cmd in commands):
        tools.add('pytest')
    if 'team-scope' in tools:
        tools.remove('team-scope')
        tools.add('python3')
    if 'flutter' in tools and flutter_sdk():
        tools.remove('flutter')
    if 'cargo' in tools and (rust_toolchain()/'bin/cargo').is_file():
        tools.remove('cargo')
    if 'pnpm' in tools and (Path.home()/'.local/lib/node_modules/pnpm/bin/pnpm.cjs').is_file():
        tools.remove('pnpm')
    missing=sorted(t for t in tools if not shutil.which(t, path=SUITE_PATH))
    if any(cmd[:2]==['flutter','test'] for cmd in commands):
        missing.append('Flutter 测试需回环套接字，当前沙箱禁用')
    return missing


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
    if mode=='单人' and alias not in profiles:
        if stack=='—' and _detached(cwd):
            from detached_project import profile
            return profile(cwd)
        reason='团队只读规划，'+reason
    elif mode=='团队待准备':
        reason='团队只读规划，'+reason
    return dict(stack=stack, mode=mode, reason=reason)


def _detached(cwd):
    try:
        from detached_project import eligible
    except ModuleNotFoundError:
        return False
    return eligible(cwd)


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


def planning(cwd,alias):
    """A read-only briefing, never an alternate authorization to run a job."""
    try:
        profiles=_load('team-projects.json')
    except FileNotFoundError:
        profiles={}
    if alias in profiles:
        return None  # keep explicit GitHub identity and approval checks authoritative
    info=discover(cwd)
    if info['stack']=='—' and _detached(cwd):
        return None
    missing=_missing_tools(info['commands'])
    if info['commands'] and not missing:
        return None
    reason='沙箱需准备 '+'、'.join(missing) if missing else info['reason']
    # No file contents, user names, private paths, or symlink traversal.
    # This also covers directories lacking a first commit or Git metadata.
    markers={'package.json':'Node','Cargo.toml':'Rust','go.mod':'Go','pyproject.toml':'Python',
             'pubspec.yaml':'Flutter/Dart','build.gradle.kts':'Gradle','pom.xml':'Maven',
             'Package.swift':'Swift','test_calc.py':'Python'}
    hints=[]
    try:
        with os.scandir(cwd) as entries:
            for index,entry in enumerate(entries):
                if index>=1000:
                    break
                if entry.name in markers and entry.is_file(follow_symlinks=False):
                    hints.append(markers[entry.name])
                elif entry.name.endswith('.py') and entry.is_file(follow_symlinks=False):
                    hints.append('Python')
                elif entry.name in {'apps','packages','services','web','src','lib','test','tests'} and entry.is_dir(follow_symlinks=False):
                    hints.append(entry.name)
    except OSError:
        pass
    return dict(stack=info['stack'],reason=reason,outline='只读目录概况 · '+('、'.join(sorted(set(hints))) or '未发现常见工程入口'))
