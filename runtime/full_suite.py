"""Run approved project commands against a fresh, disposable snapshot on macOS."""
from contextlib import contextmanager
import fcntl
import time
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import sys

from execute import check, Stop


def _profile(root):
    paths=['/usr/sbin/sysctl','/usr/bin','/bin','/usr/lib','/usr/share','/usr/libexec','/System/Library',
           '/Library/Developer/CommandLineTools','/Applications/Xcode.app',
           '/opt/homebrew/Cellar','/opt/homebrew/opt','/opt/homebrew/bin',
           str(root)]
    return '''(version 1)
(deny default)
(allow sysctl-read)
(allow process-info* signal (target same-sandbox))
(allow file-read* (literal "/"))
(allow process-fork)
(allow file-read* (literal "/opt/homebrew/lib/python3.13/site-packages"))
(allow file-read-metadata (literal "/")(literal "/private")(literal "/private/tmp")(literal "/etc")(literal "/tmp")(literal "/var")
    (literal "/opt")(literal "/opt/homebrew")(literal "/usr")(literal "/Applications"))
(allow file-read* (literal "/dev/null")(literal "/dev/urandom")(literal "/dev/random")
                  (literal "/private/etc/localtime")(literal "/private/etc/hosts")(literal "/private/etc/ssl/openssl.cnf")(literal "/private/var/select/sh"))
(allow file-write* (literal "/dev/null")(subpath %s))
(allow file-read* file-map-executable process-exec %s)
''' % (json.dumps(str(root)), ' '.join('(subpath '+json.dumps(p)+')' for p in paths))


def _copy(tree, target):
    def inspect(parent, names):
        for name in names:
            path=Path(parent,name)
            check(name.lower()!='.git' and not path.is_symlink() and
                  (path.is_file() or path.is_dir()),'invalid_suite_tree')
        return []
    check(tree.is_dir() and not tree.is_symlink(),'invalid_suite_tree')
    shutil.copytree(tree,target,ignore=inspect)


def _cache_copy(source, target):
    # APFS file cloning shares blocks until the first write. Do not hard-link
    # the owner's files into a tree where a project can modify them.
    target.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == 'darwin':
        cp=subprocess.run(['/bin/cp','-cR',source,target], timeout=300,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL)
        if cp.returncode:
            raise SuiteFailure('suite_cache_failed')
    else:
        shutil.copytree(source,target,symlinks=True)


SUITE_PATH='/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/python@3.13/libexec/bin:/opt/homebrew/bin:/usr/bin:/bin'


def rust_toolchain():
    triple=os.uname().machine.replace('arm64','aarch64')+'-apple-darwin'
    return Path.home()/'.rustup/toolchains'/('stable-'+triple)


def flutter_sdk():
    sdk=Path.home()/'Developer/flutter'
    if (sdk.is_dir() and not sdk.is_symlink() and
            all((sdk/part).is_file() for part in ('bin/cache/flutter_tools.snapshot','bin/cache/dart-sdk/bin/dart'))):
        return sdk


def _copy_tools(root,tools,extra):
    # Limit the cache to public indexes. Never expose .git, auth stores,
    # package-manager configuration, or a developer's active environment.
    if 'uv' in tools:
        cache=Path.home()/'.cache/uv'
        isolated=root/'uv-cache'
        for parent in cache.glob('*'):
            if (parent.is_symlink() or not parent.is_dir() or
                    not re.fullmatch(r'(archive|simple|wheels)-v[0-9]+',parent.name)):
                continue
            if parent.name.startswith('archive-'):
                continue
            index=parent/'pypi'
            if not index.is_dir() or index.is_symlink():
                continue
            _cache_copy(index,isolated/parent.name/'pypi')
            if parent.name.startswith('wheels-'):
                for link in index.glob('*/*'):
                    if not link.is_symlink() or link.parent.is_symlink():
                        continue
                    target=link.resolve()
                    if target.parent.parent==cache and re.fullmatch(r'archive-v[0-9]+',target.parent.name):
                        dest=isolated/target.relative_to(cache)
                        if target.is_dir() and not dest.exists():
                            _cache_copy(target,dest)
        extra.update(UV_CACHE_DIR=str(isolated),UV_OFFLINE='1',UV_PYTHON_DOWNLOADS='never',
                     UV_LINK_MODE='copy',PYTHONPATH=str(root/'project/src'))
    if 'flutter' in tools and (sdk:=flutter_sdk()):
        target=root/'flutter'
        for item in ('bin/cache','bin/internal','packages','dev','examples','version'):
            src=sdk/item
            if src.exists() and not src.is_symlink():
                _cache_copy(src,target/item)
        for kind in ('hosted','hosted-hashes'):
            src=Path.home()/'.pub-cache'/kind/'pub.dev'
            if src.is_dir() and not src.is_symlink():
                _cache_copy(src,root/'pub-cache'/kind/'pub.dev')
        # Resolve the tool's cached Dart package URIs within this clone.
        # Otherwise Flutter bootstraps its own dependencies online.
        config=target/'packages/flutter_tools/.dart_tool/package_config.json'
        check(config.is_file() and config.resolve()==config and config.stat().st_nlink==1,'suite_sdk_invalid')
        config.write_text(config.read_text().replace((Path.home()/'.pub-cache').as_uri(),(root/'pub-cache').as_uri())
                          .replace(sdk.as_uri(),target.as_uri()))
        extra.update(FLUTTER_ROOT=str(target),PUB_CACHE=str(root/'pub-cache'),
                     FLUTTER_SUPPRESS_ANALYTICS='true',DART_SUPPRESS_ANALYTICS='true')
        return str(target/'bin/cache/dart-sdk/bin')+':'
    return ''


