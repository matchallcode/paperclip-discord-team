"""A single local branch per owner-requested Pi job. No push or merge."""
import json
import re
import tempfile
from pathlib import Path

from execute import Stop, check
from gitops import save, Refused
import local_snapshot as git
import full_suite
from multiproject import config
from workspace import directory


def _check(tree, source, branch, base):
    check(not tree.is_symlink() and tree.resolve(strict=True) == tree, 'worktree_path')
    check(git._git(tree, 'rev-parse', '--path-format=absolute', '--git-common-dir') ==
          git._git(source, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'worktree_origin')
    head = git.inspect(tree)
    check(head['base'] == branch, 'worktree_branch')
    git._git(tree, 'merge-base', '--is-ancestor', base, head['baseSha'])
    return head['baseSha']


def _complete(source, tree, record, state, out):
    save(record, dict(state, done=out))
    # Never force a removal. Ignored outputs may include unique artifacts.
    try:
        if not git._git(tree, 'status', '--porcelain', '--ignored', '-z'):
            git._git(source, 'worktree', 'remove', str(tree))
    except Refused:
        pass
    return out


def execute(q, root, source):
    message = q['message']
    check(isinstance(message, str) and re.fullmatch('[0-9]{17,20}', message), 'session')
    branch = 'qwen/' + message
    root.mkdir(mode=0o700, exist_ok=True)
    check(root.resolve() == root, 'unsafe_root')
    record = root / ('.qwen-' + message + '.json')
    tree = root / ('qwen-' + message)
    check(not record.is_symlink() and not tree.is_symlink(), 'worktree_path')
    scope = {k:q[k] for k in ('alias', 'pin', 'message')}
    if record.exists():
        state = json.loads(record.read_text())
        check(scope == state['scope'], 'project_changed')
        if 'done' in state:
            return dict(ok=True, done=state['done']) if q['op']=='qwen-prepare' else state['done']
    else:
        check(q['op']=='qwen-prepare' and not tree.exists(), 'worktree_missing')
        base = git.inspect(source)['baseSha']
        git._git(source, 'worktree', 'add', '-b', branch, str(tree), base)
        state = dict(scope=scope, base=base)
        save(record, state)
    base = state['base']
    head = _check(tree, source, branch, base)
    if q['op']=='qwen-prepare':
        return dict(ok=True, cwd=str(tree), base=base, branch=branch)

    # Keep edits in the isolated checkout on failures. The tested candidate
    # includes additions and deletions, never ignored dependency directories.
    git._git(tree, 'add', '-A', '--')
    candidate = git._git(tree, 'write-tree').decode().strip()
    names = git._git(tree, 'diff', '--no-renames', '--name-only', '-z', base, candidate).decode().split('\0')[:-1]
    if not names:
        out = dict(ok=False, summary='未检测到净改动，未追加项目检查 · '+branch, repairable=False)
        return _complete(source, tree, record, state, out)
    try:
        conf = config(q['alias'], source)
    except Stop as exc:
        if str(exc)!='missing_suite':
            raise
        return dict(ok=False, summary='没有可用的项目测试配置，未验证 · 保留工作区 '+branch, repairable=False)
    try:
        # Checkout only the fixed Git tree, without .git, generated files or
        # mutable dependencies. Reuse the same build slot, runner and selectors.
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp).resolve()
            env = dict(git.LOCAL_ENV, GIT_INDEX_FILE=str(path/'index'))
            git._git(tree, 'read-tree', candidate, env=env)
            copy = path/'candidate'
            copy.mkdir()
            git._git(tree, 'checkout-index', '--all', '--prefix='+str(copy)+'/', env=env)
            result = full_suite.verify(copy, conf['commands'], native=conf['native'], changed=names)
    except full_suite.SuiteFailure as exc:
        return dict(ok=False, summary='测试失败 · '+str(exc)+' · 保留工作区 '+branch,
                    diagnostic=exc.diagnostic, repairable=exc.repairable)
    check(result['ok'] and result['suites']==len(conf['commands']+conf['native']), 'suite_failed')
    check(directory(q)==source and _check(tree, source, branch, base)==head, 'project_changed')
    git._git(tree, 'add', '-A', '--')
    check(git._git(tree, 'write-tree').decode().strip()==candidate, 'candidate_changed')
    sha = head
    if git._git(tree,'rev-parse','HEAD^{tree}').decode().strip() != candidate:
        sha = git._git(tree, 'commit-tree', candidate, '-p', head, '-m', 'Qwen4 local changes').decode().strip()
        git._git(tree, 'update-ref', 'refs/heads/'+branch, sha, head)
    out = dict(result, branch=branch, sha=sha, base=base, changed=len(names),
               summary=f"本地分支 {branch} · {sha[:12]} · 变更 {len(names)} 个文件 · 项目检查通过 {result['suites']} 项")
    for counts in result.get('counts', []):
        for name in ('unittest','vitest','node','changed_tests_passed'):
            if counts.get(name):
                out['summary'] += ' · '+name+' '+', '.join(map(str, counts[name]))
    return _complete(source, tree, record, state, out)
