"""Owner-launched upstream GUI for the exact ACP conversation, localhost only."""
import fcntl
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import uuid


def link(line, port, sid):
    # Upstream prints a secret in the fragment. Only rewrite the route,
    # never move the credential to a request path, command line or disk.
    if str(uuid.UUID(sid)) != sid or type(port) is not int or not 0 < port < 65536:
        raise ValueError('invalid_scope')
    match = re.search(r'(?<!\S)http://localhost:' + str(port) + r'/#([a-zA-Z0-9._~%+=&/-]+)(?=\s|\x1b|$)', line)
    if match:
        return 'http://localhost:' + str(port) + '/c/' + sid + '#' + match[1]


def serve(binary, sid, thread, team):
    if not sys.stdout.isatty() or not sys.stdin.isatty() or not Path(binary).is_absolute():
        raise ValueError('local_terminal_required')
    root = Path(__file__).resolve().parent
    sys.path.insert(0, str(root))
    from sync_legacy import _identity, binding
    from handoff import _private_dir
    cwd = Path.cwd()
    pin = _identity(cwd, thread, sid)['pin']
    if team:
        if cwd != root/'projects'/'.authors'/thread/'native'/'antigravity'/'workspace':
            raise ValueError('team_scope')
        path = cwd.parent/'lock'
    else:
        _private_dir(root/'workspace-locks')
        path = root/'workspace-locks'/pin
    with os.fdopen(os.open(path, os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW, 0o600), 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
        if not team:
            sid, desktop = binding(root, cwd, thread, sid)
            if desktop:
                raise ValueError('use_desktop')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        cmd = [binary, '--hub', '--hub-port', str(port), '--add-dir', str(cwd)]
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, errors='replace', pass_fds=(lock.fileno(),)) as process:
            try:
                for line in process.stdout:
                    url = link(line, port, sid)
                    if url:
                        print('请按住 Command 点击此私密链接，核对原会话。不要分享链接或终端截图。', flush=True)
                        print(url, flush=True)
                        break
                else:
                    raise ValueError('missing_hub_link')
                process.wait()
            finally:
                if process.poll() is None:
                    process.send_signal(signal.SIGINT)
                    try:
                        process.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        process.kill()


if __name__ == '__main__':
    try:
        binary, sid, thread, mode = sys.argv[1:]
        if mode not in ('team', 'local'):
            raise ValueError('mode')
        serve(binary, sid, thread, mode == 'team')
    except KeyboardInterrupt:
        pass
    except Exception:
        raise SystemExit('无法打开反重力 Hub。请确认会话空闲、项目有效及 CLI 版本可用。')