def _environment(root,pnpm,*,cache=True,tools=()):
    home=root/'home'
    home.mkdir()
    temp=root/'tmp'
    temp.mkdir()
    path=SUITE_PATH+':/usr/sbin'
    extra={}
    if pnpm:
        # Copy the package manager and store. The repository has no access
        # to the original package cache or the owner's configuration files.
        binary=Path.home()/'.local/lib/node_modules/pnpm'
        if binary.is_dir():
            _cache_copy(binary,root/'pnpm')
            path=str(root/'pnpm/bin')+':'+path
            (root/'pnpm/bin/pnpm').symlink_to('pnpm.cjs')
        store=Path.home()/'Library/pnpm/store/v10'
        if cache and store.is_dir():
            # Exclude pnpm's other-project metadata from the isolated store.
            for name in ('files','index'):
                child=store/name
                if child.is_dir() and not child.is_symlink():
                    _cache_copy(child,home/'Library/pnpm/store/v10'/name)
    if cache and 'npm' in tools:
        registry=Path.home()/'.npm/_cacache'
        if registry.is_dir() and not registry.is_symlink():
            _cache_copy(registry,home/'.npm/_cacache')
    if 'cargo' in tools:
        developer=Path('/Library/Developer/CommandLineTools')
        if (developer/'usr/bin/cc').is_file() and (developer/'SDKs/MacOSX.sdk').is_dir():
            path=str(developer/'usr/bin')+':'+path
            extra['SDKROOT']=str(developer/'SDKs/MacOSX.sdk')
        toolchain=rust_toolchain()
        if toolchain.is_dir() and not toolchain.is_symlink():
            # Direct toolchain binaries, with no rustup proxies or credentials.
            for part in ('bin','lib'):
                _cache_copy(toolchain/part,root/'rust'/part)
            path=str(root/'rust/bin')+':'+path
        if cache:
            for kind in ('cache','index'):
                folder=Path.home()/'.cargo/registry'/kind
                for child in folder.glob('index.crates.io-*'):
                    if child.is_dir() and not child.is_symlink():
                        _cache_copy(child,home/'.cargo/registry'/kind/child.name)
    path=_copy_tools(root,tools,extra)+path
    return dict(**extra,PATH=path,HOME=str(home),TMPDIR=str(temp),LANG='en_US.UTF-8',
                CI='true',GOTOOLCHAIN='local',GOPROXY='off',CARGO_NET_OFFLINE='true',GIT_CONFIG_NOSYSTEM='1',GIT_TERMINAL_PROMPT='0',
                npm_config_offline='true',npm_config_ignore_pnpmfile='true',npm_config_store_dir=str(home/'Library/pnpm/store'),
                npm_config_manage_package_manager_versions='false',NODE_OPTIONS='--openssl-config=/dev/null')


FLUTTER_INSTALL=['flutter','pub','get','--offline']
FLUTTER_ANALYZE=['flutter','analyze','--no-pub']
FLUTTER_TEST=['flutter','test','--no-pub']


def flutter_plan(commands,native):
    return commands==[FLUTTER_INSTALL,FLUTTER_ANALYZE] and native==[FLUTTER_TEST]


