"""Private, immutable Git bases for projects without a first commit."""
import os
from pathlib import Path
import re
import stat
import tempfile

from gitops import Refused, digest, public_text, require, source_path
from local_snapshot import LOCAL_ENV, _git, inspect


# Only Cargo source, build inputs and test fixtures. Never import an owner's
# target/, local credentials, IDE settings, signing assets or Git metadata.
_RUST = {'src','libs','tests','benches','examples','res'}
_DART = {'lib','test','integration_test'}
_ASSETS = {'.png','.jpg','.jpeg','.svg','.webp','.ttf','.otf','.frag','.glsl','.arb'}
# Public hbb_common test fixtures (Windows copies may use CRLF). No other
# private keys are accepted, including replacements at the same path.
_TLS = {'libs/hbb_common/tests/data/websocket-cert.pem':'ddc7293a61f20ae6aee61d940a72a9994e3d2a7f35b025e7eeffbecfcd10ca71',
        'libs/hbb_common/tests/data/websocket-key.pem':'95cf7a0a6890435c98bb3f644678d4fd20d80ff4a296d438a515802e233c6ec9'}


def _read_tree(folder, roots, files, suffixes):
    sources = {}
    total = count = 0
    def visit(directory, prefix=''):
        nonlocal total, count
        with os.scandir(directory) as entries:
            for item in entries:
                count += 1
                require(count <= 8000, 'unsupported_size')
                name = prefix + item.name
                # Traverse only the selected roots, including nested fixture
                # directories. Do not descend into unrelated build outputs.
                if name not in files and not any(name == root or name.startswith(root+'/')
                        or root.startswith(name+'/') for root in roots):
                    continue
                if item.name.startswith('.') or item.name in ('target','node_modules','build','__pycache__'):
                    continue
                require(not item.is_symlink() and len(name) <= 300 and
                        not re.search(r'[\x00-\x1f"]',name), 'unsupported_entry')
                if item.is_dir(follow_symlinks=False):
                    require(name not in files and not os.path.lexists(Path(item.path)/'.git'), 'nested_git')
                    visit(item.path, name+'/')
                    continue
                path = Path(item.path)
                if (name not in files and name not in _TLS and path.suffix not in suffixes
                        and not ('Cargo.toml' in files and path.name in ('Cargo.toml','Cargo.lock'))):
                    continue
                st = item.stat(follow_symlinks=False)
                total += st.st_size
                require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1
                        and st.st_size <= 4*1024**2 and total <= 64*1024**2
                        and path.resolve(strict=True) == path, 'unsupported_entry')
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                    require(os.path.samestat(st, os.fstat(f.fileno())), 'source_changed')
                    body = f.read(st.st_size+1)
                require(len(body) == st.st_size, 'source_changed')
                if name in _TLS:
                    require(digest(body.replace(b'\r\n',b'\n')) == _TLS[name], 'unexpected_fixture')
                else:
                    require(not re.search(rb'-----BEGIN [^\n]*PRIVATE KEY',body), 'unexpected_key')
                sources[name] = body
    visit(folder)
    return sources


def _rust(folder):
    require(not (folder/'.git').is_symlink() and (folder/'.git').is_dir()
            and _git(folder,'rev-parse','--show-toplevel').decode().rstrip('\n') == str(folder)
            and _git(folder,'symbolic-ref','HEAD').startswith(b'refs/heads/')
            and not _git(folder,'for-each-ref','--count=1')
            and not _git(folder,'ls-files','-z'), 'existing_git')
    data = _read_tree(folder, _RUST | {'flutter/test/fixtures'}, {'Cargo.toml','Cargo.lock','build.rs'},
                      {'.rs','.h','.hpp','.cc','.c','.cpp','.mm','.proto','.css','.html','.tis',
                       '.ico','.gif','.md','.json','.cmake'} | _ASSETS)
    require({'Cargo.toml','Cargo.lock'} <= data.keys() and any(n.startswith('src/') and
            n.endswith('.rs') for n in data), 'missing_suite')
    return data


