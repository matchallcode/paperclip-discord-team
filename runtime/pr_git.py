"""Diff an immutable PR in a disposable bare Git store. Never check out PR files.

The returned patches are raw, untrusted input for the local evidence filter.
"""
import json
from pathlib import Path
import tempfile

from execute import Stop, check
from gitops import GIT, GH, SHA, Refused, run
from local_snapshot import _git, LOCAL_ENV

_STATUS = {'A': 'added', 'M': 'modified', 'D': 'removed', 'R': 'renamed', 'T': 'changed'}


def _parse(raw):
    if not raw:
        return []
    header, separator, body = raw.partition(b'\0\0diff --git ')
    check(separator, 'github_git_format')
    fields = iter(header.split(b'\0'))
    entries = []
    # Git emits --raw, then --numstat, then the patches, all in the same order.
    # NUL-delimited filenames remain exact even for tabs, newlines and renames.
    for meta in fields:
        if not meta.startswith(b':'):
            first = meta
            break
        before, after, _, _, status = meta[1:].decode('ascii').split()
        kind = status[0]
        name = next(fields).decode()
        item = dict(status=_STATUS[kind], old_mode=before, new_mode=after)
        if kind == 'R':
            item['previous_filename'] = name
            name = next(fields).decode()
        item['filename'] = name
        entries.append(item)
    else:
        raise Stop('github_git_format')
    patches = iter(body.split(b'\ndiff --git '))
    for i, item in enumerate(entries):
        added, removed, name = (next(fields) if i else first).split(b'\t', 2)
        if not name:
            check(next(fields).decode() == item.get('previous_filename'), 'github_git_order')
            name = next(fields)
        check(name.decode() == item['filename'], 'github_git_order')
        # File type changes have one raw record but delete + add patch sections.
        blocks = [next(patches)]
        if item['status'] == 'changed':
            blocks.append(next(patches))
        if added == removed == b'-':
            item.update(binary=True, patch=None, additions=0, deletions=0, changes=0)
            continue
        a, d = int(added), int(removed)
        item.update(additions=a, deletions=d, changes=a+d)
        hunks = []
        for block in blocks:
            _, marker, rest = block.partition(b'\n@@ ')
            if marker:
                hunks.append(b'@@ ' + rest.removesuffix(b'\n'))
        patch = b'\n'.join(hunks)
        check(patch.count(b'\n+') == a and patch.count(b'\n-') == d, 'github_git_counts')
        try:
            item['patch'] = patch.decode()
        except UnicodeDecodeError:
            item.update(patch=None, unavailable='non_utf8')
    check(next(fields,None) is None and next(patches,None) is None, 'github_git_order')
    return entries


def _merge_base(bare,repo,base,head):
    for depth in (0, 64, 512, 4096, None):
        if depth != 0:
            # Use only GitHub HTTPS and the upstream credential helper. No local
            # remote config, custom credential helpers or checkout hooks here.
            args = ['-c','protocol.https.allow=always','-c','credential.helper=',
                    '-c',f'credential.https://github.com.helper=!{GH} auth git-credential',
                    '-c','http.followRedirects=false','-c','gc.auto=0','fetch',
                    '--no-tags','--no-recurse-submodules','--no-write-fetch-head']
            if depth:
                args.append('--depth='+str(depth))
            elif (bare/'shallow').exists():
                args.append('--unshallow')
            _git(bare,*args,'https://github.com/'+repo+'.git',base,head)
        try:
            common = _git(bare,'merge-base','--all',base,head).decode().splitlines()
        except Refused:
            continue
        check(len(common)==1 and SHA.fullmatch(common[0]), 'github_git_merge_base')
        return common[0]
    raise Stop('github_git_merge_base')


def files(cwd,repo,number,base,head):
    """Use the caller's validated GitHub PR identity. Never modify local refs."""
    from github_context import _origin
    check(type(number) is int and number>0 and all(isinstance(x,str) and SHA.fullmatch(x)
          for x in (base,head)), 'github_git_identity')
    try:
        check(_origin(cwd)==repo,'github_git_origin')
        objects = Path(_git(cwd,'rev-parse','--path-format=absolute','--git-path','objects').decode().rstrip('\n'))
        check(objects.is_absolute() and objects.is_dir(), 'github_git_objects')
        with tempfile.TemporaryDirectory(prefix='pr-review-') as temp:
            bare = Path(temp)
            run([GIT,'init','--bare','--template=',str(bare)],failure='github_git_init',env=LOCAL_ENV)
            # An alternates file keeps all Git operations on the scratch repo.
            # Never use the source project's active index, filters or diff drivers.
            (bare/'objects/info/alternates').write_text(json.dumps(str(objects),ensure_ascii=False)+'\n')
            common = _merge_base(bare,repo,base,head)
            result = _parse(_git(bare,'-c','core.attributesFile=/dev/null','diff',
                        '--no-ext-diff','--no-textconv','--no-color','--ignore-submodules=none',
                        '--raw','--numstat','-z','--patch','--find-renames',common,head,'--'))
        check(_origin(cwd)==repo,'github_git_origin')
        return result
    except (Refused,UnicodeError,OSError,ValueError,KeyError,IndexError,StopIteration) as exc:
        raise Stop('github_git_diff') from exc
