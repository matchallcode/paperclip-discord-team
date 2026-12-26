"""Owner-only, click-to-open native handoffs. Creation never launches an app."""
import os
from pathlib import Path
import re
import shlex
import stat
import tempfile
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
                  prompt: str, answer: str, thread: str) -> None:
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
        args = ['resume', '--include-non-interactive', session]
        desktop = 'exec /usr/bin/open ' + shlex.quote('codex://threads/' + session)
    else:
        program = top.parent.parent / 'agy/standalone/agy'
        args = ['--sandbox', '--conversation', session]
        # CLI and desktop have separate stores. No implicit submission via prompt URLs.
        context = (f'请在本机项目 {cwd} 接手 Discord 讨论串 {thread} 的工作。'
                   f'原反重力 CLI 会话编号为 {session}。请先核对当前目录、项目说明和工作区修改，'
                   '不要覆盖已有修改。请先向我确认下一步，不要自动执行任何写操作。')
        desktop = ("printf '%s' " + shlex.quote(context) + ' | /usr/bin/pbcopy\n'
                   "echo '已复制交接说明，请在反重力桌面端选中同一项目，再粘贴并确认发送。'\n"
                   "exec /usr/bin/open -a Antigravity")
    path = Path(os.environ.get('PDT_' + ('AGY' if role == 'antigravity' else 'CODEX') + '_BIN') or program)
    if not path.is_absolute():
        raise ValueError('handoff_cli')
    before = ('cd -- ' + shlex.quote(str(cwd)) + '\n'
              '[[ "$(/usr/bin/stat -f %d:%i .)" = ' +
              shlex.quote(f'{cwd.stat().st_dev}:{cwd.stat().st_ino}') +
              " ]] || { echo '项目目录已更换，请重新绑定。'; exit 1; }\n")
    command = ('bin=' + shlex.quote(str(path)) + '\n' +
               ('[[ -x "$bin" ]] || bin=$(command -v ' + ('agy' if role == 'antigravity' else 'codex') + ')\n') +
               'exec "$bin" ' + shlex.join(args))
    _write(target / (role + '-resume.command'), before + command)
    _write(target / (role + '-desktop.command'), before + desktop)