def _flutter(folder):
    data = _read_tree(folder, _DART | {'assets','shaders'}, {'pubspec.yaml','pubspec.lock','analysis_options.yaml'},
                      {'.dart'} | _ASSETS)
    require({'pubspec.yaml','pubspec.lock'} <= data.keys() and
            re.search(rb'sdk:\s*flutter',data['pubspec.yaml']) and
            any(n.startswith('test/') and n.endswith('_test.dart') for n in data), 'missing_suite')
    # Vendor only an independently bound package. Match the manifest and
    # lockfile literally, without resolving any user-controlled symlinks.
    pattern = rb'''(?m)^[ \t]+path:[ \t]*["']?([\w./-]+)["']?[ \t]*\r?$'''
    paths = re.findall(pattern,data['pubspec.yaml'])
    require(paths == re.findall(pattern,data['pubspec.lock']) and len(paths) <= 1 and
            len(re.findall(rb'\bpath[ \t]*:',data['pubspec.yaml'])) == len(paths)
            and data['pubspec.lock'].count(b'source: path') == len(paths), 'unsupported_dependency')
    if paths:
        from project_profiles import _load
        raw = paths[0]
        require(re.fullmatch(rb'(?:\.\./)+[\w-]+(?:/[\w-]+)*',raw), 'unsupported_dependency')
        dep = Path(os.path.normpath(folder / raw.decode()))
        require(str(dep) in _load('projects.json').values() and dep not in (Path('/'),Path.home())
                and not str(dep).startswith('/Volumes/') and dep.resolve(strict=True)==dep
                and not folder.is_relative_to(dep), 'unbound_dependency')
        package = _read_tree(dep, {'lib','assets','shaders'}, {'pubspec.yaml'}, {'.dart'} | _ASSETS)
        require('pubspec.yaml' in package and not re.search(rb'\bpath[ \t]*:',package['pubspec.yaml']) and
                any(n.startswith('lib/') for n in package), 'unsupported_dependency')
        data.update({'vendor/local/'+k:v for k,v in package.items()})
        for name in ('pubspec.yaml','pubspec.lock'):
            data[name] = re.sub(pattern,lambda m:m[0].replace(raw,b'vendor/local'),data[name])
    return data


def profile(cwd):
    if (cwd/'Cargo.toml').is_file():
        return dict(stack='Rust',mode='团队副本',reason='空 Git 的 Cargo 源码副本，需离线依赖')
    if (cwd/'pubspec.yaml').is_file():
        return dict(stack='Flutter',mode='团队副本',reason='Dart 和资源副本，本地依赖只读，测试另需确认')
    return dict(stack='Python',mode='团队副本',reason='仅根目录 Python 快照和独立分支')


def editable(cwd,name):
    stack = profile(cwd)['stack']
    if stack == 'Rust':
        return name.endswith('.rs') and name.split('/')[0] in _RUST - {'res'}
    if stack == 'Flutter':
        return name.endswith('.dart') and name.split('/')[0] in _DART
    return re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*[.]py',name)


def _sources(folder):
    folder = Path(folder)
    require(folder.is_absolute() and folder.resolve(strict=True) == folder
            and folder not in (Path.home(), Path('/')), 'invalid_local_project')
    for parent in folder.parents:
        require(not os.path.lexists(parent/'.git') and
                not ((parent/'HEAD').is_file() and (parent/'objects').is_dir()), 'existing_git')
    if (folder/'Cargo.toml').is_file() and os.path.lexists(folder/'.git'):
        return sorted((n,b,'100644') for n,b in _rust(folder).items())
    require(not os.path.lexists(folder/'.git') and not ((folder/'HEAD').is_file()
            and (folder/'objects').is_dir()), 'existing_git')
    if (folder/'pubspec.yaml').is_file():
        return sorted((n,b,'100644') for n,b in _flutter(folder).items())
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
            path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            with path.open('xb') as out:
                out.write(body)
            path.chmod(0o700 if mode == '100755' else 0o600)
        paths = ''.join(n+'\n' for n,_,_ in sources).encode()
        ids = git('hash-object','--no-filters','-w','--stdin-paths',data=paths).splitlines()
        require(len(ids)==len(sources),'source_changed')
        index = ''.join(f'{mode} {oid}\t{name}\0' for oid,(name,_,mode) in zip(ids,sources))
        git('update-index','-z','--index-info',data=index.encode())
        commit = git('commit-tree', git('write-tree'), '-m', 'Local '+profile(stage)['stack']+' snapshot')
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
