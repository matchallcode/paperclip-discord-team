"""Immutable Git snapshots, branch delivery and guarded post-merge fast-forward."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from gitops import ENV, GIT, SHA, Refused, digest, require, run, source_path, tracked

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


def _manifest(cwd, base, prefix='', depth=0):
    """Enumerate blobs by repository. Never initialize, pull or update submodules."""
    cwd=Path(cwd)
    require(depth <= 12, 'submodule_depth')
    if depth:
        require(cwd.is_dir() and cwd.resolve(strict=True)==cwd and
                not (cwd/'.git').is_symlink() and (cwd/'.git').exists(),
                'submodule_not_initialized')
        require(_git(cwd, 'rev-parse','--show-toplevel').decode().rstrip('\n')==str(cwd)
                and _git(cwd,'rev-parse','--verify','HEAD^{commit}').decode().strip()==base,
                'submodule_commit_mismatch')
    else:
        require(inspect(cwd)['baseSha'] == base, 'base_changed')
    entries = {}
    links = []
    for item in _git(cwd, 'ls-tree', '-rz', base).split(b'\0'):
        if not item:
            continue
        meta, name = item.split(b'\t', 1)
        mode, kind, oid = meta.decode('ascii').split()
        name = name.decode('utf-8')
        require(SHA.fullmatch(oid) and all(p.lower() not in ('','.','..','.git')
                for p in name.split('/')), 'invalid_tree_entry')
        if mode=='160000' and kind=='commit':
            links.append((name,oid))
            continue
        require(mode in ('100644','100755') and kind == 'blob','unsupported_symlink_or_submodule')
        entries[prefix+name] = (mode, oid)
    yield prefix,cwd,entries
    for name,oid in links:
        yield from _manifest(cwd/name,oid,prefix+name+'/',depth+1)


def protect_links(links, names):
    for path in names:
        require(not any((path.casefold()+'/').startswith(link.casefold()) for link in links),
                'submodule_read_only')


def check_scope(cwd, baseSha, names):
    links=[prefix for prefix,_,_ in _manifest(cwd,baseSha) if prefix]
    protect_links(links,names)
    return links


def materialize(cwd, tree, baseSha):
    links=[]
    for prefix,cwd_part,entries in _manifest(cwd,baseSha):
        if prefix:
            links.append(prefix)
            (tree/prefix).mkdir(mode=0o700,parents=True,exist_ok=False)
        with subprocess.Popen(_cmd(cwd_part,'cat-file','--batch'), env=LOCAL_ENV,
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
    return links


def prepare(cwd, tree, baseSha):
    """Materialize raw blobs, without invoking checkout filters or export rules."""
    tree = Path(tree)
    require(tree.is_absolute() and tree.parent.resolve(strict=True) == tree.parent
            and not tree.exists() and not tree.is_symlink(), 'session_exists')
    tree.mkdir(mode=0o700)
    try:
        materialize(cwd,tree,baseSha)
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
    entries={}
    for prefix,_,part in _manifest(cwd,baseSha):
        if prefix:
            protect_links([prefix], names)
        entries.update(part)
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


def _fetch_tip(cwd, base, base_sha, repo):
    # Never use the checkout's URL rewrite rules, credential helpers or hooks
    # for network access. Fetch just this branch into an isolated bare repo.
    objects=Path(_git(cwd,'rev-parse','--path-format=absolute','--git-path','objects')
                 .decode().rstrip('\n'))
    require(objects.is_dir() and objects.resolve(strict=True)==objects,'unsafe_object_store')
    with tempfile.TemporaryDirectory() as bare:
        run([GIT,'init','--bare','--template=',bare],env=LOCAL_ENV)
        env=dict(LOCAL_ENV,GIT_OBJECT_DIRECTORY=str(objects))
        _git(bare,'update-ref','refs/heads/seed',base_sha,env=env)
        _git(bare,'-c','protocol.https.allow=always','-c','credential.helper=',
             '-c','credential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential',
             '-c','http.followRedirects=false','fetch','--no-auto-maintenance','--no-tags',
             '--no-recurse-submodules','https://github.com/'+repo+'.git','refs/heads/'+base,
             env=env)
        return _git(bare,'rev-parse','--verify','FETCH_HEAD^{commit}',env=env).decode().strip()


def _clean(cwd, base, base_sha, repo):
    require(inspect(cwd)==dict(base=base,baseSha=base_sha),'changed_branch')
    urls=_git(cwd,'remote','get-url','--all','origin').decode().splitlines()
    require(len(urls)==1 and urls[0].rstrip('/').removesuffix('.git').lower() in
            {prefix+repo.lower() for prefix in
                ('https://github.com/','git@github.com:','ssh://git@github.com/')},
            'changed_origin')
    gitdir=Path(_git(cwd,'rev-parse','--absolute-git-dir').decode().rstrip('\n'))
    require(not any((gitdir/f).exists() for f in ('index.lock','MERGE_HEAD','REBASE_HEAD',
            'CHERRY_PICK_HEAD','REVERT_HEAD','BISECT_START','rebase-apply','rebase-merge','sequencer')),
            'busy_checkout')
    for _,part,_ in _manifest(cwd,base_sha):
        config=_git(part,'config','--name-only','--list').decode().splitlines()
        require(not any(k.lower().startswith(('filter.','core.sparsecheckout','core.fsmonitorhookversion'))
                        for k in config),'custom_checkout')
        # Skip-worktree and assume-unchanged entries obscure local edits.
        require(all(not item or item.startswith(b'H ') for item in
                    _git(part,'ls-files','-v','-z').split(b'\0')), 'hidden_index')
        require(not _git(part,'status','--porcelain=v1','-z','--untracked-files=all',
                         '--ignore-submodules=all'),'dirty_checkout')


def follow(cwd, base, baseSha, mergeSha, repo):
    """Best effort only. A failed local follow must never replay a merged PR."""
    try:
        cwd=Path(cwd)
        require(re.fullmatch(r'[A-Za-z0-9-]{1,39}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}',repo)
                and '..' not in repo and SHA.fullmatch(baseSha) and SHA.fullmatch(mergeSha),
                'bad_follow')
        _clean(cwd,base,baseSha,repo)
        require(_fetch_tip(cwd,base,baseSha,repo)==mergeSha,'remote_advanced')
        _git(cwd,'merge-base','--is-ancestor',baseSha,mergeSha)
        # The reviewed team workflow can only add or modify regular files.
        changes=_git(cwd,'diff-tree','--no-commit-id','--no-ext-diff','--no-renames',
                     '--raw','-z','-r',baseSha,mergeSha).split(b'\0')
        for meta in changes[:-1:2]:
            fields=meta.split()
            require(fields[1] in (b'100644',b'100755') and fields[-1] in (b'A',b'M'),
                    'unsupported_checkout')
        _clean(cwd,base,baseSha,repo)
        _git(cwd,'-c','submodule.recurse=false','-c','merge.autoStash=false',
             '-c','maintenance.auto=false','merge','--ff-only','--no-autostash',
             '--no-overwrite-ignore','--no-edit',mergeSha)
        require(inspect(cwd)==dict(base=base,baseSha=mergeSha),'follow_unconfirmed')
        return '本机已快进至 '+mergeSha[:12]
    except (Refused,ValueError,TypeError,OSError,IndexError) as exc:
        reason={
            'dirty_checkout':'有未提交文件',
            'hidden_index':'索引隐藏了改动',
            'busy_checkout':'存在其他 Git 操作',
            'changed_branch':'分支或基线变化',
            'changed_origin':'仓库来源不符',
            'remote_advanced':'远端基线再次变化',
            'custom_checkout':'需人工核对检出配置',
        }.get(str(exc),'请核对本机 Git 状态')
        return '远端已合并，本机未确认快进 · '+reason
