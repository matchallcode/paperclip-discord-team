"""Local-only delivery. The working tree and the user's index are never edited."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from gitops import ENV, GIT, SHA, digest, require, run, source_path, tracked

LOCAL_ENV = dict(ENV, GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0")


def _cmd(cwd, *args):
    return [GIT, '--no-replace-objects', '-C', str(cwd),
            '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
            '-c', 'core.splitIndex=false', '-c', 'protocol.allow=never',
            '-c', 'commit.gpgsign=false', *args]


def _git(cwd, *args, data=None, env=None):
    return run(_cmd(cwd, *args), data, 'local_git_failed', timeout=180, env=env or LOCAL_ENV)


def inspect(cwd):
    cwd = Path(cwd)
    require(cwd.is_absolute() and cwd.resolve(strict=True) == cwd
            and cwd not in (Path('/'), Path.home()) and not (cwd/'.git').is_symlink(),
            'invalid_local_project')
    require(_git(cwd, 'rev-parse', '--show-toplevel').decode().rstrip('\n') == str(cwd),
            'not_project_root')
    ref = _git(cwd, 'symbolic-ref', 'HEAD').decode().rstrip('\n')
    require(re.fullmatch(r'refs/heads/[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,159}', ref)
            and '..' not in ref, 'bad_branch')
    commit = _git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}').decode().strip()
    require(SHA.fullmatch(commit), 'bad_commit')
    return dict(base=ref[len('refs/heads/'):], baseSha=commit)


def _manifest(cwd, base):
    require(inspect(cwd)['baseSha'] == base, 'base_changed')
    entries = {}
    for item in _git(cwd, 'ls-tree', '-rz', base).split(b'\0'):
        if not item:
            continue
        meta, name = item.split(b'\t', 1)
        mode, kind, oid = meta.decode('ascii').split()
        require(mode in ('100644','100755') and kind == 'blob' and SHA.fullmatch(oid),
                'unsupported_symlink_or_submodule')
        name = name.decode('utf-8')
        require(all(p.lower() not in ('','.','..','.git') for p in name.split('/')),
                'invalid_tree_entry')
        entries[name] = (mode, oid)
    return entries


def prepare(cwd, tree, baseSha):
    """Materialize raw blobs, without invoking checkout filters or export rules."""
    entries = _manifest(cwd, baseSha)
    tree = Path(tree)
    require(tree.is_absolute() and tree.parent.resolve(strict=True) == tree.parent
            and not tree.exists() and not tree.is_symlink(), 'session_exists')
    tree.mkdir(mode=0o700)
    try:
        with subprocess.Popen(_cmd(cwd,'cat-file','--batch'), env=LOCAL_ENV,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            try:
                for name,(mode,oid) in entries.items():
                    proc.stdin.write((oid+'\n').encode())
                    proc.stdin.flush()
                    header = proc.stdout.readline(128).split()
                    require(len(header)==3 and header[:2]==[oid.encode(),b'blob']
                            and header[2].isdigit(), 'missing_local_blob')
                    size = int(header[2])
                    target = tree/name
                    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with target.open('xb') as output:
                        while size:
                            part = proc.stdout.read(min(size, 1024*1024))
                            require(part, 'truncated_local_blob')
                            output.write(part)
                            size -= len(part)
                    target.chmod(0o755 if mode=='100755' else 0o644)
                    require(proc.stdout.read(1)==b'\n', 'bad_local_blob')
                proc.stdin.close()
                require(proc.wait(timeout=15)==0, 'local_git_failed')
            finally:
                if proc.poll() is None:
                    proc.kill()
        require(inspect(cwd)['baseSha']==baseSha, 'base_changed')
        return dict(path=str(tree), baseSha=baseSha)
    except BaseException:
        shutil.rmtree(tree,ignore_errors=True)
        raise


def deliver(cwd, tree, baseSha, session, assignments, hashes):
    """Commit precisely the reviewed bytes to a create-only local branch."""
    require(isinstance(session,str) and re.fullmatch(r'\d{17,20}',session,re.ASCII), 'bad_scope')
    branch='team/'+session
    require(set(assignments)=={'codex','antigravity'} and
            all(isinstance(v,list) and v for v in assignments.values()), 'missing_dual_assignment')
    names=[source_path(p) for paths in assignments.values() for p in paths]
    require(len(set(p.casefold() for p in names))==len(names) and set(names)==set(hashes),
            'invalid_paths')
    tree=Path(tree)
    require(tree.resolve(strict=True)==tree and tree.is_dir(), 'invalid_workspace')
    entries=_manifest(cwd,baseSha)
    after=tracked(tree)
    require(set(after)==set(entries)|set(names), 'unexpected_changes')
    # Catch extra edits including chmod changes before using the clean base index.
    sources={}
    for name,(sha,x) in after.items():
        data=(tree/name).read_bytes()
        mode,oid=entries.get(name,('100644',None))
        require(x==(0o111 if mode=='100755' else 0), 'mode_changed')
        unchanged=hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()==oid
        if name in hashes:
            require(not unchanged and digest(data)==hashes[name]==sha, 'changed_files')
            sources[name]=data
        else:
            require(unchanged, 'unexpected_changes')

    with tempfile.TemporaryDirectory() as work:
        env=dict(LOCAL_ENV,GIT_INDEX_FILE=str(Path(work)/'index'))
        def git(*args, data=None):
            return _git(cwd,*args,data=data,env=env).decode().strip()
        git('read-tree',baseSha)
        parent=baseSha
        for role, paths in assignments.items():
            for name in paths:
                oid=git('hash-object','-w','--stdin',data=sources[name])
                mode=entries.get(name,('100644',None))[0]
                git('update-index','--add','--cacheinfo',mode,oid,name)
            parent=git('commit-tree',git('write-tree'),'-p',parent,'-m',role+' · local team changes')
        require(set(git('diff','--no-ext-diff','--name-only','--no-renames',baseSha,parent).splitlines())
                ==set(names), 'commit_scope')
        # One atomic transaction checks the approved HEAD and refuses collisions.
        git('update-ref','--stdin',data=(f'verify HEAD {baseSha}\n'
            f'create refs/heads/{branch} {parent}\n').encode())
    return dict(branch=branch,head=parent)
