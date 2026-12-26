"""Owner-only, click-to-open native handoffs. Creation never launches an app."""
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import tempfile
import sys
import uuid


def _private_dir(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError('handoff_directory')


def _write(path, text):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write('#!/bin/bash\nset -eu\numask 077\n' + text + '\n')
            f.flush()
            os.fchmod(f.fileno(), 0o700)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def write_handoff(root: Path, cwd: Path, role: str, session: str, alias: str,
                  prompt: str, answer: str, thread: str, *, events=None, team=False, desktop_bound=False, agy_bin=None) -> None:
    # Never copy private chat text, tool output or model-generated commands.
    del prompt, answer
    if (role not in ('codex', 'antigravity') or not re.fullmatch('[0-9]{17,20}', thread)
            or str(uuid.UUID(session)) != session.lower()):
        raise ValueError('handoff_identity')
    cwd = Path(cwd).resolve(strict=True)
    if not cwd.is_dir() or any(ord(c) < 32 for c in str(cwd)):
        raise ValueError('handoff_workspace')
    top = Path(root).resolve(strict=True) / 'handoffs'
    _private_dir(top)
    target = top / thread
    _private_dir(target)
    if role == 'codex':
        program = Path('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')
        args = ['resume', '--include-non-interactive']
        if team:
            args += ['--sandbox', 'read-only']
        args.append(session)
        desktop = 'exec /usr/bin/open ' + shlex.quote('codex://threads/' + session)
    else:
        program = top.parent.parent / 'agy/standalone/agy'
        args = ['--sandbox', '--conversation', session]
        if team:
            args += ['--mode', 'plan']
        # Only metadata from the approved turn is written. On local launch, replay
        # the same CLI thread through ACP for a fresh cross-turn file summary.
        counts = events or {}
        metrics = [str(n if type(n) is int and 0 <= n <= 10**6 else 0)
                   for n in (counts.get(k) for k in ('edit', 'command', 'test'))]
        summary = shlex.join([sys.executable, '-I', '-B', str(Path(__file__).resolve()),
                              session, thread, *metrics])
    configured = os.environ.get('PDT_' + ('AGY' if role == 'antigravity' else 'CODEX') + '_BIN')
    if role == 'antigravity' and agy_bin:
        configured = agy_bin
    if not configured and not program.is_file():
        program = shutil.which('agy' if role == 'antigravity' else 'codex') or program
    path = Path(configured or program)
    if not path.is_absolute():
        raise ValueError('handoff_cli')
    before = ('cd -- ' + shlex.quote(str(cwd)) + '\n'
              '[[ "$(/usr/bin/stat -f %d:%i .)" = ' +
              shlex.quote(f'{cwd.stat().st_dev}:{cwd.stat().st_ino}') +
              " ]] || { echo '项目目录已更换，请重新绑定。'; exit 1; }\n")
    if team:
        before += "echo '这是团队作者的隔离会话目录，非项目工作区。请等待团队任务结束后再接手。'\n"
    binary = 'bin=' + shlex.quote(str(path)) + '\n'
    checked = binary + "[[ -x \"$bin\" ]] || { echo '原生程序已更换，请重新配置。'; exit 1; }\n"
    command = checked + 'exec "$bin" ' + shlex.join(args)
    if role == 'antigravity':
        desktop = (binary + 'set -o pipefail\n' + summary + ' "$bin" | /usr/bin/pbcopy\n'
                   "echo '已复制当前项目交接摘要。请核对内容，再在反重力桌面端同一项目粘贴并确认。'\n"
                   "exec /usr/bin/open -a Antigravity")
        # Google disallows --conversation and --sandbox together with --hub.
        # Keep the local URL (containing a secret) in the user's terminal only.
        gui = shlex.join([sys.executable, '-I', '-B', str(Path(__file__).resolve().with_name('agy_hub.py'))])
        hub = (checked + f"echo '原 CLI 会话 {session}。仅在任务结束后打开。'\n"
               "echo '图形界面使用上游权限设置，按 Ctrl+C 退出。'\n"
               + 'exec ' + gui + ' "$bin" ' + shlex.join([session,thread,'team' if team else 'local']))
        if desktop_bound:
            if team:
                raise ValueError('desktop_team')
            script = Path(__file__).resolve().with_name('sync_legacy.py')
            desktop = 'exec ' + shlex.join([sys.executable, '-I', '-B', str(script),
                                            'desktop', thread, session, str(path)])
            hub = command = desktop
        _write(target / 'antigravity-hub.command', before + hub)
        # Single-user bindings must not redirect a team author mid-review.
        for mode in (('transcript',) if team else ('transcript', 'bind')):
            script = Path(__file__).resolve().with_name('sync_legacy.py')
            cmd = shlex.join([sys.executable, '-I', '-B', str(script), mode, thread, session])
            _write(target / ('antigravity-' + mode + '.command'), before + checked + 'exec ' + cmd + ' "$bin"')
    _write(target / (role + '-resume.command'), before + command)
    _write(target / (role + '-desktop.command'), before + desktop)


def resolve_session(root, cwd, thread, original_sid):
    from sync_legacy import resolve_session as resolve
    return resolve(Path(root), Path(cwd), str(thread), original_sid)


def _metadata(project, updates):
    """Only completed tool metadata. Never retain messages, arguments or output."""
    edits = commands = 0
    files = set()
    for u in updates:
        if u.get('sessionUpdate') != 'tool_call' or u.get('status') != 'completed':
            continue
        if u.get('kind') == 'execute':
            commands += 1
        if u.get('kind') != 'edit':
            continue
        edits += 1
        for loc in u.get('locations') or ():
            name = loc.get('path')
            if not name or not isinstance(name, str) or len(files) >= 24:
                continue
            try:
                file = (project / name).resolve(strict=True)
                rel = file.relative_to(project).as_posix()
            except (OSError, ValueError, RuntimeError):
                continue
            # Avoid hidden files, credential paths, shell syntax and free text.
            if (file.is_file() and len(rel) <= 128 and
                    re.fullmatch(r'[\w-][\w./-]*', rel) and '/.' not in rel and
                    not re.search(r'(?i)token|secret|passw|credent|private|\.pem$|\.key$|\.env', rel)):
                files.add(rel)
    return f'原会话完成的工具调用包括编辑 {edits} 次，命令 {commands} 次。' + (
        '已编辑文件（仅供核对）' + '、'.join(sorted(files)) + '。' if files else '')


def _context(binary, project, sid, thread, counts):
    try:
        from agy_native import history
        detail = _metadata(project, history(project, sid, binary=binary))
    except Exception:
        detail = '未能获取原始会话，以下仅为上一次 Discord 回执。'
    return (f'请在项目 {project} 接手 Discord 讨论串 {thread}。反重力 CLI 原会话 {sid}。'
            f'{detail}\n最近一轮工具记录为编辑 {counts[0]} 次，命令 {counts[1]} 次，测试 {counts[2]} 次。'
            '调用次数不代表测试通过。请先核对当前目录和工作区改动并向我确认下一步，'
            '不要执行命令、写文件或覆盖未提交修改。')


if __name__ == '__main__':
    # The launcher uses python -I, so explicitly trust only our runtime directory.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    sid, thread, *counts, binary = sys.argv[1:]
    if (str(uuid.UUID(sid)) != sid.lower() or not re.fullmatch('[0-9]{17,20}', thread)
            or len(counts) != 3 or not all(re.fullmatch('[0-9]{1,7}', x) for x in counts)
            or not Path(binary).is_absolute()):
        raise SystemExit(1)
    print(_context(binary, Path.cwd(), sid, thread, counts))