INSTALL=['pnpm','install','--offline','--frozen-lockfile','--ignore-scripts']


def _counts(data):
    # Only export numeric totals, never output fragments from the project.
    data=re.sub(rb'\x1b\[[0-9;]*m',b'',data)
    rules={'vitest':rb'^\s*Tests\s+(\d{1,8}) passed',
           'node':rb'^(?:#|\xe2\x84\xb9) pass (\d{1,8})\s*$',
           'unittest':rb'^Ran (\d{1,8}) tests? in ',
           'changed_tests_passed':rb'^changed_tests_passed=(\d{1,8})$'}
    counts={kind:[int(n) for n in hits[:16]] for kind,rule in rules.items()
            if (hits:=re.findall(rule,data,re.M))}
    # Only report zero where the framework actually supplied evidence.
    for metric in ('fail','skipped','cancelled','todo'):
        hits=re.findall(rb'^(?:#|\xe2\x84\xb9) '+metric.encode()+rb' (\d{1,8})\s*$',data,re.M)
        if hits:
            counts['node_'+metric]=[int(n) for n in hits[:16]]
    for row in re.finditer(rb'^\s*Tests\s+(\d{1,8}) passed\s+\((\d{1,8})\)\s*$',data,re.M):
        if row[1]==row[2]:
            counts['vitest_all_passed']=int(row[1])
    if 'unittest' in counts and re.search(rb'^OK\s*$',data,re.M):
        counts['unittest_ok']=True
        if len(counts['unittest'])==1:
            counts.update(unittest_pass=counts['unittest'][0],unittest_fail=0,unittest_skipped=0)
    if hit:=re.search(rb'(?:^|[\r\n])\d{2,}:\d{2} \+(\d{1,8}): All tests passed!',data):
        counts['flutter_pass']=int(hit[1])
    return counts


class SuiteFailure(Stop):
    """Only the short code is printable. Diagnostic stays with local authors."""
    def __init__(self, code, diagnostic=None, repairable=False):
        super().__init__(code)
        self.diagnostic=diagnostic or code
        self.repairable=repairable


DEFAULT_TIMEOUT=1800
# The recursive-run summary wraps the actual script error. Keep all other
# package-manager failures and independent environment evidence blocking.
_ENV_FAILURE=re.compile(
    r'ENOSPC|EACCES|EPERM|ECONN|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EADDRINUSE|'
    r'Xcode license|linking with |ERR_PNPM_(?!RECURSIVE_RUN_FIRST_FAIL\b)|MODULE_NOT_FOUND|ModuleNotFoundError|cannot find (?:module|package)|'
    r'permission denied|operation not permitted|no space left|command not found|'
    r'no such file or directory|out of memory|could not resolve host|sandbox_init',
    re.I)
_CODE_FAILURE=re.compile(
    r'\b(?:AssertionError|SyntaxError|IndentationError|TypeError|ValueError|NameError|'
    r'AttributeError|ReferenceError|IndexError|KeyError|RangeError|ERR_ASSERTION|'
    r'TS[0-9]{4,5}|E[0-9]{4})\b|^FAIL(?:ED)?\b|^--- FAIL:|^error\[|^error:|panicked at',
    re.M)
_LOCATION=re.compile(
    r'''(?:^|[\s"'(])(?:\./)?([a-zA-Z0-9_./-]{1,260})(?:\(|:|", line )(\d{1,7})\b''')


def _failure(wd, index, code, data, files, install):
    # Never copy runner text, exception messages or snippets into model
    # context. Only fixed labels, numeric fields and known safe source paths.
    text=re.sub(rb'\x1b\[[0-9;]*m',b'',data).decode(errors='replace')
    error=f'suite_{index}_failed'
    if install or code<0 or _ENV_FAILURE.search(text):
        return SuiteFailure(error, f'{error}: environment or dependency failure')
    tags=list(dict.fromkeys(_CODE_FAILURE.findall(text)))[:8]
    locations=[]
    for path,line in _LOCATION.findall(text):
        path=path.removeprefix(str(wd)+'/')
        if path in files:
            loc=f'{path}:{line}'
            if loc not in locations:
                locations.append(loc)
            if len(locations)>=8:
                break
    if not tags and locations and re.search(r'undefined: |cannot use |syntax error: ',text):
        tags=['compile']
    if not tags or (tags==['error:'] and not locations):
        return SuiteFailure(error, f'{error}: unclassified')
    summary=f'{error} exit {code}: '+', '.join(tags)
    if locations:
        summary+='; '+', '.join(locations)
    return SuiteFailure(error,summary[:1200],True)


