"""Private, immutable Git bases for small flat Python unittest folders."""
import os
from pathlib import Path
import re
import stat
import tempfile

from gitops import Refused, digest, public_text, require, source_path
from local_snapshot import LOCAL_ENV, _git, inspect


def _sources(folder):
    folder = Path(folder)
    require(folder.is_absolute() and folder.resolve(strict=True) == folder
            and folder not in (Path.home(), Path('/')), 'invalid_local_project')
    for parent in [folder, *folder.parents]:
        require(not os.path.lexists(parent/'.git') and
                not ((parent/'HEAD').is_file() and (parent/'objects').is_dir()), 'existing_git')
    data = {}
    total = 0
    with os.scandir(folder) as items:
        for i, item in enumerate(items):
            name = item.name
            st = item.stat(follow_symlinks=False)
            require(i < 64 and stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid()
                    and st.st_nlink == 1 and st.st_size <= 131072, 'unsupported_entry')
            if name == 'README.md':
                continue
            require(re.fullmatch(r'[A-Za-z_]\w*\.py', name, re.ASCII)
                    and not re.search(r'credential|secret|token|password|private|key|config|settings', name, re.I)
                    and name.lower() not in data, 'unsupported_python_project')
            source_path(name)
            with os.fdopen(os.open(item.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                require(os.path.samestat(st, os.fstat(f.fileno())), 'source_changed')
                body = f.read(131073)
            total += len(body)
            require(len(body) == st.st_size and total <= 1048576, 'unsupported_size')
            public_text(body.decode(), 131072)
            data[name.lower()] = (name, body, '100755' if st.st_mode & 0o111 else '100644')
    sources = sorted(data.values())
    require(any(name.startswith('test_') and b'unittest' in body for name, body, _ in sources)
            and any(not name.startswith('test_') for name, _, _ in sources), 'missing_suite')
    return sources


def eligible(cwd):
    try:
        _sources(cwd)
        return True
    except (OSError, ValueError, Refused):
        return False


def _private(path):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
            and not st.st_mode & 0o077, 'unsafe_detached_directory')


def snapshot(cwd, root, alias):
    """Return a separate branch store. Never write to or execute the input."""
    cwd, root = Path(cwd), Path(root)
    sources = _sources(cwd)
    require(root.is_absolute() and root.resolve() == root and not root.is_relative_to(cwd)
            and not cwd.is_relative_to(root), 'invalid_detached_root')
    root.mkdir(mode=0o700, exist_ok=True)
    store = root/'.detached'
    store.mkdir(mode=0o700, exist_ok=True)
    _private(store)
    # Use Git plumbing so no checkout, filters, hooks or user Git config run.
    epoch = '2000-01-01T00:00:00+0000'
    env = dict(LOCAL_ENV, GIT_AUTHOR_DATE=epoch, GIT_COMMITTER_DATE=epoch)
    with tempfile.TemporaryDirectory(dir=store) as tmp:
        stage = Path(tmp)/'repo'
        stage.mkdir(mode=0o700)
        def git(*args, data=None):
            return _git(stage, *args, data=data, env=env).decode().strip()
        git('init', '--template=', '-b', 'main')
        for name, body, mode in sources:
            path = stage/name
            with path.open('xb') as out:
                out.write(body)
            path.chmod(0o700 if mode == '100755' else 0o600)
            oid = git('hash-object', '-w', '--stdin', data=body)
            git('update-index', '--add', '--cacheinfo', mode, oid, name)
        commit = git('commit-tree', git('write-tree'), '-m', 'Local Python snapshot')
        git('update-ref', 'refs/heads/main', commit)
        repo = store/digest((alias+'\0'+commit).encode())
        if not os.path.lexists(repo):
            try:
                stage.rename(repo)
            except OSError:
                if not os.path.lexists(repo):
                    raise
        _private(repo)
        require(inspect(repo) == dict(base='main', baseSha=commit), 'detached_base_changed')
        require(_sources(cwd) == sources, 'source_changed')
        return repo
