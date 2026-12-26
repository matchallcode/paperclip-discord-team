"""Per-file checks for an approved public team candidate. No native phase."""
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from execute import Stop, check
import full_suite as suite


def _plan(name):
    check(type(name) is str and len(name)<=220, 'focused_path')
    if re.fullmatch(r'runtime/test_[A-Za-z0-9_]+\.py', name):
        return 'unittest',['python3','-B','-m','unittest','discover','-s','runtime','-p',name.split('/')[1]]
    if re.fullmatch(r'tests/(?:[A-Za-z0-9_][A-Za-z0-9_-]*/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.test\.ts', name):
        return 'vitest',['pnpm','exec','vitest','run',name]
    raise Stop('focused_path')


def _summary(framework,data,code):
    text=re.sub(rb'\x1b\[[0-9;]*m',b'',data).decode('utf8','replace')
    if framework=='unittest':
        rows=re.findall(r'^Ran (\d{1,8}) tests? in [\d.]+s\s*\n(OK|FAILED)(?: \(([^)]+)\))?\s*\Z',text,re.M)
        check(len(rows)==1,'focused_summary')
        total,status,detail=rows[0]
        counts={}
        for item in detail.split(', ') if detail else []:
            match=re.fullmatch(r'(failures|errors|skipped)=(\d{1,8})',item)
            check(match and match[1] not in counts,'focused_summary')
            counts[match[1]]=int(match[2])
        failed=counts.get('failures',0)+counts.get('errors',0)
        skipped=counts.get('skipped',0)
        passed=int(total)-failed-skipped
        check((status=='FAILED')==bool(failed),'focused_summary')
    else:
        rows=re.findall(r'^\s*Tests\s+([^\r\n(]+)\((\d{1,8})\)\s*$',text,re.M)
        check(len(rows)==1,'focused_summary')
        detail,total=rows[0]
        counts={}
        for item in detail.strip().split(' | '):
            match=re.fullmatch(r'(\d{1,8}) (failed|passed|skipped)',item)
            check(match and match[2] not in counts,'focused_summary')
            counts[match[2]]=int(match[1])
        passed,failed,skipped=(counts.get(k,0) for k in ('passed','failed','skipped'))
    check(int(total)>0 and passed>=0 and passed+failed+skipped==int(total)
          and code in (0,1) and bool(code)==bool(failed),'focused_summary')
    return dict(framework=framework,passed=passed,failed=failed,skipped=skipped)


def _test(wd,framework,argv,env):
    exe=shutil.which(argv[0],path=env['PATH'])
    check(exe,'focused_tool')
    with tempfile.TemporaryFile(dir=wd.parent) as log:
        result=subprocess.run(['/usr/bin/sandbox-exec','-p',suite._profile(wd.parent),exe,*argv[1:]],
                              env=env,cwd=wd,stdin=subprocess.DEVNULL,stdout=log,
                              stderr=subprocess.STDOUT,timeout=suite.DEFAULT_TIMEOUT)
        log.seek(max(0,log.tell()-65536))
        return _summary(framework,log.read(65536),result.returncode)


def verify(tree,paths,*,repo,visibility):
    """Return numeric summaries in approved path order. Caller owns approval and candidate checks."""
    check(repo=='matchallcode/paperclip-discord-team' and visibility=='public','focused_repo')
    check(isinstance(paths,(list,tuple)) and 1<=len(paths)<=32,'focused_paths')
    jobs=[_plan(name) for name in paths]
    check(len(set(paths))==len(paths),'focused_paths')
    tree=Path(tree)
    try:
        suite._preflight(tree)
        results=[]
        for name,(framework,argv) in zip(paths,jobs):
            with tempfile.TemporaryDirectory(dir='/private/tmp') as tmp:
                wd=Path(tmp)/'project'
                suite._copy(tree,wd)
                check((wd/name).is_file(),'focused_missing')
                pnpm=framework=='vitest'
                env=suite._environment(wd.parent,pnpm)
                if pnpm:
                    # Vitest CLI filters are substrings. Refuse ambiguous paths.
                    check(sum(name in p.relative_to(wd).as_posix()
                              for p in wd.rglob('*.test.ts'))==1,'focused_ambiguous')
                    suite._run(wd,suite.INSTALL,env,'install')
                results.append(_test(wd,framework,argv,env))
        return results
    except (OSError,subprocess.TimeoutExpired):
        raise Stop('focused_unavailable') from None