def _preflight(tree):
    from gitops import source_path, public_text, Refused
    files=set()
    size=0
    for parent,dirs,names in os.walk(tree):
        for name in names:
            path=Path(parent)/name
            size+=path.lstat().st_size
            try:
                files.add(public_text(source_path(path.relative_to(tree).as_posix()),220))
            except Refused:
                pass
    # The two phases never coexist. Leave room for the source copy, its
    # generated files and at least 512 MiB beyond those on the temp volume.
    if shutil.disk_usage('/private/tmp').free < size*2+(512<<20):
        raise SuiteFailure('suite_disk_low')
    return files


def _run(wd, argv, env, index, *, sealed=True, files=(), timeout=DEFAULT_TIMEOUT):
    install=argv==INSTALL or argv==FLUTTER_INSTALL
    if argv[0]=='flutter' and 'FLUTTER_ROOT' in env:
        # Use the installed upstream snapshot. The shell bootstrap would
        # otherwise invoke Git, fetch updates and write into the user's SDK.
        snapshot=Path(env['FLUTTER_ROOT'])/'bin/cache/flutter_tools.snapshot'
        argv=['dart','--disable-dart-dev',str(snapshot),'--no-version-check',*argv[1:]]
    exe=shutil.which(argv[0],path=env['PATH'])
    if not exe:
        raise SuiteFailure('suite_tool_missing')
    cmd=[exe,*argv[1:]]
    if sealed:
        cmd=['/usr/bin/sandbox-exec','-p',_profile(wd.parent),*cmd]
    try:
        # Never pipe test output to the supervisor's JSON stream or Discord.
        with tempfile.TemporaryFile(dir=wd.parent) as log:
            proc=subprocess.run(cmd,cwd=wd,env=env,stdin=subprocess.DEVNULL,
                                timeout=timeout,stdout=log,stderr=subprocess.STDOUT)
            if not proc.returncode:
                log.seek(max(0,log.tell()-2**20))
                return {'tests':'N/A'} if argv==INSTALL else _counts(log.read(2**20))
            if proc.returncode:
                if proc.returncode==2 and argv[:4]==['python3','-I','-B','-c'] and argv[-2] in ('pr_scope','ci_select'):
                    raise SuiteFailure('android_build_required' if argv[-2]=='pr_scope'
                                       else 'additional_ci_required')
                # Private bounded diagnostics only. No paths or output on stdout.
                log.seek(max(0,log.tell()-65536))
                with tempfile.NamedTemporaryFile(prefix='team-suite-failed-',suffix='.log',
                                                 dir='/private/tmp',delete=False) as local:
                    data=log.read(65536)
                    local.write(data)
                raise _failure(wd,index,proc.returncode,data,files,install)
    except (OSError,subprocess.TimeoutExpired):
        raise SuiteFailure(f'suite_{index}_unavailable') from None


