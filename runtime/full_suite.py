"""Run approved project commands against a fresh, disposable snapshot on macOS."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from execute import check, Stop


def _profile(root):
    paths=['/usr/bin','/bin','/usr/lib','/usr/share','/usr/libexec','/System/Library',
           '/Library/Developer/CommandLineTools','/Applications/Xcode.app',
           '/opt/homebrew/Cellar','/opt/homebrew/opt','/opt/homebrew/bin',
           str(root)]
    return '''(version 1)
(deny default)
(allow sysctl-read)
(allow process-info* signal (target same-sandbox))
(allow file-read* (literal "/"))
(allow process-fork)
(allow file-read-metadata (literal "/")(literal "/private")(literal "/private/tmp")(literal "/etc")(literal "/tmp")(literal "/var")
    (literal "/opt")(literal "/opt/homebrew")(literal "/usr")(literal "/Applications"))
(allow file-read* (literal "/dev/null")(literal "/dev/urandom")(literal "/dev/random")
                  (literal "/private/etc/localtime")(literal "/private/etc/hosts")(literal "/private/var/select/sh"))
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


def _environment(root,pnpm,*,cache=True):
    home=root/'home'
    home.mkdir()
    temp=root/'tmp'
    temp.mkdir()
    path='/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/python@3.13/libexec/bin:/opt/homebrew/bin:/usr/bin:/bin'
    if pnpm:
        # Copy the package manager and store. The repository has no access
        # to the original package cache or the owner's configuration files.
        binary=Path.home()/'.local/lib/node_modules/pnpm'
        if binary.is_dir():
            shutil.copytree(binary,root/'pnpm',symlinks=True)
            path=str(root/'pnpm/bin')+':'+path
            (root/'pnpm/bin/pnpm').symlink_to('pnpm.cjs')
        store=Path.home()/'Library/pnpm/store/v10'
        if cache and store.is_dir():
            shutil.copytree(store,home/'Library/pnpm/store/v10',symlinks=True)
    return dict(PATH=path,HOME=str(home),TMPDIR=str(temp),LANG='en_US.UTF-8',
                CI='true',GIT_CONFIG_NOSYSTEM='1',GIT_TERMINAL_PROMPT='0',
                npm_config_offline='true',npm_config_ignore_pnpmfile='true',npm_config_store_dir=str(home/'Library/pnpm/store'),
                npm_config_manage_package_manager_versions='false',NODE_OPTIONS='--openssl-config=/dev/null')


INSTALL=['pnpm','install','--offline','--frozen-lockfile','--ignore-scripts']


def _counts(data):
    # Only export numeric totals, never output fragments from the project.
    data=re.sub(rb'\x1b\[[0-9;]*m',b'',data)
    rules={'vitest':rb'^\s*Tests\s+(\d{1,8}) passed',
           'node':rb'^(?:#|\xe2\x84\xb9) pass (\d{1,8})\s*$',
           'unittest':rb'^Ran (\d{1,8}) tests? in '}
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
    return counts


def _run(wd, argv, env, index, *, sealed=True):
    exe=shutil.which(argv[0],path=env['PATH'])
    check(exe,'suite_tool_missing')
    cmd=[exe,*argv[1:]]
    if sealed:
        cmd=['/usr/bin/sandbox-exec','-p',_profile(wd.parent),*cmd]
    try:
        # Never pipe test output to the supervisor's JSON stream or Discord.
        with tempfile.TemporaryFile(dir=wd.parent) as log:
            proc=subprocess.run(cmd,cwd=wd,env=env,stdin=subprocess.DEVNULL,
                                timeout=600,stdout=log,stderr=subprocess.STDOUT)
            if not proc.returncode:
                log.seek(max(0,log.tell()-2**20))
                return {'tests':'N/A'} if argv==INSTALL else _counts(log.read(2**20))
            if proc.returncode:
                # Private bounded diagnostics only. No paths or output on stdout.
                log.seek(max(0,log.tell()-65536))
                with tempfile.NamedTemporaryFile(prefix='team-suite-failed-',suffix='.log',
                                                 dir='/private/tmp',delete=False) as local:
                    local.write(log.read(65536))
    except (OSError,subprocess.TimeoutExpired):
        raise Stop(f'suite_{index}_unavailable') from None
    check(proc.returncode==0,f'suite_{index}_failed')


def _phase(tree,commands,counts,*,offset=0,repeat=False):
    with tempfile.TemporaryDirectory(dir='/private/tmp') as tmp:
        wd=Path(tmp)/'project'
        _copy(tree,wd)
        pnpm=any(cmd[0]=='pnpm' for cmd in commands)
        if not offset:
            env=_environment(wd.parent,pnpm)
            for index,argv in enumerate(commands,1):
                counts.append(_run(wd,argv,env,index))
            return
        if repeat:
            _run(wd,INSTALL,_environment(wd.parent,True),'install')
        # No package-manager binary, home, temp or PATH from a previous phase.
        with tempfile.TemporaryDirectory(dir='/private/tmp') as native_home:
            env=_environment(Path(native_home),pnpm,cache=False)
            for index,argv in enumerate(commands,offset+1):
                counts.append(_run(wd,argv,env,index,sealed=False))


def verify(tree,commands,native=()):
    """Call only after verifying the pinned local plan and separate native consent.

    Seatbelt cannot be nested on macOS. For projects exercising Seatbelt itself
    the owner may explicitly approve a second native phase. Do not reuse any
    files generated by earlier tests. Repeat only the approved offline frozen
    install in Seatbelt against a fresh copy before the native commands.
    """
    check(isinstance(commands,list) and commands and isinstance(native,(list,tuple)),'invalid_suite')
    for argv in [*commands,*native]:
        check(isinstance(argv,list) and argv and all(
            isinstance(s,str) and s and len(s)<=1024 and not re.search(r'[\x00-\x1f]',s)
            for s in argv) and re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.+-]*',argv[0]),'invalid_suite')
    try:
        counts=[]
        _phase(Path(tree),commands,counts)
        if native:
            _phase(Path(tree),native,counts,offset=len(commands),repeat=commands[0]==INSTALL)
    except OSError:
        raise Stop('suite_io_failed') from None
    result=dict(ok=True,suites=len(commands)+len(native))
    if any(isinstance(c,dict) and c for c in counts):
        result['counts']=counts
    return result