def _phase(tree,commands,counts,timeout,*,offset=0,repeat=False,changed=()):
    with tempfile.TemporaryDirectory(dir='/private/tmp') as tmp:
        files=_preflight(tree)
        wd=Path(tmp)/'project'
        _copy(tree,wd)
        pnpm=any(cmd[0]=='pnpm' for cmd in commands)
        if not offset:
            tools={cmd[0] for cmd in commands}
            site_scope=(commands == [['team-scope', 'ci_select']] and isinstance(changed,(list,tuple))
                        and any(isinstance(n,str) and n.startswith('apps/') for n in changed))
            if site_scope:
                tools.add('npm')
            cache=bool(tools & {'cargo','npm'} or any(cmd[0]=='pnpm' and
                       len(cmd)>1 and cmd[1] in ('install','i','fetch') for cmd in commands))
            env=_environment(wd.parent,pnpm,cache=cache,tools=tools)
            for index,argv in enumerate(commands,1):
                if argv[0]=='team-scope':
                    check(len(argv)==2 and argv[1] in ('ci_select','pr_scope')
                          and isinstance(changed,(list,tuple)) and changed,'invalid_scope')
                    from gitops import source_path
                    # Lockfiles are selector evidence only, never new author targets.
                    changed=[n if argv[1]=='ci_select' and isinstance(n,str) and
                             re.fullmatch(r'apps/[a-zA-Z0-9_-]+/package-lock[.]json',n)
                             else source_path(n) for n in changed]
                    selector = ('scripts/ci_select.py' if argv[1]=='ci_select'
                                else '.github/scripts/pr_scope.py')
                    check(all(n.casefold()!=selector.casefold() for n in changed),'selector_changed')
                    if argv[1]=='ci_select':
                        # The system tz database is a symlink outside /usr/share on macOS.
                        zones=Path('/usr/share/zoneinfo').resolve()
                        if zones.is_dir():
                            _cache_copy(zones,wd.parent/'zoneinfo')
                            env['PYTHONTZPATH']=str(wd.parent/'zoneinfo')
                    source=Path(__file__).with_name('team_scope.py').read_text()
                    argv=['python3','-I','-B','-c',source,argv[1],json.dumps(list(changed))]
                result=_run(wd,argv,env,index,files=files,timeout=timeout)
                if commands[0][0]=='team-scope' and not all(result.get('unittest') or [0]):
                    raise SuiteFailure('missing_scope_tests')
                if site_scope and not (any(result.get('node', ())) or any(result.get('vitest', ()))):
                    raise SuiteFailure('missing_scope_tests')
                counts.append(result)
            return
        if repeat==FLUTTER_INSTALL:
            env=_environment(wd.parent,False,tools={'flutter'})
            check('FLUTTER_ROOT' in env,'suite_tool_missing')
            _run(wd,FLUTTER_INSTALL,env,'install',timeout=timeout)
        elif repeat:
            _run(wd,INSTALL,_environment(wd.parent,True),'install',timeout=timeout)
        # No package-manager binary, home, temp or PATH from a previous phase.
        with tempfile.TemporaryDirectory(dir='/private/tmp') as native_home:
            if repeat==FLUTTER_INSTALL:
                # Launch a fresh, trusted SDK rather than binaries writable
                # by the previous sandbox. Only pub outputs in the new project
                # are used for package resolution, never the analyzed tree.
                env=_environment(Path(native_home),False,cache=False,tools={'flutter'})
                check('FLUTTER_ROOT' in env,'suite_tool_missing')
            else:
                env=_environment(Path(native_home),pnpm,cache=False)
            for index,argv in enumerate(commands,offset+1):
                counts.append(_run(wd,argv,env,index,sealed=False,files=files,timeout=timeout))


@contextmanager
def build_slot(wait=900, *, directory=None):
    """One suite at a time per installed bridge. No lockfile or stale PID.

    All task subprocesses share the runtime directory, never the checked-out
    candidate. A native test of the bridge itself has its own disposable copy.
    """
    target=Path(__file__).resolve().parent if directory is None else directory
    fd=os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        deadline=time.monotonic()+wait
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                left=deadline-time.monotonic()
                if left<=0:
                    raise SuiteFailure('suite_slot_timeout') from None
                time.sleep(min(0.25,left))
        yield
    finally:
        os.close(fd)


def verify(tree,commands,native=(),*,timeout=DEFAULT_TIMEOUT,changed=()):
    """Call only after verifying the pinned local plan and separate native consent.

    Seatbelt cannot be nested on macOS. For projects exercising Seatbelt itself
    the owner may explicitly approve a second native phase. Do not reuse any
    files generated by earlier tests. Repeat only the approved offline frozen
    install in Seatbelt against a fresh copy before the native commands.
    """
    check(type(timeout) is int and 1<=timeout<=7200,'invalid_suite_timeout')
    check(isinstance(commands,list) and commands and isinstance(native,(list,tuple)),'invalid_suite')
    for argv in [*commands,*native]:
        check(isinstance(argv,list) and argv and all(
            isinstance(s,str) and s and len(s)<=1024 and not re.search(r'[\x00-\x1f]',s)
            for s in argv) and re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.+-]*',argv[0]),'invalid_suite')
    if any(argv[0]=='team-scope' for argv in [*commands,*native]):
        check(len(commands)==1 and not native,'invalid_scope')
    try:
        counts=[]
        with build_slot():
            _phase(Path(tree),commands,counts,timeout,changed=changed)
            if native:
                _phase(Path(tree),native,counts,timeout,offset=len(commands),repeat=(
                    FLUTTER_INSTALL if flutter_plan(commands,native) else commands[0]==INSTALL))
    except (OSError,subprocess.TimeoutExpired):
        raise SuiteFailure('suite_io_failed') from None
    result=dict(ok=True,suites=len(commands)+len(native))
    if any(isinstance(c,dict) and c for c in counts):
        result['counts']=counts
    return result
